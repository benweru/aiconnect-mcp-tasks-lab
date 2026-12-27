import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpToolSource, type McpFetch } from '@tensorpass/aiconnect/mcp';
import { isToolError, type ToolResultPart } from '@tensorpass/aiconnect';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function expectText(output: string | ToolResultPart[]): string {
  expect(typeof output).toBe('string');
  return output as string;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Worker still starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for wrangler dev at ${baseUrl}`);
}

function makeFetch(headersMap: Record<string, string>): McpFetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(headersMap)) {
      headers.set(k, v);
    }
    return fetch(input, { ...init, headers });
  };
}

describe('Cloudflare Worker + Real Durable Objects Runtime (wrangler dev)', () => {
  let child: ChildProcess | null = null;
  let baseUrl = '';
  let stderrLog = '';

  beforeAll(async () => {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const wranglerBin = path.join(repoRoot, 'node_modules/.bin/wrangler');

    child = spawn(
      wranglerBin,
      [
        'dev',
        '--config',
        path.join(repoRoot, 'wrangler.toml'),
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--local',
        '--show-interactive-dev-session=false',
      ],
      {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: 'true' },
      },
    );

    child.stderr?.on('data', (chunk) => {
      stderrLog += String(chunk);
    });

    try {
      await waitForHealth(baseUrl, 25_000);
    } catch (err) {
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\nwrangler stderr:\n${stderrLog}`,
      );
    }
  }, 30_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('completes real McpToolSource calls on both 2026-07-28 and 2025-11-25 against real Durable Objects', async () => {
    const modernSource = new McpToolSource(
      `${baseUrl}/mcp?protocol=2026-07-28`,
      'worker-smoke-2026',
      {
        fetch: makeFetch({
          'X-Fault-Mode': 'cut_sse_on_result',
          'X-Task-Duration-Ms': '700',
        }),
        announce: false,
      },
    );
    await modernSource.listTools();
    const modernOut = expectText(
      await modernSource.callTool('run_compliance_audit', {
        target: 'worker-prod-eu',
      }),
    );
    expect(isToolError(modernOut)).toBe(false);
    expect(JSON.parse(modernOut).target).toBe('worker-prod-eu');

    const legacySource = new McpToolSource(
      `${baseUrl}/mcp?protocol=2025-11-25`,
      'worker-smoke-2025',
      {
        fetch: makeFetch({
          'X-Fault-Mode': 'healthy',
          'X-Task-Duration-Ms': '300',
        }),
        announce: false,
      },
    );
    await legacySource.listTools();
    const legacyOut = expectText(
      await legacySource.callTool('run_compliance_audit', {
        target: 'worker-legacy-us',
      }),
    );
    expect(isToolError(legacyOut)).toBe(false);
    expect(JSON.parse(legacyOut).target).toBe('worker-legacy-us');
  });

  it('enforces concurrent same-key at-most-once remediation on real McpIdempotencyDO', async () => {
    const idempotencyKey = `worker_idem_${crypto.randomUUID()}`;
    const args = { auditId: 'aud_worker_1', action: 'rotate-kms-key' };

    const sourceA = new McpToolSource(
      `${baseUrl}/mcp?protocol=2026-07-28`,
      'worker-idem-a',
      {
        fetch: makeFetch({
          'X-Fault-Mode': 'healthy',
          'X-Task-Duration-Ms': '400',
          'X-Idempotency-Key': idempotencyKey,
        }),
        announce: false,
      },
    );
    const sourceB = new McpToolSource(
      `${baseUrl}/mcp?protocol=2025-11-25`,
      'worker-idem-b',
      {
        fetch: makeFetch({
          'X-Fault-Mode': 'healthy',
          'X-Task-Duration-Ms': '400',
          'X-Idempotency-Key': idempotencyKey,
        }),
        announce: false,
      },
    );

    await Promise.all([sourceA.listTools(), sourceB.listTools()]);
    const [rawA, rawB] = await Promise.all([
      sourceA.callTool('apply_remediation', args),
      sourceB.callTool('apply_remediation', args),
    ]);

    const parsedA = JSON.parse(expectText(rawA)) as {
      receiptId: string;
      executedCount: number;
      replayed: boolean;
    };
    const parsedB = JSON.parse(expectText(rawB)) as {
      receiptId: string;
      executedCount: number;
      replayed: boolean;
    };

    expect(parsedA.receiptId).toBe(parsedB.receiptId);
    expect(parsedA.executedCount).toBe(1);
    expect(parsedB.executedCount).toBe(1);
    expect([parsedA.replayed, parsedB.replayed].sort()).toEqual([false, true]);

    const inspectRes = await fetch(
      `${baseUrl}/api/idempotency/${encodeURIComponent(idempotencyKey)}`,
    );
    const inspectBody = (await inspectRes.json()) as {
      found: boolean;
      record: { executedCount: number };
    };
    expect(inspectBody.found).toBe(true);
    expect(inspectBody.record.executedCount).toBe(1);
  });

  it('rejects cross-revision tasks/get and keeps cancelled owner + replay consistent on real DOs', async () => {
    const idempotencyKey = `worker_cancel_${crypto.randomUUID()}`;
    const args = { auditId: 'aud_worker_cancel', action: 'revoke-token' };

    // Create owner remediation task on 2026-07-28 with slow duration
    const ownerRes = await fetch(`${baseUrl}/mcp?protocol=2026-07-28`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'apply_remediation',
        'X-Task-Duration-Ms': '5000',
        'X-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'owner-1',
        method: 'tools/call',
        params: {
          name: 'apply_remediation',
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { 'io.modelcontextprotocol/tasks': {} },
            },
          },
        },
      }),
    });
    const ownerJson = (await ownerRes.json()) as { result: { taskId: string } };
    const ownerTaskId = ownerJson.result.taskId;

    // Cross-revision tasks/get (legacy request for modern task) must be rejected (-32600).
    const mismatchRes = await fetch(`${baseUrl}/mcp?protocol=2025-11-25`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'mismatch-1',
        method: 'tasks/get',
        params: { taskId: ownerTaskId },
      }),
    });
    const mismatchJson = (await mismatchRes.json()) as { error?: { code: number } };
    expect(mismatchJson.error?.code).toBe(-32600);

    // Concurrent replay arrives while owner is still working; must NOT finish early
    const replayRes = await fetch(`${baseUrl}/mcp?protocol=2026-07-28`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'apply_remediation',
        'X-Task-Duration-Ms': '100',
        'X-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'replay-1',
        method: 'tools/call',
        params: {
          name: 'apply_remediation',
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { 'io.modelcontextprotocol/tasks': {} },
            },
          },
        },
      }),
    });
    const replayJson = (await replayRes.json()) as {
      result: { taskId: string; status: string };
    };
    const replayTaskId = replayJson.result.taskId;
    expect(replayJson.result.status).toBe('working');

    // Cancel the owner task -> must also propagate cancellation to the in-flight replay task
    const cancelRes = await fetch(`${baseUrl}/mcp?protocol=2026-07-28`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tasks/cancel',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cancel-owner',
        method: 'tasks/cancel',
        params: {
          taskId: ownerTaskId,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    });
    const cancelJson = (await cancelRes.json()) as { result: { status: string } };
    expect(cancelJson.result.status).toBe('cancelled');

    const replayPollRes = await fetch(`${baseUrl}/mcp?protocol=2026-07-28`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tasks/get',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'poll-replay',
        method: 'tasks/get',
        params: {
          taskId: replayTaskId,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    });
    const replayPollJson = (await replayPollRes.json()) as {
      result: { status: string };
    };
    expect(replayPollJson.result.status).toBe('cancelled');
    // Also check HeaderMismatch (-32020) when Mcp-Method disagrees with JSON-RPC method.
    const mismatchHeaderRes = await fetch(`${baseUrl}/mcp?protocol=2026-07-28`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'hdr-1', method: 'ping' }),
    });
    expect(mismatchHeaderRes.status).toBe(400);
    const mismatchHeaderJson = (await mismatchHeaderRes.json()) as {
      error?: { code: number };
    };
    expect(mismatchHeaderJson.error?.code).toBe(-32020);
  });
});
