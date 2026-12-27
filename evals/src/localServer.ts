import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  handleIdempotencyDoRequest,
  handleTaskDoRequest,
  type KeyValueStore,
} from '../../worker/src/mcpCore.ts';
import { routeMcpRequest } from '../../worker/src/router.ts';
import type { RouterBindings } from '../../worker/src/types.ts';

class InMemoryStorage implements KeyValueStore {
  private readonly map = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const val = this.map.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
}

/**
 * Simulates Cloudflare Durable Objects' single-threaded storage input gate
 * so concurrent requests targeting the same DO key serialize atomically.
 * (Long-lived SSE responses return their Response stream before the stream
 * finishes reading, matching real DO fetch semantics.)
 */
class SerializedDoInstance {
  private readonly handler: (req: Request, storage: KeyValueStore) => Promise<Response>;
  private readonly storage = new InMemoryStorage();
  private tail: Promise<void> = Promise.resolve();

  constructor(handler: (req: Request, storage: KeyValueStore) => Promise<Response>) {
    this.handler = handler;
  }

  fetch(req: Request): Promise<Response> {
    const run = this.tail.then(() => this.handler(req, this.storage));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * Local Durable Object simulator: creates strictly isolated, serialized per-ID
 * instances (keyed by taskId or idempotencyKey) and routes every request
 * through the exact production `routeMcpRequest` function.
 */
export function createLocalBindings(): RouterBindings {
  const taskDos = new Map<string, SerializedDoInstance>();
  const idempotencyDos = new Map<string, SerializedDoInstance>();

  return {
    getTaskDo(taskId: string) {
      let instance = taskDos.get(taskId);
      if (!instance) {
        instance = new SerializedDoInstance(handleTaskDoRequest);
        taskDos.set(taskId, instance);
      }
      return instance;
    },
    getIdempotencyDo(idempotencyKey: string) {
      let instance = idempotencyDos.get(idempotencyKey);
      if (!instance) {
        instance = new SerializedDoInstance(handleIdempotencyDoRequest);
        idempotencyDos.set(idempotencyKey, instance);
      }
      return instance;
    },
  };
}

export interface LocalMcpServer {
  baseUrl: string;
  close(): Promise<void>;
}

export async function startLocalMcpServer(): Promise<LocalMcpServer> {
  const bindings = createLocalBindings();

  const server = http.createServer(async (req, res) => {
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const host = req.headers.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://${host}`);

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const method = req.method ?? 'GET';
      const hasBody = method !== 'GET' && method !== 'HEAD' && body && body.length > 0;
      const webReq = new Request(url.toString(), {
        method,
        headers,
        body: hasBody ? body : undefined,
        signal: abortController.signal,
      });

      const webRes = await routeMcpRequest(webReq, bindings);

      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webRes.status, outHeaders);
      res.flushHeaders();

      if (!webRes.body) {
        res.end();
        return;
      }

      const reader = webRes.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded || res.destroyed) break;
          res.write(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      if (!res.writableEnded) {
        res.end();
      }
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
