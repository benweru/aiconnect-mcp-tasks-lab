import { DurableObject } from 'cloudflare:workers';
import {
  handleIdempotencyDoRequest,
  handleTaskDoRequest,
  type KeyValueStore,
} from './mcpCore.ts';
import { routeMcpRequest } from './router.ts';
import type { RouterBindings } from './types.ts';

export interface Env {
  MCP_TASKS: DurableObjectNamespace;
  MCP_IDEMPOTENCY: DurableObjectNamespace;
  ASSETS?: Fetcher;
  ALLOWED_ORIGINS?: string;
}

function wrapDurableStorage(storage: DurableObjectStorage): KeyValueStore {
  return {
    get: <T>(key: string) => storage.get<T>(key),
    put: <T>(key: string, value: T) => storage.put(key, value),
  };
}

export class McpTaskDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    return handleTaskDoRequest(request, wrapDurableStorage(this.ctx.storage));
  }
}

export class McpIdempotencyDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    return handleIdempotencyDoRequest(request, wrapDurableStorage(this.ctx.storage));
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/mcp' || url.pathname.startsWith('/api/')) {
      const allowedOrigins = env.ALLOWED_ORIGINS
        ? env.ALLOWED_ORIGINS.split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const bindings: RouterBindings = {
        allowedOrigins,
        getTaskDo: (taskId) => {
          const id = env.MCP_TASKS.idFromName(taskId);
          return env.MCP_TASKS.get(id);
        },
        getIdempotencyDo: (key) => {
          const id = env.MCP_IDEMPOTENCY.idFromName(key);
          return env.MCP_IDEMPOTENCY.get(id);
        },
      };
      return routeMcpRequest(request, bindings);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('AI Connect MCP Tasks Lab Worker — POST /mcp', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
