import type {
  CallToolResult,
  FaultMode,
  IdempotencyClaimInput,
  IdempotencyClaimOutcome,
  IdempotencyRecord,
  PersistedTask,
  ProtocolVersion,
  TaskInspection,
  TaskStatus,
} from './types.ts';

export const PROTOCOL_2025 = '2025-11-25' as const;
export const PROTOCOL_2026 = '2026-07-28' as const;
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';
export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';
export const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

export const SERVER_INFO = {
  name: 'aiconnect-mcp-tasks-lab',
  version: '0.1.0',
};

export const VALID_FAULT_MODES: readonly FaultMode[] = [
  'healthy',
  'cut_sse_on_result',
  'transient_502_on_result',
  'drop_first_poll',
  'slow_for_cancel',
];

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function isOriginAllowed(
  request: Request,
  extraAllowedOrigins: string[] = [],
): { allowed: boolean; allowOriginHeader: string | null } {
  const origin = request.headers.get('Origin');
  if (!origin) {
    // Non-browser / server-to-server requests (e.g. Node evals, CLI) carry no Origin header.
    return { allowed: true, allowOriginHeader: null };
  }
  const reqOrigin = new URL(request.url).origin;
  if (origin === reqOrigin || extraAllowedOrigins.includes(origin)) {
    return { allowed: true, allowOriginHeader: origin };
  }
  try {
    const parsed = new URL(origin);
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    ) {
      return { allowed: true, allowOriginHeader: origin };
    }
  } catch {
    return { allowed: false, allowOriginHeader: null };
  }
  return { allowed: false, allowOriginHeader: null };
}

export function buildCorsHeaders(allowOrigin: string | null): Record<string, string> {
  return {
    ...(allowOrigin ? { 'Access-Control-Allow-Origin': allowOrigin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': [
      'Content-Type',
      'Accept',
      'Mcp-Session-Id',
      'MCP-Protocol-Version',
      'Mcp-Method',
      'Mcp-Name',
      'Last-Event-ID',
      'X-Fault-Mode',
      'X-MCP-Protocol',
      'X-Idempotency-Key',
      'X-Task-Duration-Ms',
      'X-Task-Ttl-Ms',
    ].join(', '),
    'Access-Control-Expose-Headers': [
      'Mcp-Session-Id',
      'X-Fault-Mode',
      'X-Injected-Fault',
      'X-MCP-Protocol',
      'X-Idempotency-Key',
      'X-Executed-Count',
    ].join(', '),
  };
}

export function parseProtocol(
  request: Request,
):
  | { ok: true; protocol: ProtocolVersion; wireHeader: string | null }
  | { ok: false; code: 'unsupported' | 'mismatch'; message: string } {
  const url = new URL(request.url);
  const explicit =
    url.searchParams.get('protocol') ?? request.headers.get('X-MCP-Protocol');
  const wireHeader = request.headers.get('MCP-Protocol-Version');

  if (explicit !== null) {
    if (explicit !== PROTOCOL_2025 && explicit !== PROTOCOL_2026) {
      return {
        ok: false,
        code: 'unsupported',
        message: `Unsupported protocol "${explicit}". Supported values: ${PROTOCOL_2025}, ${PROTOCOL_2026}.`,
      };
    }
    if (
      explicit === PROTOCOL_2026 &&
      wireHeader !== null &&
      wireHeader !== PROTOCOL_2026
    ) {
      return {
        ok: false,
        code: 'mismatch',
        message: `HeaderMismatch: MCP-Protocol-Version header "${wireHeader}" conflicts with selected protocol "${explicit}".`,
      };
    }
    return { ok: true, protocol: explicit, wireHeader };
  }

  if (wireHeader !== null) {
    if (wireHeader === PROTOCOL_2025 || wireHeader === PROTOCOL_2026) {
      return { ok: true, protocol: wireHeader, wireHeader };
    }
    return {
      ok: false,
      code: 'unsupported',
      message: `Unsupported MCP-Protocol-Version "${wireHeader}". Supported values: ${PROTOCOL_2025}, ${PROTOCOL_2026}.`,
    };
  }

  return { ok: true, protocol: PROTOCOL_2026, wireHeader: null };
}

export function parseFaultMode(request: Request): FaultMode {
  const url = new URL(request.url);
  const candidate = (
    request.headers.get('X-Fault-Mode') ??
    url.searchParams.get('faultMode') ??
    'healthy'
  ).trim();
  if ((VALID_FAULT_MODES as readonly string[]).includes(candidate)) {
    return candidate as FaultMode;
  }
  return 'healthy';
}

export function parseDurationMs(
  request: Request,
  toolName: 'run_compliance_audit' | 'apply_remediation',
  faultMode: FaultMode,
): number {
  const url = new URL(request.url);
  const raw =
    request.headers.get('X-Task-Duration-Ms') ??
    url.searchParams.get('durationMs');
  if (raw !== null) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 60_000) {
      return Math.round(parsed);
    }
  }
  if (faultMode === 'slow_for_cancel') {
    return 30_000;
  }
  return toolName === 'run_compliance_audit' ? 5_200 : 2_800;
}

