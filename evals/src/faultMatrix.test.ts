import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpToolSource, type McpFetch } from '@tensorpass/aiconnect/mcp';
import { isToolError, type ToolResultPart } from '@tensorpass/aiconnect';
import { startLocalMcpServer, type LocalMcpServer } from './localServer.ts';
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  TASKS_EXTENSION,
} from '../../worker/src/mcpCore.ts';
import type { FaultMode, ProtocolVersion, TaskInspection } from '../../worker/src/types.ts';

function expectTextOutput(output: string | ToolResultPart[]): string {
  expect(typeof output).toBe('string');
  return output as string;
}

function isAbortRejection(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.message.includes('AbortError')) return true;
  return false;
}

interface WireTraceEntry {
  method: string;
  httpStatus: number;
  injectedFault: string | null;
}

interface MatrixRow {
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  faultInjectedCount: number;
  toolsCallCount: number;
  executedCount: number;
  outcome: string;
  elapsedMs: number;
}

function createTracedFetch(options: {
  faultMode: FaultMode;
  durationMs?: number;
  ttlMs?: number;
  idempotencyKey?: string;
  onTaskId?: (taskId: string) => void;
  onMethodDispatched?: (method: string) => void;
}) {
  const trace: WireTraceEntry[] = [];
  let toolsCallCount = 0;
  let capturedTaskId: string | null = null;

  const tracingFetch: McpFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-Fault-Mode', options.faultMode);
    if (options.durationMs !== undefined) {
      headers.set('X-Task-Duration-Ms', String(options.durationMs));
    }
    if (options.ttlMs !== undefined) {
      headers.set('X-Task-Ttl-Ms', String(options.ttlMs));
    }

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
      if (options.idempotencyKey) {
        headers.set('X-Idempotency-Key', options.idempotencyKey);
      }
    }

    options.onMethodDispatched?.(method);

    const res = await fetch(input, { ...init, headers });
    const injectedFault = res.headers.get('X-Injected-Fault');
    trace.push({ method, httpStatus: res.status, injectedFault });

    const contentType = res.headers.get('Content-Type') ?? '';
    if (method === 'tools/call' && contentType.includes('application/json')) {
      const cloned = res.clone();
      try {
        const body = (await cloned.json()) as {
          result?: { taskId?: string; task?: { taskId?: string } };
        };
        const tid = body.result?.taskId ?? body.result?.task?.taskId ?? null;
        if (tid) {
          capturedTaskId = tid;
          options.onTaskId?.(tid);
        }
      } catch {
        // Ignore parse failures
      }
    }

    return res;
  };

  return {
    tracingFetch,
    trace,
    getToolsCallCount: () => toolsCallCount,
    getTaskId: () => capturedTaskId,
  };
}

async function inspectServerTask(
  baseUrl: string,
  taskId: string,
): Promise<TaskInspection> {
  const res = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`);
  if (!res.ok) {
    throw new Error(`Failed to inspect task ${taskId}: HTTP ${res.status}`);
  }
  return (await res.json()) as TaskInspection;
}

async function waitForServerStatus(
  baseUrl: string,
  taskId: string,
  expected: string,
  timeoutMs = 3_000,
): Promise<TaskInspection> {
  const deadline = Date.now() + timeoutMs;
  let latest = await inspectServerTask(baseUrl, taskId);
  while (latest.status !== expected && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    latest = await inspectServerTask(baseUrl, taskId);
  }
  return latest;
}

function formatMatrixMarkdown(rows: MatrixRow[]): string {
  const header = [
    '| Protocol | Fault Mode | Faults Injected | `tools/call` | Executed | Observed Outcome (`@tensorpass/aiconnect@0.1.27`) | Elapsed |',
    '| --- | --- | ---: | ---: | ---: | --- | ---: |',
  ];
  const body = rows.map(
    (r) =>
      `| \`${r.protocol}\` | \`${r.faultMode}\` | ${r.faultInjectedCount} | ${r.toolsCallCount} | ${r.executedCount} | ${r.outcome} | ${r.elapsedMs}ms |`,
  );
  return [...header, ...body].join('\n');
}

