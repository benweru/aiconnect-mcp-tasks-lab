import type { McpFetch } from '@tensorpass/aiconnect/mcp';
import type { FaultMode, ProtocolVersion } from '../../../worker/src/types.ts';
import type { WireEventToken, WireLogStore } from '../store/wireLogStore.ts';

export interface TracingFetchOptions {
  protocol: ProtocolVersion;
  getFaultMode: () => FaultMode;
  getIdempotencyKey: () => string;
  durationMs?: number;
  ttlMs?: number;
  onTaskCreated?: (taskId: string) => void;
  onCancelState?: (state: 'dispatched' | 'confirmed') => void;
  store: WireLogStore;
}

interface ParsedRpcRequest {
  method: string;
  toolName: string | null;
  taskId: string | null;
}

function parseRpcRequest(body: BodyInit | null | undefined): ParsedRpcRequest {
  if (typeof body !== 'string') {
    return { method: 'HTTP', toolName: null, taskId: null };
  }
  try {
    const parsed = JSON.parse(body) as {
      method?: string;
      params?: {
        name?: string;
        taskId?: string;
        notifications?: { taskIds?: string[] };
      };
    };
    const method = typeof parsed.method === 'string' ? parsed.method : 'HTTP';
    const toolName =
      typeof parsed.params?.name === 'string' ? parsed.params.name : null;
    const taskId =
      typeof parsed.params?.taskId === 'string'
        ? parsed.params.taskId
        : Array.isArray(parsed.params?.notifications?.taskIds) &&
            typeof parsed.params.notifications.taskIds[0] === 'string'
          ? parsed.params.notifications.taskIds[0]
          : null;
    return { method, toolName, taskId };
  } catch {
    return { method: 'HTTP', toolName: null, taskId: null };
  }
}

function inspectSseChunk(
  chunk: string,
  method: string,
  token: WireEventToken,
  store: WireLogStore,
) {
  const dataLines = chunk
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim());
  if (dataLines.length === 0) return;

  const raw = dataLines.join('\n');
  try {
    const msg = JSON.parse(raw) as {
      method?: string;
      params?: {
        status?: string;
        progress?: number;
        message?: string;
        result?: {
          structuredContent?: { executedCount?: number; replayed?: boolean };
        };
      };
      result?: {
        content?: unknown[];
        structuredContent?: { executedCount?: number; replayed?: boolean };
      };
      error?: { code?: number; message?: string };
    };

    if (msg.method === 'notifications/subscriptions/acknowledged') {
      store.appendSseFrame(token, 'ack: subscription acknowledged');
    } else if (msg.method === 'notifications/progress') {
      const pct = msg.params?.progress ?? 0;
      const text = msg.params?.message ?? `${pct}%`;
      store.appendSseFrame(token, `progress: ${text}`);
    } else if (msg.method === 'notifications/tasks') {
      const status = msg.params?.status ?? 'working';
      const sc = msg.params?.result?.structuredContent;
      store.appendSseFrame(token, `task state: ${status}`, {
        taskStatus: status,
        executedCount: sc?.executedCount,
        replayed: sc?.replayed,
      });
    } else if (msg.error) {
      const isCancelled = msg.error.code === -32002;
      store.appendSseFrame(
        token,
        `${isCancelled ? 'cancelled' : 'error'}: ${msg.error.message ?? 'RPC error'}`,
        { taskStatus: isCancelled ? 'cancelled' : 'failed' },
      );
    } else if (msg.result) {
      if (method === 'subscriptions/listen' && !Array.isArray(msg.result.content)) {
        store.appendSseFrame(token, 'stream: subscription ended cleanly');
      } else {
        const sc = msg.result.structuredContent;
        store.appendSseFrame(token, 'result: CallToolResult received', {
          taskStatus: 'completed',
          executedCount: sc?.executedCount,
          replayed: sc?.replayed,
        });
      }
    }
  } catch {
    store.appendSseFrame(token, `frame: ${raw.slice(0, 80)}`);
  }
}

/**
 * Zero-buffering pass-through SSE tap: inspects each chunk as the SDK reads it.
 * If the SDK aborts or stops reading, the underlying stream closes immediately
 * without retaining unread buffered chunks in memory.
 */
