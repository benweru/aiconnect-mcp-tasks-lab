import { useEffect, useMemo, useRef, useState } from 'react';
import { AiConnect, isToolError } from '@tensorpass/aiconnect';
import { McpToolSource } from '@tensorpass/aiconnect/mcp';
import {
  AiChatInline,
  AiConnectProvider,
  ConnectButton,
  type AiModuleHandle,
} from '@tensorpass/aiconnect-react';
import type { FaultMode, ProtocolVersion } from '../../worker/src/types.ts';
import {
  createInitialMatrixRows,
  formatMatrixReproMarkdown,
  runBrowserFaultMatrix,
  type BrowserMatrixRow,
} from './lib/matrixRunner.ts';
import { createTracingFetch } from './lib/tracingFetch.ts';
import { useWireLog, wireLogStore } from './store/wireLogStore.ts';

const PENDING_RESUME_KEY = 'mcp-tasks-lab:pending-resume';

interface PendingResumeInfo {
  conversationId: string;
  callId: string;
  protocol: ProtocolVersion;
  startedAt: number;
}

function readPendingResume(): PendingResumeInfo | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_RESUME_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PendingResumeInfo;
  } catch {
    return null;
  }
}

function writePendingResume(info: PendingResumeInfo | null) {
  try {
    if (info === null) {
      window.sessionStorage.removeItem(PENDING_RESUME_KEY);
    } else {
      window.sessionStorage.setItem(PENDING_RESUME_KEY, JSON.stringify(info));
    }
  } catch {
    // Ignore storage errors
  }
}

const FAULT_OPTIONS: ReadonlyArray<{
  mode: FaultMode;
  description: string;
}> = [
  {
    mode: 'healthy',
    description: 'Normal completion (~5s audit) with progress frames.',
  },
  {
    mode: 'cut_sse_on_result',
    description:
      'Drops SSE mid-flight on first tasks/result or subscriptions/listen (#1586).',
  },
  {
    mode: 'transient_502_on_result',
    description: 'Returns HTTP 502 once on first result/listen call, then recovers.',
  },
  {
    mode: 'drop_first_poll',
    description: 'Returns HTTP 503 once on first tasks/get poll, then recovers.',
  },
  {
    mode: 'slow_for_cancel',
    description: 'Holds task in working for 30s so Stop triggers tasks/cancel.',
  },
];

const LAB_SYSTEM_PROMPT = [
  'You are operating inside the AI Connect MCP Tasks Lab.',
  'Use run_compliance_audit for read-only compliance checks and apply_remediation when asked to apply a remediation.',
  'Always report the auditId, receiptId, executedCount, replayed flag, and any interrupted/cancelled status clearly.',
].join(' ');

function makeIdempotencyKey(): string {
  return `idem_${crypto.randomUUID().slice(0, 12)}`;
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'completed':
      return 'badge badge-ok';
    case 'working':
      return 'badge badge-accent';
    case 'cancelled':
      return 'badge badge-warn';
    case 'failed':
    case 'interrupted':
      return 'badge badge-err';
    default:
      return 'badge';
  }
}

const aiConnectClient = new AiConnect();

