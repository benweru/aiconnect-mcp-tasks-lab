import {
  buildComplianceAuditResult,
  buildCorsHeaders,
  buildRemediationResult,
  CLIENT_CAPABILITIES_META_KEY,
  extractIdempotencyKey,
  formatLegacyTask,
  formatModernTask,
  getToolDefinitions,
  isOriginAllowed,
  jsonResponse,
  jsonRpcError,
  jsonRpcResult,
  parseDurationMs,
  parseFaultMode,
  parseProtocol,
  parseTtlMs,
  PROTOCOL_2025,
  PROTOCOL_2026,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO,
  stableArgsHash,
  TASKS_EXTENSION,
  withReplayMetadata,
} from './mcpCore.ts';
import type {
  IdempotencyClaimInput,
  IdempotencyClaimOutcome,
  JsonRpcRequest,
  PersistedTask,
  RouterBindings,
} from './types.ts';

function extractTaskIdsForSubscription(
  params: Record<string, unknown> | undefined,
): { ok: true; taskId: string } | { ok: false; message: string } {
  const notifications = params?.notifications;
  if (
    typeof notifications !== 'object' ||
    notifications === null ||
    !Array.isArray((notifications as Record<string, unknown>).taskIds)
  ) {
    return { ok: false, message: 'subscriptions/listen requires params.notifications.taskIds' };
  }
  const taskIds = (notifications as { taskIds: unknown[] }).taskIds.filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
  if (taskIds.length === 0) {
    return { ok: false, message: 'subscriptions/listen requires at least one non-empty taskId' };
  }
  if (taskIds.length > 1) {
    return {
      ok: false,
      message: 'This task-partitioned DO server supports subscribing to one taskId per stream.',
    };
  }
  return { ok: true, taskId: taskIds[0]! };
}

function clientOptedIntoModernTasks(params: Record<string, unknown> | undefined): boolean {
  const meta =
    params && typeof params._meta === 'object' && params._meta !== null
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const caps =
    meta && typeof meta[CLIENT_CAPABILITIES_META_KEY] === 'object' && meta[CLIENT_CAPABILITIES_META_KEY] !== null
      ? (meta[CLIENT_CAPABILITIES_META_KEY] as Record<string, unknown>)
      : undefined;
  const extensions =
    caps && typeof caps.extensions === 'object' && caps.extensions !== null
      ? (caps.extensions as Record<string, unknown>)
      : undefined;
  return extensions !== undefined && TASKS_EXTENSION in extensions;
}

/**
 * Shared Worker router used by both Cloudflare Worker (`worker/src/index.ts`)
 * and the local Node HTTP eval server (`evals/src/localServer.ts`).
 */