export function parseTtlMs(request: Request, durationMs: number): number {
  const url = new URL(request.url);
  const raw =
    request.headers.get('X-Task-Ttl-Ms') ?? url.searchParams.get('ttlMs');
  if (raw !== null) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 500 && parsed <= 300_000) {
      return Math.round(parsed);
    }
  }
  return Math.max(60_000, durationMs + 30_000);
}

export function extractIdempotencyKey(
  request: Request,
  params: Record<string, unknown> | undefined,
):
  | { ok: true; key: string | null }
  | { ok: false; message: string } {
  const meta =
    params && typeof params._meta === 'object' && params._meta !== null
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const args =
    params && typeof params.arguments === 'object' && params.arguments !== null
      ? (params.arguments as Record<string, unknown>)
      : undefined;

  const rawCandidates: Array<{ source: string; value: unknown }> = [
    { source: '_meta.idempotencyKey', value: meta?.idempotencyKey },
    {
      source: '_meta["app.tensorpass/idempotencyKey"]',
      value: meta?.['app.tensorpass/idempotencyKey'],
    },
    { source: 'X-Idempotency-Key', value: request.headers.get('X-Idempotency-Key') },
    { source: 'arguments.idempotencyKey', value: args?.idempotencyKey },
  ];

  const found: Array<{ source: string; key: string }> = [];
  for (const item of rawCandidates) {
    if (item.value === undefined || item.value === null) continue;
    if (typeof item.value !== 'string') {
      return { ok: false, message: `Invalid idempotencyKey from ${item.source}: expected string.` };
    }
    const trimmed = item.value.trim();
    if (trimmed.length === 0) continue;
    if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
      return {
        ok: false,
        message: `Invalid idempotencyKey from ${item.source}: must match ${IDEMPOTENCY_KEY_RE.source}.`,
      };
    }
    found.push({ source: item.source, key: trimmed });
  }

  if (found.length === 0) {
    return { ok: true, key: null };
  }

  const first = found[0]!;
  for (let i = 1; i < found.length; i += 1) {
    if (found[i]!.key !== first.key) {
      return {
        ok: false,
        message: `Conflicting idempotencyKey values between ${first.source} and ${found[i]!.source}.`,
      };
    }
  }

  return { ok: true, key: first.key };
}

export function stableArgsHash(args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    if (key === 'idempotencyKey') continue;
    normalized[key] = args[key];
  }
  return JSON.stringify(normalized);
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

export function jsonRpcResult(
  id: string | number | null | undefined,
  result: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      result,
    },
    200,
    extraHeaders,
  );
}

export function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message },
    },
    status,
    extraHeaders,
  );
}

