import { isToolError } from '@tensorpass/aiconnect';
import { McpToolSource, type McpFetch } from '@tensorpass/aiconnect/mcp';
import type { FaultMode, ProtocolVersion, TaskInspection } from '../../../worker/src/types.ts';

export type MatrixCellStatus = 'pending' | 'running' | 'PASS' | 'FAIL' | 'N/A';

export interface BrowserMatrixRow {
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  status: MatrixCellStatus;
  faultInjectedCount: number;
  toolsCallCount: number;
  elapsedMs: number | null;
  detail: string;
}

const PROTOCOLS: readonly ProtocolVersion[] = ['2025-11-25', '2026-07-28'];
const FAULTS: readonly FaultMode[] = [
  'healthy',
  'cut_sse_on_result',
  'transient_502_on_result',
  'drop_first_poll',
  'slow_for_cancel',
];

export function createInitialMatrixRows(): BrowserMatrixRow[] {
  const rows: BrowserMatrixRow[] = [];
  for (const protocol of PROTOCOLS) {
    for (const faultMode of FAULTS) {
      rows.push({
        protocol,
        faultMode,
        status: 'pending',
        faultInjectedCount: 0,
        toolsCallCount: 0,
        elapsedMs: null,
        detail: 'Queued',
      });
    }
  }
  return rows;
}

async function waitForCancelled(
  baseUrl: string,
  taskId: string,
  timeoutMs = 3_000,
): Promise<TaskInspection | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`);
    if (res.ok) {
      const inspected = (await res.json()) as TaskInspection;
      if (inspected.status === 'cancelled') return inspected;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  return null;
}

async function runSingleCell(
  baseUrl: string,
  protocol: ProtocolVersion,
  faultMode: FaultMode,
  outerSignal?: AbortSignal,
): Promise<BrowserMatrixRow> {
  const started = performance.now();
  let toolsCallCount = 0;
  let capturedTaskId: string | null = null;
  let cancelTriggerResolve: (() => void) | null = null;
  const cancelTrigger = new Promise<void>((resolve) => {
    cancelTriggerResolve = resolve;
  });

  const durationMs =
    faultMode === 'slow_for_cancel'
      ? 30_000
      : faultMode === 'cut_sse_on_result'
        ? 850
        : 450;
  const ttlMs =
    protocol === '2025-11-25' && faultMode === 'cut_sse_on_result' ? 1_800 : 15_000;

  const customFetch: McpFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-Fault-Mode', faultMode);
    headers.set('X-Task-Duration-Ms', String(durationMs));
    headers.set('X-Task-Ttl-Ms', String(ttlMs));

    let method = 'HTTP';
    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as { method?: string };
        if (parsed.method) method = parsed.method;
      } catch {
        // Non-JSON body
      }
    }
    if (method === 'tools/call') {
      toolsCallCount += 1;
    }
    if (
      faultMode === 'slow_for_cancel' &&
      (method === 'tasks/result' || method === 'subscriptions/listen')
    ) {
      cancelTriggerResolve?.();
    }

    const res = await fetch(input, { ...init, headers });
    const contentType = res.headers.get('Content-Type') ?? '';
    if (method === 'tools/call' && contentType.includes('application/json')) {
      try {
        const json = (await res.clone().json()) as {
          result?: { taskId?: string; task?: { taskId?: string } };
        };
        const tid = json.result?.taskId ?? json.result?.task?.taskId ?? null;
        if (tid) capturedTaskId = tid;
      } catch {
        // Ignore
      }
    }
    return res;
  };

  const source = new McpToolSource(
    `${baseUrl}/mcp?protocol=${protocol}`,
    `matrix-${protocol}-${faultMode}`,
    { fetch: customFetch, announce: false },
  );

  await source.listTools({ signal: outerSignal });

  if (faultMode === 'slow_for_cancel') {
    const abortController = new AbortController();
    const onOuterAbort = () => abortController.abort(outerSignal?.reason);
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    const callPromise = source.callTool(
      'run_compliance_audit',
      { target: 'prod-matrix-eu' },
      { signal: abortController.signal },
    );

    await cancelTrigger;
    abortController.abort();
    try {
      await callPromise;
    } catch {
      // Expected AbortError
    } finally {
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }

    const inspected = capturedTaskId
      ? await waitForCancelled(baseUrl, capturedTaskId)
      : null;
    const elapsedMs = Math.round(performance.now() - started);
    const ok = inspected?.status === 'cancelled';
    return {
      protocol,
      faultMode,
      status: ok ? 'PASS' : 'FAIL',
      faultInjectedCount: inspected?.faultInjectedCount ?? 0,
      toolsCallCount,
      elapsedMs,
      detail: ok
        ? 'tasks/cancel confirmed (status=cancelled)'
        : 'Server did not confirm cancellation',
    };
  }

  const output = await source.callTool(
    'run_compliance_audit',
    { target: 'prod-matrix-eu' },
    { signal: outerSignal },
  );
  const elapsedMs = Math.round(performance.now() - started);

  let inspected: TaskInspection | null = null;
  if (capturedTaskId) {
    const res = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(capturedTaskId)}`);
    if (res.ok) {
      inspected = (await res.json()) as TaskInspection;
    }
  }

  const faultInjectedCount = inspected?.faultInjectedCount ?? 0;
  const isErr = typeof output === 'string' && isToolError(output);

  if (protocol === '2025-11-25' && faultMode === 'drop_first_poll') {
    return {
      protocol,
      faultMode,
      status: 'N/A',
      faultInjectedCount,
      toolsCallCount,
      elapsedMs,
      detail: 'Not exercised (2025-11-25 skips tasks/get)',
    };
  }

  if (isErr) {
    const detail =
      protocol === '2025-11-25' && faultMode === 'cut_sse_on_result'
        ? '0.1.27 #1586 — hung until TTL, then INTERRUPTED'
        : protocol === '2025-11-25' && faultMode === 'transient_502_on_result'
          ? '0.1.27 — immediate INTERRUPTED on 502 (no retry)'
          : `Tool error: ${String(output).slice(0, 80)}`;
    return {
      protocol,
      faultMode,
      status: 'FAIL',
      faultInjectedCount,
      toolsCallCount,
      elapsedMs,
      detail,
    };
  }

  const detail =
    faultMode === 'healthy'
      ? protocol === '2026-07-28'
        ? 'Completed via subscriptions/listen'
        : 'Completed cleanly'
      : faultMode === 'drop_first_poll'
        ? `Recovered after 503 poll (${inspected?.pollAttempts ?? 2} polls)`
        : `Recovered (${inspected?.listenAttempts ?? 2} listen attempts)`;

  return {
    protocol,
    faultMode,
    status: 'PASS',
    faultInjectedCount,
    toolsCallCount,
    elapsedMs,
    detail,
  };
}