function createSseTapStream(
  source: ReadableStream<Uint8Array>,
  method: string,
  token: WireEventToken,
  injectedFault: string | null,
  signal: AbortSignal | null | undefined,
  store: WireLogStore,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = '';
  let closed = false;

  const markClosed = (label: string) => {
    if (closed) return;
    closed = true;
    store.appendSseFrame(token, label, { streamClosed: true });
  };

  const onAbort = () => {
    markClosed('stream aborted locally');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const tap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        inspectSseChunk(part, method, token, store);
      }
    },
    flush() {
      signal?.removeEventListener('abort', onAbort);
      if (buffer.trim().length > 0) {
        inspectSseChunk(buffer, method, token, store);
      }
      markClosed(
        injectedFault === 'cut_sse_on_result'
          ? 'stream dropped mid-flight (cut_sse_on_result)'
          : 'stream closed (EOF)',
      );
    },
  });

  return source.pipeThrough(tap);
}

export function createTracingFetch(options: TracingFetchOptions): McpFetch {
  return async (input, init) => {
    const faultMode = options.getFaultMode();
    const parsed = parseRpcRequest(init?.body);
    const headers = new Headers(init?.headers);
    headers.set('X-Fault-Mode', faultMode);
    if (options.durationMs !== undefined) {
      headers.set('X-Task-Duration-Ms', String(options.durationMs));
    }
    if (options.ttlMs !== undefined) {
      headers.set('X-Task-Ttl-Ms', String(options.ttlMs));
    }

    let idempotencyKey: string | null = null;
    if (parsed.method === 'tools/call' && parsed.toolName === 'apply_remediation') {
      idempotencyKey = options.getIdempotencyKey();
      if (idempotencyKey) {
        headers.set('X-Idempotency-Key', idempotencyKey);
      }
    }

    const token = options.store.beginEvent({
      protocol: options.protocol,
      faultMode,
      method: parsed.method,
      toolName: parsed.toolName,
      taskId: parsed.taskId,
      idempotencyKey,
    });

    if (parsed.method === 'tasks/cancel') {
      options.onCancelState?.('dispatched');
    }

    const startedAt = performance.now();
    try {
      const response = await fetch(input, { ...init, headers });
      const latencyMs = Math.round(performance.now() - startedAt);
      const injectedFault = response.headers.get('X-Injected-Fault');
      const executedHeader = response.headers.get('X-Executed-Count');
      const executedCount =
        executedHeader !== null && Number.isFinite(Number(executedHeader))
          ? Number(executedHeader)
          : null;
      const contentType = response.headers.get('Content-Type') ?? '';
      const isStream = contentType.includes('text/event-stream');

      options.store.updateEvent(token, {
        httpStatus: response.status,
        latencyMs,
        injectedFault,
        executedCount,
        isStream,
      });

      if (isStream && response.body) {
        const tappedBody = createSseTapStream(
          response.body,
          parsed.method,
          token,
          injectedFault,
          init?.signal,
          options.store,
        );
        return new Response(tappedBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      if (contentType.includes('application/json')) {
        const cloned = response.clone();
        void cloned
          .json()
          .then(
            (json: {
              result?: {
                taskId?: string;
                status?: string;
                task?: { taskId?: string; status?: string };
                result?: {
                  structuredContent?: { executedCount?: number; replayed?: boolean };
                };
              };
              error?: { message?: string } | string;
            }) => {
              const taskId = json.result?.taskId ?? json.result?.task?.taskId ?? null;
              if (parsed.method === 'tools/call' && taskId) {
                options.onTaskCreated?.(taskId);
              }
              const taskStatus =
                json.result?.status ?? json.result?.task?.status ?? null;
              if (parsed.method === 'tasks/cancel' && taskStatus === 'cancelled') {
                options.onCancelState?.('confirmed');
              }
              const sc = json.result?.result?.structuredContent;
              const errorText =
                typeof json.error === 'string'
                  ? json.error
                  : json.error?.message ?? null;

              options.store.updateEvent(token, {
                taskId: taskId ?? parsed.taskId,
                taskStatus,
                executedCount: sc?.executedCount ?? executedCount,
                replayed: sc?.replayed ?? false,
                errorText,
              });
            },
          )
          .catch(() => {
            // Ignore non-JSON bodies
          });
      }

      return response;
    } catch (error) {
      const latencyMs = Math.round(performance.now() - startedAt);
      options.store.updateEvent(token, {
        latencyMs,
        errorText: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
}