export function getToolDefinitions() {
  return [
    {
      name: 'run_compliance_audit',
      title: 'Run Compliance Audit',
      description:
        'Runs an asynchronous multi-stage compliance audit against a target environment and returns structured findings plus an auditId.',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Target system or environment to audit (e.g. "prod-payments-eu").',
          },
        },
        required: ['target'],
      },
      annotations: {
        title: 'Run Compliance Audit',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      execution: {
        taskSupport: 'required' as const,
      },
    },
    {
      name: 'apply_remediation',
      title: 'Apply Remediation',
      description:
        'Applies a mutating compliance remediation for a prior audit. Requires user approval and honors idempotencyKey so retries execute at most once.',
      inputSchema: {
        type: 'object',
        properties: {
          auditId: {
            type: 'string',
            description: 'Audit identifier returned by run_compliance_audit.',
          },
          action: {
            type: 'string',
            description: 'Remediation action to execute (e.g. "rotate-kms-key").',
          },
          idempotencyKey: {
            type: 'string',
            description: 'Optional idempotency key if not supplied via header or _meta.',
          },
        },
        required: ['auditId', 'action'],
      },
      annotations: {
        title: 'Apply Remediation',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      execution: {
        taskSupport: 'required' as const,
      },
    },
  ];
}

export function buildComplianceAuditResult(
  target: string,
  taskId: string,
): CallToolResult {
  const auditId = `aud_${taskId.slice(-8)}`;
  const structured = {
    auditId,
    target,
    status: 'completed',
    score: 86,
    findings: [
      {
        id: 'SEC-104',
        severity: 'high',
        control: 'TLS-1.3-ENFORCEMENT',
        summary: `Legacy TLS 1.2 fallback still enabled on ingress for ${target}.`,
        recommendedAction: 'enforce-tls-1-3',
      },
      {
        id: 'IAM-209',
        severity: 'medium',
        control: 'KEY-ROTATION-90D',
        summary: `Service signing key on ${target} is 94 days old.`,
        recommendedAction: 'rotate-kms-key',
      },
    ],
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(structured, null, 2),
      },
    ],
    structuredContent: structured,
    _meta: {
      [RELATED_TASK_META_KEY]: { taskId },
    },
  };
}

export function buildRemediationResult(
  auditId: string,
  action: string,
  taskId: string,
  idempotencyKey: string,
  executedCount: number,
  replayed: boolean,
): CallToolResult {
  const receiptId = `rem_${taskId.slice(-8)}`;
  const structured = {
    receiptId,
    auditId,
    action,
    status: 'applied',
    idempotencyKey,
    executedCount,
    replayed,
    appliedAt: new Date().toISOString(),
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(structured, null, 2),
      },
    ],
    structuredContent: structured,
    _meta: {
      [RELATED_TASK_META_KEY]: { taskId },
    },
  };
}

export function withReplayMetadata(
  original: CallToolResult,
  taskId: string,
  executedCount: number,
  replayed: boolean,
): CallToolResult {
  const structured = {
    ...(original.structuredContent ?? {}),
    executedCount,
    replayed,
  };
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(structured, null, 2),
      },
    ],
    structuredContent: structured,
    _meta: {
      [RELATED_TASK_META_KEY]: { taskId },
    },
  };
}

export function computeTaskStatus(task: PersistedTask, now = Date.now()): TaskStatus {
  if (task.cancelledAt !== null) {
    return 'cancelled';
  }
  if (now - task.createdAt >= task.durationMs) {
    return 'completed';
  }
  return 'working';
}

export function computeProgressFraction(task: PersistedTask, now = Date.now()): number {
  if (task.cancelledAt !== null) return 0;
  if (task.durationMs <= 0) return 1;
  return Math.min(1, Math.max(0, (now - task.createdAt) / task.durationMs));
}

export function formatLegacyTask(task: PersistedTask, now = Date.now()) {
  const status = computeTaskStatus(task, now);
  const lastUpdated =
    task.cancelledAt ??
    (status === 'completed' ? task.createdAt + task.durationMs : Math.max(task.lastUpdatedAt, now));
  return {
    taskId: task.taskId,
    status,
    ttl: task.ttlMs,
    createdAt: new Date(task.createdAt).toISOString(),
    lastUpdatedAt: new Date(lastUpdated).toISOString(),
    statusMessage:
      status === 'working'
        ? `${task.toolName} in progress (${Math.round(computeProgressFraction(task, now) * 100)}%)`
        : status === 'completed'
          ? `${task.toolName} completed`
          : `${task.toolName} cancelled`,
  };
}

