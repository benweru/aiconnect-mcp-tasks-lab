import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isToolError } from '@tensorpass/aiconnect';
import { McpToolSource, type McpFetch } from '@tensorpass/aiconnect/mcp';
import { startLocalMcpServer } from './localServer.ts';
import type { FaultMode, ProtocolVersion, TaskInspection } from '../../worker/src/types.ts';

interface CliMatrixRow {
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  status: 'PASS' | 'FAIL' | 'N/A';
  faultInjectedCount: number;
  toolsCallCount: number;
  elapsedMs: number;
  detail: string;
}

interface MatrixSnapshot {
  sdkVersion: string;
  capturedAt: string;
  rows: CliMatrixRow[];
}

const PROTOCOLS: readonly ProtocolVersion[] = ['2025-11-25', '2026-07-28'];
const FAULTS: readonly FaultMode[] = [
  'healthy',
  'cut_sse_on_result',
  'transient_502_on_result',
  'drop_first_poll',
  'slow_for_cancel',
];

async function readInstalledSdkVersion(): Promise<string> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(
    __dirname,
    '../../node_modules/@tensorpass/aiconnect/package.json',
  );
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

async function runCell(
  baseUrl: string,
  protocol: ProtocolVersion,
  faultMode: FaultMode,
): Promise<CliMatrixRow> {
  const started = Date.now();
  let toolsCallCount = 0;
  let capturedTaskId: string | null = null;
  let cancelTriggerResolve: (() => void) | null = null;
  const cancelTrigger = new Promise<void>((r) => {
    cancelTriggerResolve = r;
  });

  const durationMs =
    faultMode === 'slow_for_cancel'
      ? 30_000
      : faultMode === 'cut_sse_on_result'
        ? 850
        : 450;
  const ttlMs =
    protocol === '2025-11-25' && faultMode === 'cut_sse_on_result' ? 1_800 : 15_000;

  const tracingFetch: McpFetch = async (input, init) => {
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
        // Ignore
      }
    }
    if (method === 'tools/call') toolsCallCount += 1;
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
    `cli-${protocol}-${faultMode}`,
    { fetch: tracingFetch, announce: false },
  );
  await source.listTools();

  if (faultMode === 'slow_for_cancel') {
    const abortController = new AbortController();
    const callPromise = source.callTool(
      'run_compliance_audit',
      { target: 'prod-cli-eu' },
      { signal: abortController.signal },
    );
    await cancelTrigger;
    abortController.abort();
    try {
      await callPromise;
    } catch {
      // Expected AbortError
    }
    const deadline = Date.now() + 3_000;
    let inspected: TaskInspection | null = null;
    while (capturedTaskId && Date.now() < deadline) {
      const r = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(capturedTaskId)}`);
      if (r.ok) {
        inspected = (await r.json()) as TaskInspection;
        if (inspected.status === 'cancelled') break;
      }
      await new Promise((res) => setTimeout(res, 50));
    }
    const ok = inspected?.status === 'cancelled';
    return {
      protocol,
      faultMode,
      status: ok ? 'PASS' : 'FAIL',
      faultInjectedCount: inspected?.faultInjectedCount ?? 0,
      toolsCallCount,
      elapsedMs: Date.now() - started,
      detail: ok ? 'tasks/cancel confirmed' : 'cancel not confirmed',
    };
  }

  const output = await source.callTool('run_compliance_audit', {
    target: 'prod-cli-eu',
  });
  const elapsedMs = Date.now() - started;

  let inspected: TaskInspection | null = null;
  if (capturedTaskId) {
    const r = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(capturedTaskId)}`);
    if (r.ok) inspected = (await r.json()) as TaskInspection;
  }

  if (protocol === '2025-11-25' && faultMode === 'drop_first_poll') {
    return {
      protocol,
      faultMode,
      status: 'N/A',
      faultInjectedCount: inspected?.faultInjectedCount ?? 0,
      toolsCallCount,
      elapsedMs,
      detail: 'Not exercised (2025-11-25 skips tasks/get)',
    };
  }

  const isErr = typeof output === 'string' && isToolError(output);
  if (isErr) {
    return {
      protocol,
      faultMode,
      status: 'FAIL',
      faultInjectedCount: inspected?.faultInjectedCount ?? 0,
      toolsCallCount,
      elapsedMs,
      detail:
        protocol === '2025-11-25' && faultMode === 'cut_sse_on_result'
          ? 'Hung until TTL -> INTERRUPTED (#1586)'
          : 'Immediate INTERRUPTED (no retry)',
    };
  }

  return {
    protocol,
    faultMode,
    status: 'PASS',
    faultInjectedCount: inspected?.faultInjectedCount ?? 0,
    toolsCallCount,
    elapsedMs,
    detail: 'Completed cleanly',
  };
}

function printCompareMarkdown(before: MatrixSnapshot, after: MatrixSnapshot) {
  console.log(
    `### SDK Resilience Diff: \`@tensorpass/aiconnect@${before.sdkVersion}\` → \`@${after.sdkVersion}\`\n`,
  );
  console.log(
    `| Protocol | Fault Mode | Before (\`${before.sdkVersion}\`) | After (\`${after.sdkVersion}\`) | Delta |`,
  );
  console.log('| --- | --- | --- | --- | --- |');
  for (const rowA of before.rows) {
    const rowB = after.rows.find(
      (r) => r.protocol === rowA.protocol && r.faultMode === rowA.faultMode,
    );
    const afterStatus = rowB ? `${rowB.status} (${rowB.elapsedMs}ms)` : 'MISSING';
    const delta =
      !rowB
        ? 'Missing'
        : rowA.status === rowB.status
          ? 'Unchanged'
          : `**${rowA.status} → ${rowB.status}**`;
    console.log(
      `| \`${rowA.protocol}\` | \`${rowA.faultMode}\` | ${rowA.status} (${rowA.elapsedMs}ms) | ${afterStatus} | ${delta} |`,
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'compare') {
    const beforePath = args[1];
    const afterPath = args[2];
    if (!beforePath || !afterPath) {
      console.error('Usage: npm run eval:compare -- <before.json> <after.json>');
      process.exit(1);
    }
    const before = JSON.parse(await fs.readFile(beforePath, 'utf8')) as MatrixSnapshot;
    const after = JSON.parse(await fs.readFile(afterPath, 'utf8')) as MatrixSnapshot;
    printCompareMarkdown(before, after);
    return;
  }

  let outPath: string | null = null;
  const outIdx = args.indexOf('--out');
  if (outIdx !== -1 && args[outIdx + 1]) {
    outPath = args[outIdx + 1]!;
  }

  const sdkVersion = await readInstalledSdkVersion();
  const server = await startLocalMcpServer();
  try {
    const rows: CliMatrixRow[] = [];
    for (const protocol of PROTOCOLS) {
      for (const faultMode of FAULTS) {
        rows.push(await runCell(server.baseUrl, protocol, faultMode));
      }
    }
    const snapshot: MatrixSnapshot = {
      sdkVersion,
      capturedAt: new Date().toISOString(),
      rows,
    };
    if (outPath) {
      await fs.writeFile(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      console.log(`Wrote resilience matrix snapshot (${sdkVersion}) to ${outPath}`);
    } else {
      console.log(JSON.stringify(snapshot, null, 2));
    }
  } finally {
    await server.close();
  }
}

void main();
