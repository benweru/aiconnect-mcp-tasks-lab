# AI Connect MCP Tasks Lab

[![CI](https://github.com/benweru/aiconnect-mcp-tasks-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/benweru/aiconnect-mcp-tasks-lab/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://aiconnect-mcp-tasks-lab.benweru.workers.dev/)

A live, fault-injecting **MCP Tasks workbench** and **automated resilience matrix** for [`@tensorpass/aiconnect`](https://www.npmjs.com/package/@tensorpass/aiconnect) (`0.1.27`) and [`@tensorpass/aiconnect-react`](https://www.npmjs.com/package/@tensorpass/aiconnect-react) (`0.1.27`, React 19).

**Live Workbench:** [https://aiconnect-mcp-tasks-lab.benweru.workers.dev/](https://aiconnect-mcp-tasks-lab.benweru.workers.dev/)

![AI Connect MCP Tasks Lab Workbench — 2026-07-28 cut_sse_on_result recovery](docs/workbench.png)

## What to Try in the Live Demo

1. **Run all 10 scenarios in-browser:** Open the **5×2 Matrix Runner** tab to execute every fault mode across both `2025-11-25` and `2026-07-28` using real `McpToolSource` instances, then copy a GitHub-ready Markdown report.
2. **Compare `#1586` side by side:** Select `cut_sse_on_result` and click **Probe Audit** on `2025-11-25` (hangs until TTL, then surfaces `INTERRUPTED` in `0.1.27`), then switch to `2026-07-28` to watch `subscriptions/listen` reconnect and complete cleanly.
3. **Test page-reload survival:** Click **Start 12s Resumable Audit**, then **Reload Page** (or **Simulate Leave + Resume**) to see a fresh `McpToolSource` resume the in-flight task via `source.resume(...)` with `0` extra `tools/call` requests.

## Problem Statement

Long-running asynchronous MCP Tasks (`run_compliance_audit`, `apply_remediation`) behave differently across the **2025-11-25** legacy protocol (`tasks/result`) and the **2026-07-28** modern tasks extension (`server/discover` + `subscriptions/listen` + `tasks/get`).

Specifically, in `@tensorpass/aiconnect@0.1.27` (prior to [tensorpass/aiconnect#1586](https://github.com/tensorpass/aiconnect/issues/1586) / [PR #1645](https://github.com/tensorpass/aiconnect/pull/1645)):

- On **`2025-11-25`**, if the server drops or truncates the SSE stream mid-flight during `tasks/result` (`cut_sse_on_result`), `legacyResult` hangs until `task.ttl` expires and then surfaces `INTERRUPTED` without reconnecting or recovering the completed task. An HTTP `502` on `tasks/result` (`transient_502_on_result`) immediately returns `INTERRUPTED` with no retry.
- On **`2026-07-28`**, `TaskSubscription` automatically reconnects with exponential backoff on mid-flight SSE drops, HTTP `502` subscription errors, and HTTP `503` poll failures (`drop_first_poll`), completing cleanly without re-invoking `tools/call`.

This repository provides a Cloudflare Worker + Durable Object fault-injecting MCP server, an interactive two-pane React 19 workbench that traces every JSON-RPC frame in real time, and an automated Vitest harness that runs the **real `McpToolSource`** (zero mocked SDK internals) across all **5 fault modes × 2 protocol revisions** plus **cross-session idempotency replay**.

## Architecture

```mermaid
flowchart LR
  subgraph web [web/ React 19 Workbench]
    Controls["Protocol + X-Fault-Mode + Scenarios"]
    Chat["AiConnectProvider + AiChatInline + Direct Probe"]
    Fetch["tracingFetch (McpFetch + SSE tee)"]
    Timeline["Live Wire Log & Recovery Timeline"]
    Controls --> Fetch
    Chat -->|"McpToolSource(url, name, { fetch, announce: false })"| Fetch
    Fetch --> Timeline
  end

  subgraph worker [worker/ Cloudflare Worker + Durable Objects]
    Router["routeMcpRequest (/mcp, /api/*, CORS)"]
    TaskDO["McpTaskDO (keyed by taskId)"]
    IdemDO["McpIdempotencyDO (keyed by idempotencyKey)"]
    Router -->|"tasks/get, tasks/result, tasks/cancel, subscriptions/listen"| TaskDO
    Router -->|"apply_remediation claim/replay"| IdemDO
  end

  subgraph evals [evals/ Vitest Resilience Matrix]
    Adapter["Node HTTP/SSE Adapter (shared routeMcpRequest)"]
    Suite["5 Fault Modes x 2 Protocols + Idempotency Replay"]
    Suite -->|"Real McpToolSource"| Adapter
    Adapter --> Router
  end

  Fetch -->|"POST JSON-RPC + SSE"| Router
```

### Design Highlights

- **Stateless `taskId` & `idempotencyKey` DO Routing:** `2026-07-28` `TaskChannel` uses stateless framing without `Mcp-Session-Id`. Routing task RPCs (`tasks/get`, `tasks/result`, `tasks/cancel`, `subscriptions/listen`) directly by `taskId` guarantees every follow-up reaches the exact `McpTaskDO` holding that task. Routing `apply_remediation` idempotency claims by `idempotencyKey` guarantees cross-session at-most-once execution (`executedCount === 1`) and rejects parameter mismatches (`-32602`).
- **Eviction-Safe Task Lifecycle:** Task status (`working` → `completed` / `cancelled`) is derived from persisted timestamps (`createdAt`, `durationMs`, `cancelledAt`) in Durable Object storage rather than fragile in-memory timers.
- **Unbuffered SSE Tracing:** `web/src/lib/tracingFetch.ts` taps SSE streams through a zero-buffering `TransformStream` pass-through so `McpToolSource` receives `subscriptions/listen` acknowledgements and progress frames immediately while the UI streams each frame into the right-hand timeline.
- **In-Browser 5×2 Matrix Runner & Markdown Repro Export:** Switch to the **5×2 Matrix Runner** tab in the workbench to execute all 10 scenarios (5 fault modes × 2 protocols) directly in the browser using real `McpToolSource` instances and copy a GitHub-issue-ready Markdown report.
- **Page-Reload Survival (`McpToolSource.resume()`):** Start a 12s resumable audit in the Direct Probe card, then click **Reload Page** or **Simulate Leave + Resume** (which aborts with a non-`AbortError` reason so `TaskRecord` stays in `sessionStorage` without sending `tasks/cancel`). A fresh `McpToolSource` instance resumes the in-flight task via `source.resume(...)` with **0 `tools/call`** requests.

## SDK Version Before/After Comparison CLI

Snapshot the 10-cell resilience matrix against the currently installed `@tensorpass/aiconnect` version and diff two snapshots (e.g., `0.1.27` vs. a candidate release containing [PR #1645](https://github.com/tensorpass/aiconnect/pull/1645)):

```bash
npm run eval:matrix -- --out baseline-0.1.27.json
# upgrade @tensorpass/aiconnect, then:
npm run eval:matrix -- --out candidate.json
npm run eval:compare -- baseline-0.1.27.json candidate.json
```

## Verified Resilience Matrix (`@tensorpass/aiconnect@0.1.27`)

Actual output from running `npm test` against real `McpToolSource` (`evals/src/faultMatrix.test.ts`):

| Protocol | Fault Mode | Faults Injected | `tools/call` | Executed | Observed Outcome (`@tensorpass/aiconnect@0.1.27`) | Elapsed |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| `2025-11-25` | `healthy` | 0 | 1 | 1 | PASS — completed cleanly | 378ms |
| `2025-11-25` | `cut_sse_on_result` | 1 | 1 | 1 | FAIL (0.1.27 #1586) — hung until TTL, then INTERRUPTED | 1814ms |
| `2025-11-25` | `transient_502_on_result` | 1 | 1 | 1 | FAIL (0.1.27) — immediate INTERRUPTED on 502 (no retry) | 12ms |
| `2025-11-25` | `drop_first_poll` | 0 | 1 | 1 | N/A — not exercised (2025-11-25 skips tasks/get) | 307ms |
| `2025-11-25` | `slow_for_cancel` | 0 | 1 | 1 | PASS — tasks/cancel sent, server status=cancelled | 17ms |
| `2026-07-28` | `healthy` | 0 | 1 | 1 | PASS — completed via subscriptions/listen | 434ms |
| `2026-07-28` | `cut_sse_on_result` | 1 | 1 | 1 | PASS — reconnected (2 listen attempts) | 919ms |
| `2026-07-28` | `transient_502_on_result` | 1 | 1 | 1 | PASS — recovered after 502 (2 listen attempts) | 508ms |
| `2026-07-28` | `drop_first_poll` | 1 | 1 | 1 | PASS — recovered after 503 poll (2 polls) | 708ms |
| `2026-07-28` | `slow_for_cancel` | 0 | 1 | 1 | PASS — tasks/cancel sent, server status=cancelled | 9ms |

> **Note on `2025-11-25` `cut_sse_on_result` & `transient_502_on_result`:** In `0.1.27`, `legacyTasks.js` does not reconnect on a dropped SSE stream or HTTP 502 on `tasks/result`, reproducing `tensorpass/aiconnect#1586`. Once PR `#1645` lands, both cells flip to recovery without changing the server or test harness.
> **Idempotency & Concurrency:** Verified across **two concurrent independent `McpToolSource` instances** (`2026-07-28` and `2025-11-25`) sharing an `idempotencyKey`: strictly one first execution (`executedCount: 1, replayed: false`) and one replay (`executedCount: 1, replayed: true`) with the identical `receiptId`; mismatched arguments return `-32602`; cancelled remediations do not replay as `applied`.

## Local Development

```bash
npm install

# Run full verification suite
npm run typecheck
npm run build
npm test

# Start Worker (port 8787) + Vite workbench (port 5173) together
npm run dev
```

Open `http://localhost:5173`. You can either connect an AI Wallet / OpenRouter model inside **Embedded AI Connect Chat** or use the **Direct `McpToolSource` Probe** buttons to drive every protocol and fault mode immediately.

## Cloudflare Workers Deployment

`wrangler.toml` configures the Worker entry (`worker/src/index.ts`), Durable Objects (`McpTaskDO` and `McpIdempotencyDO` with SQLite migrations), and static asset serving (`web/dist`) with Worker-first routing for `/mcp` and `/api/*`:

```bash
npm run build
npx wrangler deploy
```

## Workspace Layout

- `worker/` — Streamable HTTP MCP core (`mcpCore.ts`), stateless `taskId`/`idempotencyKey` router (`router.ts`), and Cloudflare Worker + Durable Object entry (`index.ts`).
- `web/` — Vite + React 19 two-pane workbench (`App.tsx`), in-browser 5×2 matrix runner (`lib/matrixRunner.ts`), SSE-teeing `McpFetch` tracer (`lib/tracingFetch.ts`), and reactive wire-log store (`store/wireLogStore.ts`).
- `evals/` — Node HTTP/SSE adapter sharing `routeMcpRequest` (`localServer.ts`), Vitest fault-matrix + idempotency suite (`faultMatrix.test.ts`), real `wrangler dev` Durable Objects runtime tests (`workerRuntime.test.ts`), and SDK before/after comparison CLI (`runMatrixCli.ts`).
- `.github/workflows/ci.yml` — Automated typecheck, build (Vite + Wrangler dry-run), and fault-matrix CI workflow.