export function formatModernTask(task: PersistedTask, now = Date.now()) {
  const status = computeTaskStatus(task, now);
  const lastUpdated =
    task.cancelledAt ??
    (status === 'completed' ? task.createdAt + task.durationMs : Math.max(task.lastUpdatedAt, now));
  const base: Record<string, unknown> = {
    taskId: task.taskId,
    status,
    ttlMs: task.ttlMs,
    createdAt: new Date(task.createdAt).toISOString(),
    lastUpdatedAt: new Date(lastUpdated).toISOString(),
    statusMessage:
      status === 'working'
        ? `${task.toolName} in progress (${Math.round(computeProgressFraction(task, now) * 100)}%)`
        : status === 'completed'
          ? `${task.toolName} completed`
          : `${task.toolName} cancelled`,
  };
  if (status === 'completed') {
    base.result = task.result;
  }
  return base;
}

export function inspectTask(task: PersistedTask, now = Date.now()): TaskInspection {
  return {
    taskId: task.taskId,
    toolName: task.toolName,
    protocol: task.protocol,
    faultMode: task.faultMode,
    status: computeTaskStatus(task, now),
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    durationMs: task.durationMs,
    ttlMs: task.ttlMs,
    cancelledAt: task.cancelledAt,
    idempotencyKey: task.idempotencyKey,
    executedCount: task.executedCount,
    replayed: task.replayed,
    faultInjectedCount: task.counters.faultInjectedCount,
    lastInjectedFault: task.counters.lastInjectedFault,
    resultAttempts: task.counters.resultAttempts,
    listenAttempts: task.counters.listenAttempts,
    pollAttempts: task.counters.pollAttempts,
  };
}