export function App() {
  const [protocol, setProtocol] = useState<ProtocolVersion>('2026-07-28');
  const [faultMode, setFaultMode] = useState<FaultMode>('healthy');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(makeIdempotencyKey);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeOutput, setProbeOutput] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rightTab, setRightTab] = useState<'timeline' | 'matrix'>('timeline');
  const [matrixRows, setMatrixRows] = useState<BrowserMatrixRow[]>(createInitialMatrixRows);
  const [matrixBusy, setMatrixBusy] = useState(false);
  const [matrixCopied, setMatrixCopied] = useState(false);
  const [pendingResume, setPendingResume] = useState<PendingResumeInfo | null>(null);

  const faultModeRef = useRef<FaultMode>(faultMode);
  faultModeRef.current = faultMode;

  const idempotencyKeyRef = useRef<string>(idempotencyKey);
  idempotencyKeyRef.current = idempotencyKey;

  const chatRef = useRef<AiModuleHandle | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const matrixAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setPendingResume(readPendingResume());
  }, []);

  const wireLog = useWireLog();

  const endpointUrl = useMemo(() => {
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    return `${base}/mcp?protocol=${protocol}`;
  }, [protocol]);

  // Instantiate a fresh McpToolSource whenever the protocol changes so version negotiation runs clean.
  const chatToolSource = useMemo(() => {
    const tracingFetch = createTracingFetch({
      protocol,
      getFaultMode: () => faultModeRef.current,
      getIdempotencyKey: () => idempotencyKeyRef.current,
      store: wireLogStore,
    });
    return new McpToolSource(endpointUrl, 'aiconnect-mcp-tasks-lab', {
      fetch: tracingFetch,
      announce: false,
    });
  }, [endpointUrl, protocol]);

  const sendPrompt = (prompt: string, recommendedFault?: FaultMode) => {
    if (recommendedFault) {
      setFaultMode(recommendedFault);
      faultModeRef.current = recommendedFault;
    }
    chatRef.current?.ask(prompt);
  };

  const runDirectProbe = async (
    toolName: 'run_compliance_audit' | 'apply_remediation',
    args: Record<string, unknown>,
    overrideFault?: FaultMode,
  ) => {
    // Snapshot protocol, faultMode, and idempotencyKey for this logical operation so
    // rotating a key or toggling settings mid-flight cannot mutate an active probe.
    const snapshotProtocol = protocol;
    const snapshotFault = overrideFault ?? faultModeRef.current;
    const snapshotKey = idempotencyKeyRef.current;
    if (overrideFault) {
      setFaultMode(overrideFault);
      faultModeRef.current = overrideFault;
    }

    let createdTaskId: string | null = null;
    const cancelState: { current: 'none' | 'dispatched' | 'confirmed' } = {
      current: 'none',
    };
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    const probeEndpoint = `${base}/mcp?protocol=${snapshotProtocol}`;
    const probeSource = new McpToolSource(probeEndpoint, 'aiconnect-mcp-tasks-probe', {
      fetch: createTracingFetch({
        protocol: snapshotProtocol,
        getFaultMode: () => snapshotFault,
        getIdempotencyKey: () => snapshotKey,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onCancelState: (next) => {
          cancelState.current = next;
          if (next === 'confirmed') {
            wireLogStore.setFinalStatus('cancelled');
            setProbeOutput(
              `Server confirmed cancellation (tasks/cancel -> status=cancelled) for ${createdTaskId ?? 'task'}.`,
            );
          }
        },
        store: wireLogStore,
      }),
      announce: false,
    });

    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeBusy(true);
    setProbeOutput(`Running ${toolName} (${snapshotProtocol} / ${snapshotFault})...`);

    try {
      // Legacy 2025-11-25 caches execution.taskSupport inside listTools().
      await probeSource.listTools({ signal: controller.signal });
      const result = await probeSource.callTool(toolName, args, {
        signal: controller.signal,
      });
      if (typeof result === 'string') {
        if (isToolError(result)) {
          wireLogStore.setFinalStatus('interrupted');
        }
        setProbeOutput(result);
      } else {
        setProbeOutput(JSON.stringify(result, null, 2));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        if (cancelState.current === 'confirmed') {
          wireLogStore.setFinalStatus('cancelled');
          setProbeOutput(
            `Server confirmed cancellation (tasks/cancel -> status=cancelled) for ${createdTaskId}.`,
          );
        } else if (cancelState.current === 'dispatched') {
          setProbeOutput(
            `Aborted locally — tasks/cancel dispatched for ${createdTaskId} (awaiting server confirmation)...`,
          );
        } else if (createdTaskId) {
          setProbeOutput(
            `Aborted locally while waiting on ${createdTaskId} (tasks/cancel not yet observed): ${message}`,
          );
        } else {
          setProbeOutput(`Aborted locally before task creation: ${message}`);
        }
      } else {
        wireLogStore.setFinalStatus('failed');
        setProbeOutput(`Error: ${message}`);
      }
    } finally {
      probeAbortRef.current = null;
      setProbeBusy(false);
    }
  };

  const cancelActiveProbe = () => {
    probeAbortRef.current?.abort();
  };

  const startResumableAudit = async () => {
    const snapshotProtocol = protocol;
    const conversationId = `conv_${crypto.randomUUID().slice(0, 8)}`;
    const callId = `call_${crypto.randomUUID().slice(0, 8)}`;
    const info: PendingResumeInfo = {
      conversationId,
      callId,
      protocol: snapshotProtocol,
      startedAt: Date.now(),
    };
    writePendingResume(info);
    setPendingResume(info);

    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    const probeSource = new McpToolSource(
      `${base}/mcp?protocol=${snapshotProtocol}`,
      'aiconnect-mcp-tasks-resume',
      {
        fetch: createTracingFetch({
          protocol: snapshotProtocol,
          getFaultMode: () => 'healthy',
          getIdempotencyKey: () => idempotencyKeyRef.current,
          durationMs: 12_000,
          ttlMs: 60_000,
          store: wireLogStore,
        }),
        announce: false,
      },
    );

    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeBusy(true);
    setProbeOutput(
      `Started 12s resumable audit (${snapshotProtocol}, callId=${callId}). Click "Reload Page" or "Simulate Leave + Resume" while working!`,
    );

    try {
      await probeSource.listTools({ signal: controller.signal });
      const result = await probeSource.callTool(
        'run_compliance_audit',
        { target: 'prod-reload-eu' },
        { signal: controller.signal, conversationId, callId },
      );
      writePendingResume(null);
      setPendingResume(null);
      setProbeOutput(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason === 'tab-unloaded') {
        setProbeOutput(
          `Simulated tab leave (non-AbortError) — task left running on McpTaskDO and TaskRecord kept in sessionStorage.`,
        );
      } else {
        setProbeOutput(
          `Stopped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      probeAbortRef.current = null;
      setProbeBusy(false);
    }
  };

  const resumePendingTask = async (overrideInfo?: PendingResumeInfo) => {
    const info = overrideInfo ?? pendingResume ?? readPendingResume();
    if (!info) return;
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    const freshSource = new McpToolSource(
      `${base}/mcp?protocol=${info.protocol}`,
      'aiconnect-mcp-tasks-resume',
      {
        fetch: createTracingFetch({
          protocol: info.protocol,
          getFaultMode: () => 'healthy',
          getIdempotencyKey: () => idempotencyKeyRef.current,
          store: wireLogStore,
        }),
        announce: false,
      },
    );

    setProbeBusy(true);
    setProbeOutput(
      `Resuming callId=${info.callId} on a fresh McpToolSource (${info.protocol}) via source.resume() — 0 tools/call...`,
    );
    try {
      const resumed = freshSource.resume('run_compliance_audit', info.callId, {
        conversationId: info.conversationId,
      });
      if (resumed === null) {
        setProbeOutput(
          `TaskRecord had no pending entry for callId=${info.callId} (may have already completed).`,
        );
        writePendingResume(null);
        setPendingResume(null);
        return;
      }
      const result = await resumed;
      writePendingResume(null);
      setPendingResume(null);
      setProbeOutput(
        `Resumed cleanly with 0 tools/call:\n${typeof result === 'string' ? result : JSON.stringify(result, null, 2)}`,
      );
    } catch (error) {
      setProbeOutput(
        `Resume error: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setProbeBusy(false);
    }
  };

  const simulateLeaveAndResume = async () => {
    const info = pendingResume ?? readPendingResume();
    if (!info) return;
    // Non-AbortError reason leaves task running on server and keeps TaskRecord in sessionStorage.
    probeAbortRef.current?.abort('tab-unloaded');
    await new Promise((r) => setTimeout(r, 120));
    await resumePendingTask(info);
  };

  const runFullMatrix = async () => {
    setRightTab('matrix');
    const controller = new AbortController();
    matrixAbortRef.current = controller;
    setMatrixBusy(true);
    try {
      const base =
        typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
      await runBrowserFaultMatrix(base, setMatrixRows, controller.signal);
    } finally {
      matrixAbortRef.current = null;
      setMatrixBusy(false);
    }
  };

  const copyMatrixMarkdown = async () => {
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    try {
      await navigator.clipboard.writeText(formatMatrixReproMarkdown(matrixRows, base));
      setMatrixCopied(true);
      setTimeout(() => setMatrixCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  };

  const copyWireLog = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(wireLog.events, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <AiConnectProvider client={aiConnectClient}>
      <div className="lab-shell">
        <header className="lab-header">
          <div className="lab-title-group">
            <h1 className="lab-title">AI Connect MCP Tasks Lab</h1>
            <p className="lab-subtitle">
              Fault-injecting MCP Tasks workbench &amp; recovery inspector for{' '}
              <code>@tensorpass/aiconnect@0.1.27</code>
            </p>
          </div>
          <div className="lab-header-meta">
            <span className="mono-tag">POST /mcp?protocol={protocol}</span>
            <span className="mono-tag">X-Fault-Mode: {faultMode}</span>
            <ConnectButton />
          </div>
        </header>

        <main className="lab-grid">
          {/* Left pane: Controls + One-click Prompts + Embedded AI Connect Chat */}
          <section className="pane" aria-label="Workbench controls and chat">
            <div className="card">
              <div className="card-header">
                <h2 className="card-title">Protocol &amp; Fault Injection</h2>
              </div>

              <fieldset className="fieldset">
                <legend className="fieldset-legend">MCP Protocol Revision</legend>
                <div className="segmented" role="group" aria-label="MCP protocol version">
                  <button
                    type="button"
                    className="seg-btn"
                    aria-pressed={protocol === '2025-11-25'}
                    onClick={() => setProtocol('2025-11-25')}
                  >
                    <span className="seg-btn-code">2025-11-25</span>
                    <span className="seg-btn-desc">
                      Legacy handshake + tasks/result
                    </span>
                  </button>
                  <button
                    type="button"
                    className="seg-btn"
                    aria-pressed={protocol === '2026-07-28'}
                    onClick={() => setProtocol('2026-07-28')}
                  >
                    <span className="seg-btn-code">2026-07-28</span>
                    <span className="seg-btn-desc">
                      server/discover + subscriptions/listen
                    </span>
                  </button>
                </div>
              </fieldset>

              <fieldset className="fieldset">
                <legend className="fieldset-legend">
                  Fault Mode (<code>X-Fault-Mode</code>)
                </legend>
                <div className="fault-list">
                  {FAULT_OPTIONS.map((option) => (
                    <label
                      key={option.mode}
                      className="fault-option"
                      data-selected={faultMode === option.mode}
                    >
                      <input
                        type="radio"
                        name="fault-mode"
                        value={option.mode}
                        checked={faultMode === option.mode}
                        onChange={() => setFaultMode(option.mode)}
                      />
                      <span className="fault-code">{option.mode}</span>
                      <span className="fault-desc">{option.description}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>

            <div className="card">
              <div className="card-header">
                <h2 className="card-title">One-Click Scenarios</h2>
              </div>

              <div className="fieldset">
                <div className="fieldset-legend">Send to AI Connect Chat</div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      sendPrompt(
                        'Run a compliance audit against prod-payments-eu and summarize the findings.',
                      )
                    }
                  >
                    1. Run Compliance Audit
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      sendPrompt(
                        'Apply remediation action rotate-kms-key for audit aud_9f2a10bc.',
                      )
                    }
                  >
                    2. Gated Remediation
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      sendPrompt(
                        'Run a compliance audit against prod-ledger-us (slow job — press Stop to test tasks/cancel).',
                        'slow_for_cancel',
                      )
                    }
                  >
                    3. Slow Job to Cancel
                  </button>
                </div>
              </div>

              <div className="fieldset">
                <div className="fieldset-legend">
                  Direct <code>McpToolSource</code> Probe (no wallet login required)
                </div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={probeBusy}
                    onClick={() =>
                      void runDirectProbe('run_compliance_audit', {
                        target: 'prod-payments-eu',
                      })
                    }
                  >
                    Probe Audit
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={probeBusy}
                    onClick={() =>
                      void runDirectProbe('apply_remediation', {
                        auditId: 'aud_9f2a10bc',
                        action: 'rotate-kms-key',
                      })
                    }
                  >
                    Probe Remediation (Replay Same Key)
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={probeBusy}
                    onClick={() =>
                      void runDirectProbe(
                        'run_compliance_audit',
                        { target: 'prod-ledger-us' },
                        'slow_for_cancel',
                      )
                    }
                  >
                    Start 30s Slow Job
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={!probeBusy}
                    onClick={cancelActiveProbe}
                  >
                    Stop / Cancel Task
                  </button>
                </div>

                <div className="idem-bar">
                  <div>
                    Active <code>X-Idempotency-Key</code>:{' '}
                    <span className="idem-key">{idempotencyKey}</span>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setIdempotencyKey(makeIdempotencyKey())}
                  >
                    Rotate Key
                  </button>
                </div>

                <div className="fieldset" style={{ marginTop: 10 }}>
                  <div className="fieldset-legend">
                    Page-Reload Survival (<code>McpToolSource.resume()</code>)
                  </div>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn"
                      disabled={probeBusy}
                      onClick={() => void startResumableAudit()}
                    >
                      Start 12s Resumable Audit
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={!pendingResume}
                      onClick={() => window.location.reload()}
                    >
                      Reload Page
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={!pendingResume}
                      onClick={() => void simulateLeaveAndResume()}
                    >
                      Simulate Leave + Resume
                    </button>
                  </div>
                  {pendingResume && (
                    <div className="resume-banner">
                      <span>
                        Pending <code>TaskRecord</code> in <code>sessionStorage</code>:{' '}
                        <code>{pendingResume.callId}</code> ({pendingResume.protocol})
                      </span>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={probeBusy}
                        onClick={() => void resumePendingTask()}
                      >
                        Resume Pending Task
                      </button>
                    </div>
                  )}
                </div>

                {probeOutput !== null && (
                  <pre className="probe-result" aria-live="polite">
                    {probeOutput}
                  </pre>
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h2 className="card-title">Embedded AI Connect Chat</h2>
                <span className="badge">approval: ask on remediation</span>
              </div>
              <div className="chat-wrapper">
                <AiChatInline
                  ref={chatRef}
                  system={LAB_SYSTEM_PROMPT}
                  tools={chatToolSource}
                  title="MCP Tasks Workbench"
                  intro="Connect your AI Wallet or OpenRouter account, or use the Direct Probe buttons above to drive McpToolSource immediately."
                  placeholder="Ask to run a compliance audit or apply a remediation..."
                  approval={{
                    mode: 'ask',
                    rules: [
                      { tool: 'run_compliance_audit', effect: 'allow' },
                      { tool: 'apply_remediation', effect: 'ask' },
                    ],
                  }}
                  toolLabels={{
                    run_compliance_audit: 'Compliance Audit (Async Task)',
                    apply_remediation: 'Apply Remediation (Mutating / Idempotent)',
                  }}
                />
              </div>
              <p className="helper-note">
                Switching protocol creates a fresh <code>McpToolSource</code> so era
                negotiation (<code>server/discover</code> vs <code>initialize</code>) runs
                cleanly.
              </p>
            </div>
          </section>

          {/* Right pane: Live JSON-RPC Timeline + In-Browser 5x2 Matrix Runner */}
          <section className="pane" aria-label="Live JSON-RPC wire timeline and matrix">
            <div className="card">
              <div className="card-header">
                <div className="tab-bar" role="tablist" aria-label="Inspector view">
                  <button
                    type="button"
                    role="tab"
                    className="tab-btn"
                    aria-selected={rightTab === 'timeline'}
                    onClick={() => setRightTab('timeline')}
                  >
                    Wire Timeline ({wireLog.events.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="tab-btn"
                    aria-selected={rightTab === 'matrix'}
                    onClick={() => setRightTab('matrix')}
                  >
                    5×2 Matrix Runner
                  </button>
                </div>
                {rightTab === 'timeline' ? (
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn"
                      disabled={wireLog.events.length === 0}
                      onClick={() => void copyWireLog()}
                    >
                      {copied ? 'Copied JSON' : 'Copy JSON'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={wireLog.events.length === 0}
                      onClick={() => {
                        wireLogStore.clear();
                        setProbeOutput(null);
                      }}
                    >
                      Clear
                    </button>
                  </div>
                ) : (
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={matrixBusy}
                      onClick={() => void runFullMatrix()}
                    >
                      {matrixBusy ? 'Running 5×2...' : 'Run Full 5×2 Matrix'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={matrixRows.every((r) => r.status === 'pending')}
                      onClick={() => void copyMatrixMarkdown()}
                    >
                      {matrixCopied ? 'Copied Markdown' : 'Copy Markdown Repro'}
                    </button>
                  </div>
                )}
              </div>

              {rightTab === 'matrix' ? (
                <div className="matrix-table-wrap">
                  <table className="matrix-table">
                    <thead>
                      <tr>
                        <th>Protocol</th>
                        <th>Fault Mode</th>
                        <th>Status</th>
                        <th>Faults</th>
                        <th>Elapsed</th>
                        <th>Observed Behavior</th>
                      </tr>
                    </thead>
                    <tbody>
                      {matrixRows.map((row) => (
                        <tr key={`${row.protocol}-${row.faultMode}`}>
                          <td>{row.protocol}</td>
                          <td>{row.faultMode}</td>
                          <td>
                            <span
                              className={
                                row.status === 'PASS'
                                  ? 'badge badge-ok'
                                  : row.status === 'FAIL'
                                    ? 'badge badge-err'
                                    : row.status === 'running'
                                      ? 'badge badge-accent'
                                      : 'badge'
                              }
                            >
                              {row.status}
                            </span>
                          </td>
                          <td>{row.faultInjectedCount}</td>
                          <td>{row.elapsedMs !== null ? `${row.elapsedMs}ms` : '—'}</td>
                          <td>{row.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <>
                  <div className="metrics-grid" aria-live="polite">
                <div className="metric-box">
                  <div className="metric-label">Task State</div>
                  <div className="metric-value">
                    <span className={statusBadgeClass(wireLog.finalTaskStatus)}>
                      {wireLog.finalTaskStatus}
                    </span>
                  </div>
                </div>
                <div className="metric-box">
                  <div className="metric-label">Retries</div>
                  <div className="metric-value">{wireLog.retryCount}</div>
                </div>
                <div className="metric-box">
                  <div className="metric-label">Injected Faults</div>
                  <div className="metric-value">{wireLog.faultCount}</div>
                </div>
                <div className="metric-box">
                  <div className="metric-label">Idempotency</div>
                  <div className="metric-value">
                    {wireLog.executedCount !== null ? (
                      <span className="badge badge-ok">
                        executed: {wireLog.executedCount}
                        {wireLog.replayed ? ' (replayed)' : ''}
                      </span>
                    ) : (
                      <span className="badge">—</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="timeline" role="log" aria-label="JSON-RPC wire events">
                {wireLog.events.length === 0 ? (
                  <div className="timeline-empty">
                    No wire events yet. Pick a protocol and fault mode on the left, then
                    click <strong>Probe Audit</strong>,{' '}
                    <strong>Probe Remediation</strong>, or send a chat prompt.
                  </div>
                ) : (
                  wireLog.events.map((ev) => (
                    <article
                      key={ev.id}
                      className="wire-item"
                      data-fault={Boolean(ev.injectedFault)}
                    >
                      <div className="wire-top">
                        <div>
                          <span className="sse-time">#{ev.id}</span>
                          <span className="sse-time">{ev.timestamp}</span>
                          <span className="wire-method">{ev.method}</span>
                          {ev.toolName ? ` (${ev.toolName})` : ''}
                        </div>
                        <div className="btn-row">
                          {ev.isRetry && <span className="badge badge-warn">RETRY</span>}
                          {ev.injectedFault && (
                            <span className="badge badge-err">
                              FAULT: {ev.injectedFault}
                            </span>
                          )}
                          {ev.httpStatus !== null && (
                            <span
                              className={
                                ev.httpStatus >= 500
                                  ? 'badge badge-err'
                                  : ev.httpStatus >= 400
                                    ? 'badge badge-warn'
                                    : 'badge badge-ok'
                              }
                            >
                              HTTP {ev.httpStatus}
                            </span>
                          )}
                          {ev.latencyMs !== null && (
                            <span className="badge">{ev.latencyMs}ms</span>
                          )}
                        </div>
                      </div>

                      <div className="wire-meta">
                        <span>proto={ev.protocol}</span>
                        {ev.taskId && <span>taskId={ev.taskId}</span>}
                        {ev.taskStatus && (
                          <span className={statusBadgeClass(ev.taskStatus)}>
                            {ev.taskStatus}
                          </span>
                        )}
                        {ev.idempotencyKey && <span>key={ev.idempotencyKey}</span>}
                        {ev.executedCount !== null && (
                          <span className="badge badge-ok">
                            executed: {ev.executedCount}
                            {ev.replayed ? ' · replay' : ''}
                          </span>
                        )}
                        {ev.isStream && (
                          <span className="badge">
                            {ev.streamClosed ? 'SSE closed' : 'SSE open'}
                          </span>
                        )}
                      </div>

                      {ev.errorText && (
                        <div className="wire-meta" style={{ color: 'var(--err-ink)' }}>
                          error: {ev.errorText}
                        </div>
                      )}

                      {ev.sseFrames.length > 0 && (
                        <ul className="sse-list">
                          {ev.sseFrames.map((frame, index) => (
                            <li key={`${ev.id}-${index}`}>
                              <span className="sse-time">{frame.timestamp}</span>
                              {frame.label}
                            </li>
                          ))}
                        </ul>
                      )}
                    </article>
                  ))
                )}
              </div>
                </>
              )}
            </div>
          </section>
        </main>
      </div>
    </AiConnectProvider>
  );
}