export async function runBrowserFaultMatrix(
  baseUrl: string,
  onUpdate: (rows: BrowserMatrixRow[]) => void,
  signal?: AbortSignal,
): Promise<BrowserMatrixRow[]> {
  const rows = createInitialMatrixRows();
  onUpdate([...rows]);

  for (let i = 0; i < rows.length; i += 1) {
    if (signal?.aborted) break;
    const current = rows[i]!;
    rows[i] = { ...current, status: 'running', detail: 'Running...' };
    onUpdate([...rows]);

    try {
      rows[i] = await runSingleCell(baseUrl, current.protocol, current.faultMode, signal);
    } catch (error) {
      rows[i] = {
        ...current,
        status: 'FAIL',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    onUpdate([...rows]);
  }

  return rows;
}

export function formatMatrixReproMarkdown(
  rows: BrowserMatrixRow[],
  baseUrl: string,
): string {
  const header = [
    '### AI Connect MCP Tasks Lab — Browser Resilience Matrix (`@tensorpass/aiconnect@0.1.27`)',
    '',
    `- **Endpoint:** \`${baseUrl}/mcp\``,
    `- **Captured:** ${new Date().toISOString()}`,
    '',
    '| Protocol | Fault Mode | Status | Faults | `tools/call` | Elapsed | Observed Behavior |',
    '| --- | --- | --- | ---: | ---: | ---: | --- |',
  ];
  const body = rows.map(
    (r) =>
      `| \`${r.protocol}\` | \`${r.faultMode}\` | **${r.status}** | ${r.faultInjectedCount} | ${r.toolsCallCount} | ${r.elapsedMs !== null ? `${r.elapsedMs}ms` : '—'} | ${r.detail} |`,
  );
  return [...header, ...body].join('\n');
}