export async function routeMcpRequest(
  request: Request,
  bindings: RouterBindings,
): Promise<Response> {
  const url = new URL(request.url);
  const originCheck = isOriginAllowed(request, bindings.allowedOrigins);
  if (!originCheck.allowed) {
    return jsonResponse({ error: 'Origin not allowed' }, 403);
  }
  const corsHeaders = buildCorsHeaders(originCheck.allowOriginHeader);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Server-side inspection endpoints for evals and the live workbench UI.
  if (request.method === 'GET' && url.pathname.startsWith('/api/tasks/')) {
    const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
    if (!taskId) {
      return jsonResponse({ error: 'Missing taskId' }, 400, corsHeaders);
    }
    const res = await bindings
      .getTaskDo(taskId)
      .fetch(new Request('https://do.internal/inspect', { method: 'GET' }));
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  if (request.method === 'GET' && url.pathname.startsWith('/api/idempotency/')) {
    const key = decodeURIComponent(url.pathname.slice('/api/idempotency/'.length));
    if (!key) {
      return jsonResponse({ error: 'Missing idempotencyKey' }, 400, corsHeaders);
    }
    const res = await bindings
      .getIdempotencyDo(key)
      .fetch(new Request('https://do.internal/inspect', { method: 'GET' }));
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  if (url.pathname === '/api/health' && request.method === 'GET') {
    return jsonResponse({ ok: true, server: SERVER_INFO }, 200, corsHeaders);
  }

  if (url.pathname !== '/mcp') {
    return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
  }

  if (request.method === 'GET') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'POST, DELETE, OPTIONS', ...corsHeaders },
    });
  }

  if (request.method === 'DELETE') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'POST, DELETE, OPTIONS', ...corsHeaders },
    });
  }

  let rpc: JsonRpcRequest;
  try {
    rpc = (await request.json()) as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, 'Parse error: invalid JSON body', 400, corsHeaders);
  }

  if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return jsonRpcError(
      rpc?.id ?? null,
      -32600,
      'Invalid JSON-RPC 2.0 request',
      400,
      corsHeaders,
    );
  }

  const parsedProtocol = parseProtocol(request);
  if (!parsedProtocol.ok) {
    return jsonRpcError(
      rpc.id,
      parsedProtocol.code === 'mismatch' ? -32020 : -32600,
      parsedProtocol.message,
      400,
      corsHeaders,
    );
  }
  const hasExplicitProtocol =
    url.searchParams.has('protocol') ||
    request.headers.has('X-MCP-Protocol') ||
    request.headers.has('MCP-Protocol-Version');
  const protocol =
    !hasExplicitProtocol &&
    rpc.method === 'initialize' &&
    rpc.params?.protocolVersion === PROTOCOL_2025
      ? PROTOCOL_2025
      : parsedProtocol.protocol;
  const faultMode = parseFaultMode(request);
  const incomingSessionId = request.headers.get('Mcp-Session-Id');

  // Validate 2026-07-28 routing headers and _meta envelope protocolVersion against body.
  const metaEnvelope =
    rpc.params && typeof rpc.params._meta === 'object' && rpc.params._meta !== null
      ? (rpc.params._meta as Record<string, unknown>)
      : undefined;
  const bodyProtocolVersion = metaEnvelope?.[PROTOCOL_VERSION_META_KEY];
  const mcpMethodHeader = request.headers.get('Mcp-Method');
  const mcpNameHeader = request.headers.get('Mcp-Name');

  if (
    typeof bodyProtocolVersion === 'string' &&
    rpc.method !== 'server/discover' &&
    bodyProtocolVersion !== protocol
  ) {
    return jsonRpcError(
      rpc.id,
      -32020,
      `HeaderMismatch: _meta["${PROTOCOL_VERSION_META_KEY}"] ("${bodyProtocolVersion}") conflicts with negotiated protocol "${protocol}".`,
      400,
      corsHeaders,
    );
  }
  if (mcpMethodHeader !== null && mcpMethodHeader !== rpc.method) {
    return jsonRpcError(
      rpc.id,
      -32020,
      `HeaderMismatch: Mcp-Method header "${mcpMethodHeader}" does not match JSON-RPC method "${rpc.method}".`,
      400,
      corsHeaders,
    );
  }
  if (
    mcpNameHeader !== null &&
    rpc.method === 'tools/call' &&
    typeof rpc.params?.name === 'string' &&
    mcpNameHeader !== rpc.params.name
  ) {
    return jsonRpcError(
      rpc.id,
      -32020,
      `HeaderMismatch: Mcp-Name header "${mcpNameHeader}" does not match tool name "${rpc.params.name}".`,
      400,
      corsHeaders,
    );
  }

  // On 2026-07-28, enforce required modern wire headers and _meta protocolVersion envelope.
  if (protocol === PROTOCOL_2026 && rpc.method !== 'server/discover') {
    if (parsedProtocol.wireHeader !== PROTOCOL_2026) {
      return jsonRpcError(
        rpc.id,
        -32600,
        `Missing required MCP-Protocol-Version: ${PROTOCOL_2026} header for 2026-07-28 request.`,
        400,
        corsHeaders,
      );
    }
    if (mcpMethodHeader !== rpc.method) {
      return jsonRpcError(
        rpc.id,
        -32600,
        `Missing required Mcp-Method: ${rpc.method} header for 2026-07-28 request.`,
        400,
        corsHeaders,
      );
    }
    if (bodyProtocolVersion !== PROTOCOL_2026) {
      return jsonRpcError(
        rpc.id,
        -32600,
        `Missing required params._meta["${PROTOCOL_VERSION_META_KEY}"] = "${PROTOCOL_2026}" for 2026-07-28 request.`,
        400,
        corsHeaders,
      );
    }
    if (
      rpc.method === 'tools/call' &&
      typeof rpc.params?.name === 'string' &&
      mcpNameHeader !== rpc.params.name
    ) {
      return jsonRpcError(
        rpc.id,
        -32600,
        `Missing required Mcp-Name: ${rpc.params.name} header for 2026-07-28 tools/call.`,
        400,
        corsHeaders,
      );
    }
  }

  const baseHeaders: Record<string, string> = {
    ...corsHeaders,
    'X-MCP-Protocol': protocol,
    'X-Fault-Mode': faultMode,
    ...(incomingSessionId ? { 'Mcp-Session-Id': incomingSessionId } : {}),
  };

  if (
    rpc.method === 'notifications/initialized' ||
    rpc.method === 'notifications/cancelled' ||
    (rpc.id === undefined && rpc.method.startsWith('notifications/'))
  ) {
    return new Response(null, { status: 202, headers: baseHeaders });
  }

  if (rpc.method === 'server/discover') {
    if (protocol === PROTOCOL_2025) {
      return jsonRpcError(
        rpc.id,
        -32601,
        'Method not found: server/discover requires 2026-07-28 protocol',
        200,
        baseHeaders,
      );
    }

    return jsonRpcResult(
      rpc.id,
      {
        supportedVersions: [PROTOCOL_2026],
        capabilities: {
          tools: {},
          extensions: {
            [TASKS_EXTENSION]: {},
          },
        },
        serverInfo: SERVER_INFO,
      },
      baseHeaders,
    );
  }

  if (rpc.method === 'initialize') {
    const requestedVersion =
      typeof rpc.params?.protocolVersion === 'string'
        ? rpc.params.protocolVersion
        : null;
    const sessionId = incomingSessionId ?? `sess_${crypto.randomUUID()}`;
    const negotiated =
      protocol === PROTOCOL_2025
        ? PROTOCOL_2025
        : requestedVersion === PROTOCOL_2025
          ? PROTOCOL_2025
          : PROTOCOL_2026;
    return jsonRpcResult(
      rpc.id,
      {
        protocolVersion: negotiated,
        capabilities:
          negotiated === PROTOCOL_2025
            ? {
                tools: {},
                tasks: {
                  requests: {
                    tools: {
                      call: {},
                    },
                  },
                },
              }
            : {
                tools: {},
                extensions: {
                  [TASKS_EXTENSION]: {},
                },
              },
        serverInfo: SERVER_INFO,
      },
      {
        ...baseHeaders,
        'Mcp-Session-Id': sessionId,
      },
    );
  }

  if (rpc.method === 'ping') {
    return jsonRpcResult(
      rpc.id,
      protocol === PROTOCOL_2026 ? { resultType: 'complete' } : {},
      baseHeaders,
    );
  }

  if (rpc.method === 'tools/list') {
    return jsonRpcResult(
      rpc.id,
      {
        ...(protocol === PROTOCOL_2026
          ? { resultType: 'complete', ttlMs: 0, cacheScope: 'public' }
          : {}),
        tools: getToolDefinitions(),
      },
      baseHeaders,
    );
  }

  if (rpc.method === 'tools/call') {
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    const toolName = params.name;
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (toolName !== 'run_compliance_audit' && toolName !== 'apply_remediation') {
      return jsonRpcError(
        rpc.id,
        -32602,
        `Unknown tool: ${String(toolName)}`,
        200,
        baseHeaders,
      );
    }

    // Both tools declare execution.taskSupport = 'required'.
    if (protocol === PROTOCOL_2025) {
      if (typeof params.task !== 'object' || params.task === null) {
        return jsonRpcError(
          rpc.id,
          -32602,
          `Tool "${toolName}" requires task-augmented execution (missing params.task on 2025-11-25).`,
          200,
          baseHeaders,
        );
      }
    } else if (!clientOptedIntoModernTasks(params)) {
      return jsonRpcError(
        rpc.id,
        -32602,
        `Tool "${toolName}" requires client opt-in to extension "${TASKS_EXTENSION}".`,
        200,
        baseHeaders,
      );
    }

    const durationMs = parseDurationMs(request, toolName, faultMode);
    const ttlMs = parseTtlMs(request, durationMs);

    let idempotencyKey: string | null = null;
    if (toolName === 'apply_remediation') {
      const extracted = extractIdempotencyKey(request, params);
      if (!extracted.ok) {
        return jsonRpcError(rpc.id, -32602, extracted.message, 200, baseHeaders);
      }
      if (!extracted.key) {
        return jsonRpcError(
          rpc.id,
          -32602,
          'apply_remediation requires an idempotencyKey via X-Idempotency-Key, _meta.idempotencyKey, or arguments.idempotencyKey.',
          200,
          baseHeaders,
        );
      }
      idempotencyKey = extracted.key;
    }

    const taskId = `task_${crypto.randomUUID()}`;
    let executedCount = 1;
    let replayed = false;
    let cancelledAt: number | null = null;
    let result =
      toolName === 'run_compliance_audit'
        ? buildComplianceAuditResult(
            typeof args.target === 'string' && args.target.trim().length > 0
              ? args.target.trim()
              : 'prod-payments-eu',
            taskId,
          )
        : buildRemediationResult(
            typeof args.auditId === 'string' && args.auditId.trim().length > 0
              ? args.auditId.trim()
              : 'aud_default',
            typeof args.action === 'string' && args.action.trim().length > 0
              ? args.action.trim()
              : 'rotate-kms-key',
            taskId,
            idempotencyKey!,
            1,
            false,
          );

    const now = Date.now();
    let taskCreatedAt = now;
    let taskDurationMs = durationMs;

    if (toolName === 'apply_remediation' && idempotencyKey) {
      const claimInput: IdempotencyClaimInput = {
        idempotencyKey,
        argsHash: stableArgsHash(args),
        taskId,
        durationMs,
        result,
      };
      const claimRes = await bindings.getIdempotencyDo(idempotencyKey).fetch(
        new Request('https://do.internal/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(claimInput),
        }),
      );
      const claimOutcome = (await claimRes.json()) as IdempotencyClaimOutcome;
      if (claimOutcome.kind === 'conflict') {
        return jsonRpcError(rpc.id, -32602, claimOutcome.message, 200, {
          ...baseHeaders,
          'X-Idempotency-Key': idempotencyKey,
        });
      }
      if (claimOutcome.kind === 'cancelled') {
        replayed = true;
        executedCount = 0;
        cancelledAt = claimOutcome.record.cancelledAt;
        taskCreatedAt = claimOutcome.record.createdAt;
        taskDurationMs = claimOutcome.record.durationMs;
      } else if (claimOutcome.kind === 'replayed') {
        replayed = true;
        executedCount = claimOutcome.record.executedCount;
        // Align replay completion deadline with the authoritative original execution
        // so a replay can never report "applied" before the original commits.
        taskCreatedAt = claimOutcome.record.createdAt;
        taskDurationMs = claimOutcome.record.durationMs;
        result = withReplayMetadata(
          claimOutcome.record.result,
          taskId,
          executedCount,
          true,
        );
      }
    }

    const persistedTask: PersistedTask = {
      taskId,
      toolName,
      protocol,
      faultMode,
      args,
      createdAt: taskCreatedAt,
      lastUpdatedAt: now,
      durationMs: taskDurationMs,
      ttlMs,
      cancelledAt,
      idempotencyKey,
      executedCount,
      replayed,
      result,
      counters: {
        resultAttempts: 0,
        listenAttempts: 0,
        pollAttempts: 0,
        faultInjectedCount: 0,
        lastInjectedFault: null,
      },
    };

    await bindings.getTaskDo(taskId).fetch(
      new Request('https://do.internal/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(persistedTask),
      }),
    );

    const responseHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
      'X-Executed-Count': String(executedCount),
    };

    if (protocol === PROTOCOL_2025) {
      return jsonRpcResult(
        rpc.id,
        {
          task: formatLegacyTask(persistedTask, now),
        },
        responseHeaders,
      );
    }

    return jsonRpcResult(
      rpc.id,
      {
        resultType: 'task',
        ...formatModernTask(persistedTask, now),
      },
      responseHeaders,
    );
  }

  if (
    rpc.method === 'tasks/get' ||
    rpc.method === 'tasks/result' ||
    rpc.method === 'tasks/cancel' ||
    rpc.method === 'subscriptions/listen'
  ) {
    let taskId: string | null = null;
    if (rpc.method === 'subscriptions/listen') {
      const sub = extractTaskIdsForSubscription(rpc.params);
      if (!sub.ok) {
        return jsonRpcError(rpc.id, -32602, sub.message, 200, baseHeaders);
      }
      taskId = sub.taskId;
    } else {
      taskId =
        typeof rpc.params?.taskId === 'string' && rpc.params.taskId.length > 0
          ? rpc.params.taskId
          : null;
    }

    if (!taskId) {
      return jsonRpcError(
        rpc.id,
        -32602,
        `Missing taskId for ${rpc.method}`,
        200,
        baseHeaders,
      );
    }

    const doRes = await bindings.getTaskDo(taskId).fetch(
      new Request('https://do.internal/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: request.signal,
        body: JSON.stringify({
          rpcId: rpc.id ?? null,
          method: rpc.method,
          params: rpc.params,
          protocol,
          sessionId: incomingSessionId,
          corsHeaders,
        }),
      }),
    );

    // If the authoritative remediation task was cancelled before completion, record cancellation
    // in IdempotencyDO and propagate cancellation to any in-flight replay tasks.
    const cancelledIdemKey = doRes.headers.get('X-Cancelled-Idempotency-Key');
    if (rpc.method === 'tasks/cancel' && cancelledIdemKey) {
      const cancelIdemRes = await bindings.getIdempotencyDo(cancelledIdemKey).fetch(
        new Request('https://do.internal/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId }),
        }),
      );
      const cancelOutcome = (await cancelIdemRes.json().catch(() => ({}))) as {
        cancelled?: boolean;
        replayTaskIds?: string[];
      };
      if (cancelOutcome.cancelled && Array.isArray(cancelOutcome.replayTaskIds)) {
        await Promise.all(
          cancelOutcome.replayTaskIds.map((replayTaskId) =>
            bindings.getTaskDo(replayTaskId).fetch(
              new Request('https://do.internal/force-cancel', { method: 'POST' }),
            ),
          ),
        );
      }
    }

    return doRes;
  }

  return jsonRpcError(
    rpc.id,
    -32601,
    `Method not found: ${rpc.method}`,
    200,
    baseHeaders,
  );
}
