export type ProtocolVersion = '2025-11-25' | '2026-07-28';

export type FaultMode =
  | 'healthy'
  | 'cut_sse_on_result'
  | 'transient_502_on_result'
  | 'drop_first_poll'
  | 'slow_for_cancel';

export type TaskStatus = 'working' | 'completed' | 'failed' | 'cancelled';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface CallToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface FaultCounters {
  resultAttempts: number;
  listenAttempts: number;
  pollAttempts: number;
  faultInjectedCount: number;
  lastInjectedFault: string | null;
}

export interface PersistedTask {
  taskId: string;
  toolName: 'run_compliance_audit' | 'apply_remediation';
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  args: Record<string, unknown>;
  createdAt: number;
  lastUpdatedAt: number;
  durationMs: number;
  ttlMs: number;
  cancelledAt: number | null;
  idempotencyKey: string | null;
  executedCount: number;
  replayed: boolean;
  result: CallToolResult;
  counters: FaultCounters;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  argsHash: string;
  taskId: string;
  replayTaskIds: string[];
  executedCount: number;
  createdAt: number;
  durationMs: number;
  cancelledAt: number | null;
  result: CallToolResult;
}

export interface IdempotencyClaimInput {
  idempotencyKey: string;
  argsHash: string;
  taskId: string;
  durationMs: number;
  result: CallToolResult;
}

export type IdempotencyClaimOutcome =
  | { kind: 'created'; record: IdempotencyRecord }
  | { kind: 'replayed'; record: IdempotencyRecord }
  | { kind: 'cancelled'; record: IdempotencyRecord }
  | { kind: 'conflict'; message: string };

export interface TaskInspection {
  taskId: string;
  toolName: string;
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  status: TaskStatus;
  createdAt: number;
  lastUpdatedAt: number;
  durationMs: number;
  ttlMs: number;
  cancelledAt: number | null;
  idempotencyKey: string | null;
  executedCount: number;
  replayed: boolean;
  faultInjectedCount: number;
  lastInjectedFault: string | null;
  resultAttempts: number;
  listenAttempts: number;
  pollAttempts: number;
}

export interface TaskDoHandle {
  fetch(request: Request): Promise<Response>;
}

export interface IdempotencyDoHandle {
  fetch(request: Request): Promise<Response>;
}

export interface RouterBindings {
  getTaskDo(taskId: string): TaskDoHandle;
  getIdempotencyDo(idempotencyKey: string): IdempotencyDoHandle;
  allowedOrigins?: string[];
}