export function encodeSseMessage(payload: unknown): Uint8Array {
  // Deliberately omit `id:` fields so StreamableHTTPClientTransport does not
  // mask cut_sse_on_result via Last-Event-ID auto-resume.
  const text = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  return new TextEncoder().encode(text);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

/**
 * Storage-backed Idempotency handler shared by McpIdempotencyDO and LocalIdempotencyDO.
 * Tracks cancellation so a cancelled remediation is never replayed as applied.
 */
export async function handleIdempotencyDoRequest(
  request: Request,
  storage: KeyValueStore,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'GET' && url.pathname === '/inspect') {
    const record = await storage.get<IdempotencyRecord>('record');
    if (!record) {
      return jsonResponse({ found: false }, 404);
    }
    return jsonResponse({ found: true, record }, 200);
  }

  if (request.method === 'POST' && url.pathname === '/cancel') {
    const body = (await request.json().catch(() => ({}))) as { taskId?: string };
    const record = await storage.get<IdempotencyRecord>('record');
    if (!record) {
      return jsonResponse({ ok: false, cancelled: false, replayTaskIds: [] }, 404);
    }
    const now = Date.now();
    // Only the authoritative owner task can cancel the key, and only before it completes.
    if (
      body.taskId === record.taskId &&
      record.cancelledAt === null &&
      now - record.createdAt < record.durationMs
    ) {
      record.cancelledAt = now;
      record.executedCount = 0;
      await storage.put('record', record);
      return jsonResponse(
        { ok: true, cancelled: true, replayTaskIds: record.replayTaskIds, record },
        200,
      );
    }
    return jsonResponse({ ok: true, cancelled: false, replayTaskIds: [], record }, 200);
  }

  if (request.method === 'POST' && url.pathname === '/claim') {
    const input = (await request.json()) as IdempotencyClaimInput;
    const existing = await storage.get<IdempotencyRecord>('record');
    if (!existing) {
      const created: IdempotencyRecord = {
        idempotencyKey: input.idempotencyKey,
        argsHash: input.argsHash,
        taskId: input.taskId,
        replayTaskIds: [],
        executedCount: 1,
        createdAt: Date.now(),
        durationMs: input.durationMs,
        cancelledAt: null,
        result: input.result,
      };
      await storage.put('record', created);
      const outcome: IdempotencyClaimOutcome = { kind: 'created', record: created };
      return jsonResponse(outcome, 200);
    }

    if (existing.argsHash !== input.argsHash) {
      const outcome: IdempotencyClaimOutcome = {
        kind: 'conflict',
        message: `Idempotency key "${input.idempotencyKey}" was already used with different arguments.`,
      };
      return jsonResponse(outcome, 409);
    }

    if (existing.cancelledAt !== null) {
      const outcome: IdempotencyClaimOutcome = { kind: 'cancelled', record: existing };
      return jsonResponse(outcome, 200);
    }

    existing.replayTaskIds = [...(existing.replayTaskIds ?? []), input.taskId];
    await storage.put('record', existing);
    const outcome: IdempotencyClaimOutcome = { kind: 'replayed', record: existing };
    return jsonResponse(outcome, 200);
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

/**
 * Storage-backed Task DO handler shared by McpTaskDO and LocalTaskDO.
 * Enforces protocol-specific methods, task-wide single-shot fault injection,
 * terminal-state cancel rejection, and eviction-safe timestamp status transitions.
 */
export async function handleTaskDoRequest(
  request: Request,
  storage: KeyValueStore,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'POST' && url.pathname === '/create') {
    const task = (await request.json()) as PersistedTask;
    const forceCancelledAt = await storage.get<number>('forceCancelledAt');
    if (forceCancelledAt !== undefined && task.cancelledAt === null) {
      task.cancelledAt = forceCancelledAt;
      task.lastUpdatedAt = forceCancelledAt;
      task.executedCount = 0;
    }
    await storage.put('task', task);
    return jsonResponse({ ok: true, taskId: task.taskId }, 200);
  }

  if (request.method === 'POST' && url.pathname === '/force-cancel') {
    const now = Date.now();
    await storage.put('forceCancelledAt', now);
    const task = await storage.get<PersistedTask>('task');
    if (task && task.cancelledAt === null) {
      task.cancelledAt = now;
      task.lastUpdatedAt = now;
      task.executedCount = 0;
      await storage.put('task', task);
    }
    return jsonResponse({ ok: true }, 200);
  }

  if (request.method === 'GET' && url.pathname === '/inspect') {
    const task = await storage.get<PersistedTask>('task');
    if (!task) {
      return jsonResponse({ error: 'Task not found' }, 404);
    }
    return jsonResponse(inspectTask(task), 200);
  }

  if (request.method !== 'POST' || url.pathname !== '/rpc') {
    return jsonResponse({ error: 'Not found' }, 404);
  }

  const payload = (await request.json()) as {
    rpcId: string | number | null;
    method: string;
    params?: Record<string, unknown>;
    protocol: ProtocolVersion;
    sessionId: string | null;
    corsHeaders: Record<string, string>;
  };

  const task = await storage.get<PersistedTask>('task');
  const sessionHeaders: Record<string, string> = {
    ...payload.corsHeaders,
    ...(payload.sessionId ? { 'Mcp-Session-Id': payload.sessionId } : {}),
  };

  if (!task) {
    return jsonRpcError(payload.rpcId, -32001, 'Task not found', 200, sessionHeaders);
  }

  const baseHeaders: Record<string, string> = {
    ...sessionHeaders,
    'X-Fault-Mode': task.faultMode,
    'X-MCP-Protocol': task.protocol,
    ...(task.idempotencyKey ? { 'X-Idempotency-Key': task.idempotencyKey } : {}),
    'X-Executed-Count': String(task.executedCount),
  };

  // Enforce protocol revision match on all task follow-up methods.
  if (payload.protocol !== task.protocol) {
    return jsonRpcError(
      payload.rpcId,
      -32600,
      `Protocol revision mismatch: task ${task.taskId} belongs to ${task.protocol}, request used ${payload.protocol}.`,
      200,
      baseHeaders,
    );
  }

  // Enforce revision-specific task methods.
  if (payload.method === 'tasks/result' && task.protocol !== PROTOCOL_2025) {
    return jsonRpcError(
      payload.rpcId,
      -32601,
      'tasks/result is only supported on 2025-11-25 tasks; use subscriptions/listen on 2026-07-28.',
      200,
      baseHeaders,
    );
  }
  if (payload.method === 'subscriptions/listen' && task.protocol !== PROTOCOL_2026) {
    return jsonRpcError(
      payload.rpcId,
      -32601,
      'subscriptions/listen is only supported on 2026-07-28 tasks; use tasks/result on 2025-11-25.',
      200,
      baseHeaders,
    );
  }

  if (payload.method === 'tasks/cancel') {
    const currentStatus = computeTaskStatus(task);
    if (currentStatus !== 'working') {
      return jsonRpcError(
        payload.rpcId,
        -32602,
        `Cannot cancel task ${task.taskId} in terminal status "${currentStatus}".`,
        200,
        baseHeaders,
      );
    }
    const now = Date.now();
    task.cancelledAt = now;
    task.lastUpdatedAt = now;
    await storage.put('task', task);
    const result =
      task.protocol === PROTOCOL_2025
        ? formatLegacyTask(task, now)
        : formatModernTask(task, now);
    return jsonRpcResult(payload.rpcId, result, {
      ...baseHeaders,
      ...(task.idempotencyKey ? { 'X-Cancelled-Idempotency-Key': task.idempotencyKey } : {}),
    });
  }

  if (payload.method === 'tasks/get') {
    task.counters.pollAttempts += 1;
    task.lastUpdatedAt = Date.now();
    if (
      task.faultMode === 'drop_first_poll' &&
      task.counters.faultInjectedCount === 0
    ) {
      task.counters.faultInjectedCount += 1;
      task.counters.lastInjectedFault = 'drop_first_poll';
      await storage.put('task', task);
      return jsonResponse(
        {
          error: 'Injected fault: 503 Service Unavailable on first tasks/get poll',
          fault: 'drop_first_poll',
          taskId: task.taskId,
        },
        503,
        { ...baseHeaders, 'X-Injected-Fault': 'drop_first_poll' },
      );
    }
    await storage.put('task', task);
    const result =
      task.protocol === PROTOCOL_2025 ? formatLegacyTask(task) : formatModernTask(task);
    return jsonRpcResult(payload.rpcId, result, baseHeaders);
  }

  if (payload.method === 'tasks/result') {
    task.counters.resultAttempts += 1;
    task.lastUpdatedAt = Date.now();
    if (
      task.faultMode === 'transient_502_on_result' &&
      task.counters.faultInjectedCount === 0
    ) {
      task.counters.faultInjectedCount += 1;
      task.counters.lastInjectedFault = 'transient_502_on_result';
      await storage.put('task', task);
      return jsonResponse(
        {
          error: 'Injected fault: 502 Bad Gateway on first tasks/result',
          fault: 'transient_502_on_result',
          taskId: task.taskId,
        },
        502,
        { ...baseHeaders, 'X-Injected-Fault': 'transient_502_on_result' },
      );
    }

    const shouldCutStream =
      task.faultMode === 'cut_sse_on_result' &&
      task.counters.faultInjectedCount === 0;
    if (shouldCutStream) {
      task.counters.faultInjectedCount += 1;
      task.counters.lastInjectedFault = 'cut_sse_on_result';
    }
    await storage.put('task', task);

    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      ...baseHeaders,
      ...(shouldCutStream ? { 'X-Injected-Fault': 'cut_sse_on_result' } : {}),
    };

    const signal = request.signal;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (shouldCutStream) {
            controller.enqueue(
              encodeSseMessage({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken: task.taskId,
                  progress: 25,
                  total: 100,
                  message: 'Audit checkpoint 1/4 before SSE drop',
                },
              }),
            );
            await delay(80, signal);
            controller.close();
            return;
          }

          let step = 0;
          while (!signal.aborted) {
            const latest = (await storage.get<PersistedTask>('task')) ?? task;
            const status = computeTaskStatus(latest);

            if (status === 'cancelled') {
              controller.enqueue(
                encodeSseMessage({
                  jsonrpc: '2.0',
                  id: payload.rpcId,
                  error: {
                    code: -32002,
                    message: 'Task was cancelled',
                  },
                }),
              );
              controller.close();
              return;
            }

            if (status === 'completed') {
              controller.enqueue(
                encodeSseMessage({
                  jsonrpc: '2.0',
                  id: payload.rpcId,
                  result: latest.result,
                }),
              );
              controller.close();
              return;
            }

            step += 1;
            const pct = Math.min(95, Math.round(computeProgressFraction(latest) * 100));
            controller.enqueue(
              encodeSseMessage({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken: latest.taskId,
                  progress: pct,
                  total: 100,
                  message: `${latest.toolName} stage ${step} (${pct}%)`,
                },
              }),
            );

            const remaining = Math.max(50, latest.createdAt + latest.durationMs - Date.now());
            const waitMs = Math.min(
              remaining,
              Math.max(120, Math.min(1000, Math.floor(latest.durationMs / 4))),
            );
            await delay(waitMs, signal);
          }

          controller.close();
        } catch {
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        }
      },
    });

    return new Response(stream, { status: 200, headers: sseHeaders });
  }

  if (payload.method === 'subscriptions/listen') {
    task.counters.listenAttempts += 1;
    task.lastUpdatedAt = Date.now();
    if (
      task.faultMode === 'transient_502_on_result' &&
      task.counters.faultInjectedCount === 0
    ) {
      task.counters.faultInjectedCount += 1;
      task.counters.lastInjectedFault = 'transient_502_on_result';
      await storage.put('task', task);
      return jsonResponse(
        {
          error: 'Injected fault: 502 Bad Gateway on first subscriptions/listen',
          fault: 'transient_502_on_result',
          taskId: task.taskId,
        },
        502,
        { ...baseHeaders, 'X-Injected-Fault': 'transient_502_on_result' },
      );
    }

    const shouldCutStream =
      task.faultMode === 'cut_sse_on_result' &&
      task.counters.faultInjectedCount === 0;
    if (shouldCutStream) {
      task.counters.faultInjectedCount += 1;
      task.counters.lastInjectedFault = 'cut_sse_on_result';
    }
    await storage.put('task', task);

    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      ...baseHeaders,
      ...(shouldCutStream ? { 'X-Injected-Fault': 'cut_sse_on_result' } : {}),
    };

    const subscriptionId = payload.rpcId;
    const signal = request.signal;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(
            encodeSseMessage({
              jsonrpc: '2.0',
              method: 'notifications/subscriptions/acknowledged',
              params: {
                notifications: {
                  taskIds: [task.taskId],
                },
                _meta: {
                  [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
                },
              },
            }),
          );

          if (shouldCutStream) {
            await delay(90, signal);
            controller.enqueue(
              encodeSseMessage({
                jsonrpc: '2.0',
                method: 'notifications/tasks',
                params: {
                  ...formatModernTask(task),
                  _meta: {
                    [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
                  },
                },
              }),
            );
            await delay(60, signal);
            controller.close();
            return;
          }

          while (!signal.aborted) {
            const latest = (await storage.get<PersistedTask>('task')) ?? task;
            const status = computeTaskStatus(latest);

            controller.enqueue(
              encodeSseMessage({
                jsonrpc: '2.0',
                method: 'notifications/tasks',
                params: {
                  ...formatModernTask(latest),
                  _meta: {
                    [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
                  },
                },
              }),
            );

            if (status !== 'working') {
              controller.enqueue(
                encodeSseMessage({
                  jsonrpc: '2.0',
                  id: subscriptionId,
                  result: {},
                }),
              );
              controller.close();
              return;
            }

            const remaining = Math.max(50, latest.createdAt + latest.durationMs - Date.now());
            const waitMs = Math.min(
              remaining,
              Math.max(120, Math.min(1000, Math.floor(latest.durationMs / 4))),
            );
            await delay(waitMs, signal);
          }

          controller.close();
        } catch {
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        }
      },
    });

    return new Response(stream, { status: 200, headers: sseHeaders });
  }

  return jsonRpcError(
    payload.rpcId,
    -32601,
    `Method not supported by task DO: ${payload.method}`,
    200,
    baseHeaders,
  );
}