describe('AI Connect MCP Tasks Lab — Resilience Matrix (@tensorpass/aiconnect@0.1.27)', () => {
  let server: LocalMcpServer;
  const matrixRows: MatrixRow[] = [];

  beforeAll(async () => {
    server = await startLocalMcpServer();
  });

  afterAll(async () => {
    if (matrixRows.length > 0) {
      console.log('\n### Verified Resilience Matrix (`@tensorpass/aiconnect@0.1.27`)\n');
      console.log(formatMatrixMarkdown(matrixRows));
      console.log('');
    }
    await server.close();
  });

  describe('2025-11-25 protocol (legacy tasks)', () => {
    const protocol: ProtocolVersion = '2025-11-25';

    it('healthy — completes compliance audit end to end', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'healthy',
        durationMs: 350,
        ttlMs: 10_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2025-healthy',
        { fetch: harness.tracingFetch, announce: false },
      );

      const tools = await source.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        'run_compliance_audit',
        'apply_remediation',
      ]);

      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      const text = expectTextOutput(output);
      expect(isToolError(text)).toBe(false);
      const parsed = JSON.parse(text) as {
        auditId: string;
        target: string;
        findings: unknown[];
      };
      expect(parsed.target).toBe('prod-payments-eu');
      expect(parsed.findings.length).toBeGreaterThan(0);

      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);
      expect(inspected.status).toBe('completed');
      expect(inspected.faultInjectedCount).toBe(0);

      matrixRows.push({
        protocol,
        faultMode: 'healthy',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'PASS — completed cleanly',
        elapsedMs,
      });
    });

    it('cut_sse_on_result — reproduces #1586 (hangs until TTL, then INTERRUPTED in 0.1.27)', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'cut_sse_on_result',
        durationMs: 700,
        ttlMs: 1_800,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2025-cut-sse',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(inspected.faultInjectedCount).toBe(1);
      expect(inspected.resultAttempts).toBe(1);
      const text = expectTextOutput(output);
      expect(isToolError(text)).toBe(true);
      expect(text.toLowerCase()).toContain('interrupted');
      expect(elapsedMs).toBeGreaterThanOrEqual(1_500);

      matrixRows.push({
        protocol,
        faultMode: 'cut_sse_on_result',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'FAIL (0.1.27 #1586) — hung until TTL, then INTERRUPTED',
        elapsedMs,
      });
    });

    it('transient_502_on_result — returns INTERRUPTED immediately on HTTP 502 (no retry in 0.1.27)', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'transient_502_on_result',
        durationMs: 400,
        ttlMs: 10_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2025-502',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(inspected.faultInjectedCount).toBe(1);
      expect(inspected.resultAttempts).toBe(1);
      const text = expectTextOutput(output);
      expect(isToolError(text)).toBe(true);
      expect(text.toLowerCase()).toContain('interrupted');
      expect(elapsedMs).toBeLessThan(1_500);

      matrixRows.push({
        protocol,
        faultMode: 'transient_502_on_result',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'FAIL (0.1.27) — immediate INTERRUPTED on 502 (no retry)',
        elapsedMs,
      });
    });

    it('drop_first_poll — not exercised on 2025-11-25 (legacy waits on tasks/result without polling tasks/get)', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'drop_first_poll',
        durationMs: 300,
        ttlMs: 10_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2025-drop-poll',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(isToolError(expectTextOutput(output))).toBe(false);
      expect(inspected.pollAttempts).toBe(0);
      expect(inspected.faultInjectedCount).toBe(0);

      matrixRows.push({
        protocol,
        faultMode: 'drop_first_poll',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'N/A — not exercised (2025-11-25 skips tasks/get)',
        elapsedMs,
      });
    });

    it('slow_for_cancel — visitor AbortError triggers tasks/cancel and cancels task on server', async () => {
      const started = Date.now();
      const abortController = new AbortController();
      let resultDispatchedResolve!: () => void;
      const resultDispatched = new Promise<void>((r) => {
        resultDispatchedResolve = r;
      });

      const harness = createTracedFetch({
        faultMode: 'slow_for_cancel',
        durationMs: 30_000,
        ttlMs: 60_000,
        onMethodDispatched: (method) => {
          if (method === 'tasks/result') {
            resultDispatchedResolve();
          }
        },
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2025-cancel',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const callPromise = source.callTool(
        'run_compliance_audit',
        { target: 'prod-payments-eu' },
        { signal: abortController.signal },
      );

      await resultDispatched;
      abortController.abort();

      await expect(callPromise).rejects.toSatisfy(isAbortRejection);
      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await waitForServerStatus(server.baseUrl, taskId!, 'cancelled');
      const elapsedMs = Date.now() - started;

      expect(inspected.status).toBe('cancelled');
      expect(inspected.cancelledAt).not.toBeNull();

      matrixRows.push({
        protocol,
        faultMode: 'slow_for_cancel',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'PASS — tasks/cancel sent, server status=cancelled',
        elapsedMs,
      });
    });
  });

  describe('2026-07-28 protocol (modern tasks extension)', () => {
    const protocol: ProtocolVersion = '2026-07-28';

    it('healthy — completes compliance audit via subscriptions/listen', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'healthy',
        durationMs: 400,
        ttlMs: 15_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2026-healthy',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      const text = expectTextOutput(output);
      expect(isToolError(text)).toBe(false);
      const parsed = JSON.parse(text) as { auditId: string; score: number };
      expect(parsed.score).toBe(86);

      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);
      expect(inspected.status).toBe('completed');
      expect(inspected.faultInjectedCount).toBe(0);
      expect(inspected.listenAttempts).toBe(1);

      matrixRows.push({
        protocol,
        faultMode: 'healthy',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'PASS — completed via subscriptions/listen',
        elapsedMs,
      });
    });

    it('cut_sse_on_result — recovers automatically by reconnecting subscriptions/listen', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'cut_sse_on_result',
        durationMs: 900,
        ttlMs: 15_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2026-cut-sse',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      expect(isToolError(expectTextOutput(output))).toBe(false);
      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(inspected.status).toBe('completed');
      expect(inspected.faultInjectedCount).toBe(1);
      expect(inspected.listenAttempts).toBeGreaterThanOrEqual(2);
      expect(harness.getToolsCallCount()).toBe(1);

      matrixRows.push({
        protocol,
        faultMode: 'cut_sse_on_result',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: `PASS — reconnected (${inspected.listenAttempts} listen attempts)`,
        elapsedMs,
      });
    });

    it('transient_502_on_result — retries subscriptions/listen after 502 and completes', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'transient_502_on_result',
        durationMs: 500,
        ttlMs: 15_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2026-502',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      expect(isToolError(expectTextOutput(output))).toBe(false);
      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(inspected.status).toBe('completed');
      expect(inspected.faultInjectedCount).toBe(1);
      expect(inspected.listenAttempts).toBeGreaterThanOrEqual(2);
      expect(harness.getToolsCallCount()).toBe(1);

      matrixRows.push({
        protocol,
        faultMode: 'transient_502_on_result',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: `PASS — recovered after 502 (${inspected.listenAttempts} listen attempts)`,
        elapsedMs,
      });
    });

    it('drop_first_poll — recovers from 503 on first tasks/get via resubscription', async () => {
      const started = Date.now();
      const harness = createTracedFetch({
        faultMode: 'drop_first_poll',
        durationMs: 700,
        ttlMs: 15_000,
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2026-drop-poll',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const output = await source.callTool('run_compliance_audit', {
        target: 'prod-payments-eu',
      });
      const elapsedMs = Date.now() - started;

      expect(isToolError(expectTextOutput(output))).toBe(false);
      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await inspectServerTask(server.baseUrl, taskId!);

      expect(inspected.status).toBe('completed');
      expect(inspected.faultInjectedCount).toBe(1);
      expect(inspected.pollAttempts).toBeGreaterThanOrEqual(2);
      expect(harness.getToolsCallCount()).toBe(1);

      matrixRows.push({
        protocol,
        faultMode: 'drop_first_poll',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: `PASS — recovered after 503 poll (${inspected.pollAttempts} polls)`,
        elapsedMs,
      });
    });

    it('slow_for_cancel — visitor AbortError sends tasks/cancel and cancels task on server', async () => {
      const started = Date.now();
      const abortController = new AbortController();
      let listenDispatchedResolve!: () => void;
      const listenDispatched = new Promise<void>((r) => {
        listenDispatchedResolve = r;
      });

      const harness = createTracedFetch({
        faultMode: 'slow_for_cancel',
        durationMs: 30_000,
        ttlMs: 60_000,
        onMethodDispatched: (method) => {
          if (method === 'subscriptions/listen') {
            listenDispatchedResolve();
          }
        },
      });
      const source = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=${protocol}`,
        'eval-2026-cancel',
        { fetch: harness.tracingFetch, announce: false },
      );

      await source.listTools();
      const callPromise = source.callTool(
        'run_compliance_audit',
        { target: 'prod-payments-eu' },
        { signal: abortController.signal },
      );

      await listenDispatched;
      abortController.abort();

      await expect(callPromise).rejects.toSatisfy(isAbortRejection);
      const taskId = harness.getTaskId();
      expect(taskId).toBeTruthy();
      const inspected = await waitForServerStatus(server.baseUrl, taskId!, 'cancelled');
      const elapsedMs = Date.now() - started;

      expect(inspected.status).toBe('cancelled');
      expect(inspected.cancelledAt).not.toBeNull();

      matrixRows.push({
        protocol,
        faultMode: 'slow_for_cancel',
        faultInjectedCount: inspected.faultInjectedCount,
        toolsCallCount: harness.getToolsCallCount(),
        executedCount: inspected.executedCount,
        outcome: 'PASS — tasks/cancel sent, server status=cancelled',
        elapsedMs,
      });
    });
  });

  describe('Idempotency, Concurrency & Protocol Validation Guarantees', () => {
    it('apply_remediation executes at most once across sequential and concurrent independent McpToolSource instances', async () => {
      const idempotencyKey = `idem_${crypto.randomUUID()}`;
      const args = { auditId: 'aud_9f2a10bc', action: 'rotate-kms-key' };

      // Concurrent race across two independent McpToolSource instances sharing the same key.
      const harnessA = createTracedFetch({
        faultMode: 'healthy',
        durationMs: 250,
        idempotencyKey,
      });
      const harnessB = createTracedFetch({
        faultMode: 'healthy',
        durationMs: 250,
        idempotencyKey,
      });
      const sourceA = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=2026-07-28`,
        'eval-idem-a',
        { fetch: harnessA.tracingFetch, announce: false },
      );
      const sourceB = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=2025-11-25`,
        'eval-idem-b',
        { fetch: harnessB.tracingFetch, announce: false },
      );
      await Promise.all([sourceA.listTools(), sourceB.listTools()]);

      const [rawA, rawB] = await Promise.all([
        sourceA.callTool('apply_remediation', args),
        sourceB.callTool('apply_remediation', args),
      ]);

      const parsedA = JSON.parse(expectTextOutput(rawA)) as {
        receiptId: string;
        executedCount: number;
        replayed: boolean;
      };
      const parsedB = JSON.parse(expectTextOutput(rawB)) as {
        receiptId: string;
        executedCount: number;
        replayed: boolean;
      };

      expect(parsedA.receiptId).toBe(parsedB.receiptId);
      expect(parsedA.executedCount).toBe(1);
      expect(parsedB.executedCount).toBe(1);
      // Exactly one created and one replayed under concurrent execution.
      expect([parsedA.replayed, parsedB.replayed].sort()).toEqual([false, true]);

      // Authoritative check against Idempotency DO
      const idemRes = await fetch(
        `${server.baseUrl}/api/idempotency/${encodeURIComponent(idempotencyKey)}`,
      );
      expect(idemRes.status).toBe(200);
      const idemBody = (await idemRes.json()) as {
        found: boolean;
        record: { executedCount: number };
      };
      expect(idemBody.found).toBe(true);
      expect(idemBody.record.executedCount).toBe(1);

      // Reusing the same idempotencyKey with different arguments must be rejected
      const conflictRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'apply_remediation',
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'conflict-1',
          method: 'tools/call',
          params: {
            name: 'apply_remediation',
            arguments: { auditId: 'aud_9f2a10bc', action: 'different-action' },
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
              [CLIENT_CAPABILITIES_META_KEY]: {
                extensions: { [TASKS_EXTENSION]: {} },
              },
            },
          },
        }),
      });
      const conflictJson = (await conflictRes.json()) as {
        error?: { code: number; message: string };
      };
      expect(conflictJson.error?.code).toBe(-32602);
    });

    it('cancelled apply_remediation does not replay as applied on subsequent retry', async () => {
      const idempotencyKey = `idem_cancel_${crypto.randomUUID()}`;
      const args = { auditId: 'aud_cancel_1', action: 'revoke-session' };
      const abortController = new AbortController();
      let listenDispatchedResolve!: () => void;
      const listenDispatched = new Promise<void>((r) => {
        listenDispatchedResolve = r;
      });

      const harness1 = createTracedFetch({
        faultMode: 'slow_for_cancel',
        durationMs: 30_000,
        idempotencyKey,
        onMethodDispatched: (m) => {
          if (m === 'subscriptions/listen') listenDispatchedResolve();
        },
      });
      const source1 = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=2026-07-28`,
        'eval-cancel-idem-1',
        { fetch: harness1.tracingFetch, announce: false },
      );
      await source1.listTools();
      const firstCall = source1.callTool('apply_remediation', args, {
        signal: abortController.signal,
      });

      await listenDispatched;
      abortController.abort();
      await expect(firstCall).rejects.toSatisfy(
        (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
      );
      await waitForServerStatus(server.baseUrl, harness1.getTaskId()!, 'cancelled');

      // Retrying with the cancelled key must surface cancellation (not "applied").
      const harness2 = createTracedFetch({
        faultMode: 'healthy',
        durationMs: 250,
        idempotencyKey,
      });
      const source2 = new McpToolSource(
        `${server.baseUrl}/mcp?protocol=2026-07-28`,
        'eval-cancel-idem-2',
        { fetch: harness2.tracingFetch, announce: false },
      );
      await source2.listTools();
      const retryOutput = expectTextOutput(
        await source2.callTool('apply_remediation', args),
      );
      expect(isToolError(retryOutput)).toBe(true);
      expect(retryOutput.toLowerCase()).toContain('cancelled');
    });

    it('validates Origin, protocol versions, stateless subscriptions/listen, terminal cancel, and single-shot faults', async () => {
      // Disallowed cross-origin browser request must be rejected with 403 before MCP handling.
      const badOriginRes = await fetch(`${server.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(badOriginRes.status).toBe(403);

      // GET /mcp returns 405
      const getRes = await fetch(`${server.baseUrl}/mcp`, { method: 'GET' });
      expect(getRes.status).toBe(405);

      // Unsupported protocol returns 400 JSON-RPC error
      const badProtoRes = await fetch(`${server.baseUrl}/mcp?protocol=1999-01-01`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(badProtoRes.status).toBe(400);

      // Modern ping missing required headers/metadata returns 400 (-32600)
      const barePingRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'bare-1', method: 'ping' }),
      });
      expect(barePingRes.status).toBe(400);
      const barePingJson = (await barePingRes.json()) as { error?: { code: number } };
      expect(barePingJson.error?.code).toBe(-32600);

      // Conflicting MCP-Protocol-Version header returns JSON-RPC HeaderMismatch (-32020)
      const conflictProtoRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'hdr-proto', method: 'ping' }),
      });
      expect(conflictProtoRes.status).toBe(400);
      const conflictProtoJson = (await conflictProtoRes.json()) as {
        error?: { code: number };
      };
      expect(conflictProtoJson.error?.code).toBe(-32020);

      // Create a 2026-07-28 task with modern tasks extension opt-in and NO Mcp-Session-Id.
      const createRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'run_compliance_audit',
          'X-Task-Duration-Ms': '5000',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'call-1',
          method: 'tools/call',
          params: {
            name: 'run_compliance_audit',
            arguments: { target: 'stateless-check' },
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
              [CLIENT_CAPABILITIES_META_KEY]: {
                extensions: { [TASKS_EXTENSION]: {} },
              },
            },
          },
        }),
      });
      const created = (await createRes.json()) as {
        result: { taskId: string; lastUpdatedAt: string };
      };
      const taskId = created.result.taskId;
      expect(taskId).toBeTruthy();
      expect(created.result.lastUpdatedAt).toBeTruthy();

      // Stateless subscriptions/listen without Mcp-Session-Id acknowledges the taskId over SSE.
      const listenAbort = new AbortController();
      const listenRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'subscriptions/listen',
        },
        signal: listenAbort.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-1',
          method: 'subscriptions/listen',
          params: {
            notifications: { taskIds: [taskId] },
            _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28' },
          },
        }),
      });
      expect(listenRes.status).toBe(200);
      expect(listenRes.headers.get('Content-Type')).toContain('text/event-stream');
      const reader = listenRes.body!.getReader();
      const firstChunk = await reader.read();
      const sseText = new TextDecoder().decode(firstChunk.value);
      expect(sseText).toContain('notifications/subscriptions/acknowledged');
      expect(sseText).toContain(taskId);
      listenAbort.abort();
      await reader.cancel().catch(() => undefined);

      // Calling legacy tasks/result against a 2026-07-28 task is rejected (-32601).
      const wrongRevRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tasks/result',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'wrong-rev',
          method: 'tasks/result',
          params: {
            taskId,
            _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28' },
          },
        }),
      });
      const wrongRevJson = (await wrongRevRes.json()) as { error?: { code: number } };
      expect(wrongRevJson.error?.code).toBe(-32601);

      // Stateless tasks/cancel without Mcp-Session-Id transitions task to cancelled.
      const cancelRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tasks/cancel',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cancel-1',
          method: 'tasks/cancel',
          params: {
            taskId,
            _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28' },
          },
        }),
      });
      const cancelJson = (await cancelRes.json()) as {
        result: { taskId: string; status: string };
      };
      expect(cancelJson.result.taskId).toBe(taskId);
      expect(cancelJson.result.status).toBe('cancelled');

      // Cancelling an already-terminal task returns -32602.
      const secondCancelRes = await fetch(`${server.baseUrl}/mcp?protocol=2026-07-28`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tasks/cancel',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cancel-2',
          method: 'tasks/cancel',
          params: {
            taskId,
            _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28' },
          },
        }),
      });
      const secondCancelJson = (await secondCancelRes.json()) as {
        error?: { code: number };
      };
      expect(secondCancelJson.error?.code).toBe(-32602);
    });

    it('honors force-cancel tombstone when owner cancels between replay claim and task creation', async () => {
      const { createLocalBindings } = await import('./localServer.ts');
      const bindings = createLocalBindings();
      const replayTaskId = `task_tombstone_${crypto.randomUUID()}`;
      const taskDo = bindings.getTaskDo(replayTaskId);

      // Simulate owner cancelling and fanning out /force-cancel BEFORE replay /create runs.
      const fcRes = await taskDo.fetch(
        new Request('https://do.internal/force-cancel', { method: 'POST' }),
      );
      expect(fcRes.status).toBe(200);

      // Replay /create arrives afterwards and must inherit cancelled status immediately.
      const now = Date.now();
      await taskDo.fetch(
        new Request('https://do.internal/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: replayTaskId,
            toolName: 'apply_remediation',
            protocol: '2026-07-28',
            faultMode: 'healthy',
            args: { auditId: 'aud_1', action: 'rotate-kms-key' },
            createdAt: now,
            lastUpdatedAt: now,
            durationMs: 5000,
            ttlMs: 60000,
            cancelledAt: null,
            idempotencyKey: 'idem_tombstone',
            executedCount: 1,
            replayed: true,
            result: { content: [{ type: 'text', text: '{}' }] },
            counters: {
              resultAttempts: 0,
              listenAttempts: 0,
              pollAttempts: 0,
              faultInjectedCount: 0,
              lastInjectedFault: null,
            },
          }),
        }),
      );

      const inspectRes = await taskDo.fetch(
        new Request('https://do.internal/inspect', { method: 'GET' }),
      );
      const inspected = (await inspectRes.json()) as TaskInspection;
      expect(inspected.status).toBe('cancelled');
      expect(inspected.executedCount).toBe(0);
    });

    it('resumes an in-flight task after a simulated page reload via McpToolSource.resume() with 0 tools/call', async () => {
      // Provide an in-memory sessionStorage shim matching browser TaskRecord persistence.
      const store = new Map<string, string>();
      const fakeStorage = {
        get length() {
          return store.size;
        },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      };
      const prevWindow = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = { sessionStorage: fakeStorage };

      try {
        const conversationId = `conv_${crypto.randomUUID()}`;
        const callId = `call_${crypto.randomUUID()}`;
        const leaveController = new AbortController();
        let listenDispatchedResolve!: () => void;
        const listenDispatched = new Promise<void>((r) => {
          listenDispatchedResolve = r;
        });

        const harness1 = createTracedFetch({
          faultMode: 'healthy',
          durationMs: 700,
          ttlMs: 15_000,
          onMethodDispatched: (m) => {
            if (m === 'subscriptions/listen') listenDispatchedResolve();
          },
        });
        const source1 = new McpToolSource(
          `${server.baseUrl}/mcp?protocol=2026-07-28`,
          'eval-resume-1',
          { fetch: harness1.tracingFetch, announce: false },
        );
        await source1.listTools();
        const firstCall = source1.callTool(
          'run_compliance_audit',
          { target: 'prod-reload-eu' },
          { signal: leaveController.signal, conversationId, callId },
        );

        await listenDispatched;
        // Abort with a non-AbortError reason (simulating page reload / unmount):
        // TaskRecord keeps the taskId in sessionStorage and does NOT send tasks/cancel.
        leaveController.abort('tab-unloaded');
        await expect(firstCall).rejects.toBe('tab-unloaded');

        // Brand-new McpToolSource instance after "reload" resumes with 0 tools/call.
        const harness2 = createTracedFetch({
          faultMode: 'healthy',
          durationMs: 700,
          ttlMs: 15_000,
        });
        const source2 = new McpToolSource(
          `${server.baseUrl}/mcp?protocol=2026-07-28`,
          'eval-resume-2',
          { fetch: harness2.tracingFetch, announce: false },
        );
        const resumedPromise = source2.resume('run_compliance_audit', callId, {
          conversationId,
        });
        expect(resumedPromise).not.toBeNull();

        const resumedText = expectTextOutput(await resumedPromise!);
        expect(isToolError(resumedText)).toBe(false);
        const parsed = JSON.parse(resumedText) as { target: string; score: number };
        expect(parsed.target).toBe('prod-reload-eu');
        expect(parsed.score).toBe(86);
        expect(harness2.getToolsCallCount()).toBe(0);
      } finally {
        if (prevWindow === undefined) {
          delete (globalThis as { window?: unknown }).window;
        } else {
          (globalThis as { window?: unknown }).window = prevWindow;
        }
      }
    });
  });
});
