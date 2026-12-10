import { randomUUID } from "node:crypto";
import type { WSEvents, WSContext, WSMessageReceive } from "hono/ws";
import {
  MAX_AGENT_SELECTED_REFERENCES,
  type AgentConversationContextSnapshot,
  type AgentConversationOutputReference,
  type AgentClientMessage,
  type AgentClientMessageType,
  type AgentContextResolvedReference,
  type AgentErrorEvent,
  type AgentSelectedCanvasReference,
  type AgentServerEvent,
  type AgentToolCallEvent,
  type GeneratedAsset,
  type GenerationPlan
} from "../contracts.js";
import { getAgentConversationContext, saveAgentConversationContext } from "./conversation-store.js";
import { getUsableAgentLlmConfig } from "./config.js";
import {
  executeGenerationPlan,
  isExecutableGenerationPlan,
  type StoredAgentGenerationPlan
} from "./executor.js";
import {
  DEEPAGENT_DEEPSEEK_THINKING_MODE,
  DEEPAGENT_PLANNING_CHECKPOINTER,
  DEEPAGENT_PLANNING_HITL_TOOLS,
  DEEPAGENT_PLANNING_MEMORY_SOURCES,
  DEEPAGENT_PLANNING_SKILL_SOURCES,
  DEEPAGENT_PLANNING_SUBAGENTS,
  createGenerationPlan,
  type AgentPlannerConversationContext
} from "./planner.js";
import { resolveAvailablePlanningSkillLoadout } from "./skill-store.js";
import {
  getStoredAssetFile,
  readStoredAssetVisionDataUrl,
  saveReferenceImageInput
} from "../generation/image-generation.js";

const OPEN_READY_STATE = 1;
const AGENT_SOCKET_SERVER_HEARTBEAT_INTERVAL_MS = 10_000;
const AGENT_ACTIVE_DISCONNECT_GRACE_MS = 10 * 60 * 1000;
const AGENT_IDLE_DISCONNECT_GRACE_MS = 5 * 60 * 1000;
const AGENT_PENDING_EVENT_LIMIT = 500;
const CLIENT_MESSAGE_TYPES: readonly AgentClientMessageType[] = [
  "user_message",
  "revise_plan",
  "execute_plan",
  "cancel_run",
  "retry_failed",
  "ping"
];
const AGENT_WORK_MESSAGE_TYPES = new Set<AgentClientMessageType>([
  "user_message",
  "revise_plan",
  "execute_plan",
  "retry_failed"
]);

interface ActiveAgentRun {
  id: string;
  controller: AbortController;
  cancelled: boolean;
}

interface AgentSocketSession {
  connectionId: string;
  conversationId?: string;
  ws?: WSContext;
  activeRun?: ActiveAgentRun;
  plans: Map<string, StoredAgentGenerationPlan>;
  conversationContext: AgentConversationContext;
  pendingEvents: AgentServerEvent[];
  keepAliveTimer?: ReturnType<typeof setInterval>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
}

interface AgentConversationContext {
  previousUserText?: string;
  pendingUserText?: string;
  previousPlan?: GenerationPlan;
  previousOutputs: AgentConversationOutputReference[];
  pendingOutputsByRun: Map<string, AgentConversationOutputReference[]>;
}

interface ParsedMessage {
  ok: true;
  value: AgentClientMessage;
}

interface MessageParseError {
  ok: false;
  code: string;
  message: string;
}

const sessions = new Map<string, AgentSocketSession>();

export function createAgentWebSocketEvents(connectionId?: string, runId?: string, conversationId?: string): WSEvents {
  const { resumeFailedRunId, session } = resolveAgentSocketSession(connectionId, runId, conversationId);

  return {
    onOpen(_event, ws) {
      attachAgentSocket(session, ws);
      sendDirectEvent(ws, {
        type: "connected",
        connectionId: session.connectionId,
        conversationId: session.conversationId,
        restoredContext: hasConversationContext(session.conversationContext),
        timestamp: new Date().toISOString()
      });
      const hasPendingTerminalEvent = Boolean(
        resumeFailedRunId &&
          session.pendingEvents.some(
            (event) => event.type === "run_done" && event.runId === resumeFailedRunId
          )
      );
      if (resumeFailedRunId && !hasPendingTerminalEvent) {
        sendSessionError(session, {
          code: "agent_session_expired",
          message: "Agent session expired before the browser could reconnect. Start a new Agent run.",
          runId: resumeFailedRunId,
          recoverable: true
        });
        sendSessionEvent(session, {
          type: "run_done",
          runId: resumeFailedRunId,
          status: "failed",
          timestamp: new Date().toISOString()
        });
      }
      // Flush after the expiry check so a completed run's queued plan/output/run_done events
      // are not discarded by an expiry error.
      flushPendingSessionEvents(session);
    },
    onMessage(event, ws) {
      handleAgentMessage(event.data, ws, session);
    },
    onClose(_event, ws) {
      detachAgentSocket(session, ws, "socket_disconnected");
    },
    onError(_event, ws) {
      detachAgentSocket(session, ws, "socket_error");
    }
  };
}

export function cancelAgentRunById(
  runId: string,
  reason = "client_cancelled"
): { cancelled: boolean; alreadyCancelled: boolean } {
  for (const session of sessions.values()) {
    if (session.activeRun?.id !== runId) {
      continue;
    }

    const result = cancelActiveRun(session, reason, runId);
    sendSessionEvent(session, {
      type: "run_cancelled",
      runId: result.runId ?? runId,
      reason: result.reason,
      alreadyCancelled: result.alreadyCancelled,
      timestamp: new Date().toISOString()
    });
    return { cancelled: true, alreadyCancelled: result.alreadyCancelled };
  }

  return { cancelled: false, alreadyCancelled: true };
}

export function closeAllAgentSessions(reason = "server_shutdown"): void {
  for (const session of sessions.values()) {
    cancelActiveRun(session, reason);
    if (session.ws) {
      closeAgentSocket(session.ws, 1001, reason);
    }
    disposeAgentSession(session);
  }
  sessions.clear();
}

function createAgentSocketSession(conversationId?: string): AgentSocketSession {
  const contextSnapshot = getAgentConversationContext(conversationId);
  return {
    connectionId: randomUUID(),
    conversationId: normalizeConversationId(conversationId),
    plans: new Map(),
    conversationContext: conversationContextFromSnapshot(contextSnapshot),
    pendingEvents: []
  };
}

function normalizeConversationId(value: string | undefined): string | undefined {
  const id = value?.trim();
  return id && /^[a-zA-Z0-9:_-]{1,120}$/u.test(id) ? id : undefined;
}

function conversationContextFromSnapshot(snapshot: AgentConversationContextSnapshot | undefined): AgentConversationContext {
  return {
    previousUserText: snapshot?.previousUserText,
    pendingUserText: snapshot?.pendingUserText,
    previousPlan: snapshot?.previousPlan,
    previousOutputs: snapshot?.previousOutputs ?? [],
    pendingOutputsByRun: new Map()
  };
}

function hasConversationContext(context: AgentConversationContext): boolean {
  return Boolean(context.pendingUserText || context.previousUserText || context.previousPlan || context.previousOutputs.length > 0);
}

function resolveAgentSocketSession(
  requestedConnectionId?: string,
  requestedRunId?: string,
  requestedConversationId?: string
): { session: AgentSocketSession; resumeFailedRunId?: string } {
  const connectionId = requestedConnectionId?.trim();
  const runId = requestedRunId?.trim();
  const conversationId = normalizeConversationId(requestedConversationId);
  if (connectionId) {
    const existingSession = sessions.get(connectionId);
    if (existingSession) {
      existingSession.conversationId ??= conversationId;
      if (runId && existingSession.activeRun?.id !== runId) {
        // The socket resumed but the run it remembers has already ended (or was replaced).
        // Without a terminal event the client would stay in "connecting" forever.
        return { session: existingSession, resumeFailedRunId: runId };
      }
      return { session: existingSession };
    }
  }

  if (runId) {
    const activeRunSession = [...sessions.values()].find((session) => session.activeRun?.id === runId);
    if (activeRunSession) {
      activeRunSession.conversationId ??= conversationId;
      return { session: activeRunSession };
    }
  }

  // A reload or another tab may reconnect without the run token. If this conversation still has
  // an active run, attach to it instead of creating a second session that can run concurrently.
  if (conversationId) {
    const conversationRunSession = [...sessions.values()].find(
      (session) => session.conversationId === conversationId && session.activeRun !== undefined
    );
    if (conversationRunSession) {
      return { session: conversationRunSession };
    }
  }

  const session = createAgentSocketSession(conversationId);
  return {
    session,
    // A remembered run that no longer exists can never produce a terminal event; report it
    // regardless of whether the tab also remembered a connection id.
    resumeFailedRunId: runId
  };
}

function attachAgentSocket(session: AgentSocketSession, ws: WSContext): void {
  clearSessionDisconnectTimer(session);
  if (session.ws && session.ws !== ws) {
    closeAgentSocket(session.ws, 1012, "agent_session_replaced");
  }

  session.ws = ws;
  sessions.set(session.connectionId, session);
  startSessionKeepAlive(session);
}

function detachAgentSocket(session: AgentSocketSession, ws: WSContext, reason: string): void {
  if (session.ws !== ws) {
    return;
  }

  session.ws = undefined;
  stopSessionKeepAlive(session);
  scheduleDisconnectedSessionCleanup(session, reason);
}

function scheduleDisconnectedSessionCleanup(session: AgentSocketSession, reason = "socket_disconnected"): void {
  if (session.ws) {
    clearSessionDisconnectTimer(session);
    return;
  }

  clearSessionDisconnectTimer(session);
  const timeoutMs = session.activeRun ? AGENT_ACTIVE_DISCONNECT_GRACE_MS : AGENT_IDLE_DISCONNECT_GRACE_MS;
  session.disconnectTimer = setTimeout(() => {
    if (session.ws) {
      return;
    }

    if (session.activeRun) {
      cancelActiveRun(session, reason);
    }
    disposeAgentSession(session);
  }, timeoutMs);
}

function clearSessionDisconnectTimer(session: AgentSocketSession): void {
  if (session.disconnectTimer) {
    clearTimeout(session.disconnectTimer);
    session.disconnectTimer = undefined;
  }
}

function startSessionKeepAlive(session: AgentSocketSession): void {
  stopSessionKeepAlive(session);
  session.keepAliveTimer = setInterval(() => {
    const ws = session.ws;
    if (!ws) {
      return;
    }

    const heartbeat: AgentServerEvent = {
      type: "pong",
      requestId: `agent-server-heartbeat-${session.connectionId}-${Date.now()}`,
      runId: session.activeRun?.id,
      timestamp: new Date().toISOString()
    };
    if (!sendDirectEvent(ws, heartbeat)) {
      detachAgentSocket(session, ws, "socket_send_failed");
    }
  }, AGENT_SOCKET_SERVER_HEARTBEAT_INTERVAL_MS);
}

function stopSessionKeepAlive(session: AgentSocketSession): void {
  if (session.keepAliveTimer) {
    clearInterval(session.keepAliveTimer);
    session.keepAliveTimer = undefined;
  }
}

function disposeAgentSession(session: AgentSocketSession): void {
  clearSessionDisconnectTimer(session);
  stopSessionKeepAlive(session);
  session.conversationContext.pendingOutputsByRun.clear();
  session.pendingEvents = [];
  session.ws = undefined;
  sessions.delete(session.connectionId);
}

function closeAgentSocket(ws: WSContext, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // The socket may already be closed by the underlying adapter.
  }
}

function flushPendingSessionEvents(session: AgentSocketSession): void {
  const ws = session.ws;
  if (!ws || session.pendingEvents.length === 0) {
    return;
  }

  const events = session.pendingEvents;
  session.pendingEvents = [];
  for (let index = 0; index < events.length; index += 1) {
    if (!sendDirectEvent(ws, events[index])) {
      session.pendingEvents = events.slice(index);
      detachAgentSocket(session, ws, "socket_flush_failed");
      return;
    }
  }
}

function handleAgentMessage(data: WSMessageReceive, _ws: WSContext, session: AgentSocketSession): void {
  const parsed = parseAgentClientMessage(data);
  if (!parsed.ok) {
    sendSessionError(session, {
      code: parsed.code,
      message: parsed.message,
      recoverable: true
    });
    return;
  }

  const message = parsed.value;
  if (message.type === "ping") {
    sendSessionEvent(session, {
      type: "pong",
      requestId: message.requestId,
      runId: message.runId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (message.type === "cancel_run") {
    const cancelled = cancelActiveRun(session, "client_cancelled", message.runId);
    sendSessionEvent(session, {
      type: "run_cancelled",
      requestId: message.requestId,
      runId: cancelled.runId,
      reason: cancelled.reason,
      alreadyCancelled: cancelled.alreadyCancelled,
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (AGENT_WORK_MESSAGE_TYPES.has(message.type)) {
    handleAgentWorkMessage(message, session);
    return;
  }

  sendSessionError(session, {
    code: "unsupported_agent_message",
    message: "Unsupported Agent WebSocket message.",
    requestId: message.requestId,
    runId: message.runId,
    recoverable: true
  });
}

function handleAgentWorkMessage(message: AgentClientMessage, session: AgentSocketSession): void {
  let llmConfig: ReturnType<typeof getUsableAgentLlmConfig>;
  try {
    llmConfig = getUsableAgentLlmConfig();
  } catch (error) {
    console.error("Agent LLM config lookup failed.", error);
    sendSessionError(session, {
      code: "agent_work_unavailable",
      message: "The Agent could not read its configuration. Try again.",
      requestId: message.requestId,
      runId: message.runId,
      recoverable: true
    });
    return;
  }

  if (!llmConfig) {
    sendSessionError(session, {
      code: "missing_agent_config",
      message: "Configure an Agent LLM before using the Agent.",
      requestId: message.requestId,
      runId: message.runId,
      recoverable: true
    });
    return;
  }

  if (message.type === "user_message") {
    if (session.activeRun) {
      sendSessionError(session, {
        code: "agent_run_in_progress",
        message: "An Agent run is already in progress for this connection.",
        requestId: message.requestId,
        runId: session.activeRun.id,
        recoverable: true
      });
      return;
    }

    const runId = message.runId ?? randomUUID();
    const activeRun: ActiveAgentRun = {
      id: runId,
      controller: new AbortController(),
      cancelled: false
    };
    session.activeRun = activeRun;
    runAgentWorkHandler(handleAgentPlanMessage(message, session, activeRun, llmConfig), session, activeRun, message.requestId);
    return;
  }

  if (message.type === "execute_plan" || message.type === "retry_failed") {
    if (session.activeRun) {
      sendSessionError(session, {
        code: "agent_run_in_progress",
        message: "An Agent run is already in progress for this connection.",
        requestId: message.requestId,
        runId: session.activeRun.id,
        recoverable: true
      });
      return;
    }

    const resolvedPlan = resolveStoredPlanForExecution(session, message);
    if (!resolvedPlan.ok) {
      sendSessionError(session, {
        code: resolvedPlan.code,
        message: resolvedPlan.message,
        requestId: message.requestId,
        runId: message.runId,
        recoverable: true
      });
      return;
    }

    const runId = message.runId ?? randomUUID();
    const activeRun: ActiveAgentRun = {
      id: runId,
      controller: new AbortController(),
      cancelled: false
    };
    session.activeRun = activeRun;
    runAgentWorkHandler(
      handleAgentPlanExecutionMessage(message, session, activeRun, resolvedPlan.storedPlan),
      session,
      activeRun,
      message.requestId
    );
    return;
  }

  sendSessionError(session, {
    code: "agent_work_unavailable",
    message: "This Agent action is not available in this build yet.",
    requestId: message.requestId,
    runId: message.runId,
    recoverable: true
  });
}

// Handler rejections must never become unhandled promise rejections: log the failure and close
// the run with error events so the client is not left waiting on a run that already stopped.
function runAgentWorkHandler(
  work: Promise<void>,
  session: AgentSocketSession,
  activeRun: ActiveAgentRun,
  requestId: string | undefined
): void {
  void work.catch((error: unknown) => {
    console.error("Agent run handler failed.", error);
    finishAgentRunAfterUnexpectedError(session, activeRun, requestId);
  });
}

function finishAgentRunAfterUnexpectedError(
  session: AgentSocketSession,
  activeRun: ActiveAgentRun,
  requestId: string | undefined
): void {
  if (session.activeRun?.id !== activeRun.id) {
    return;
  }

  // The handler that owned the run is gone, so stop any request it left in flight.
  activeRun.controller.abort("agent_run_failed");
  session.activeRun = undefined;
  session.conversationContext.pendingOutputsByRun.delete(activeRun.id);
  scheduleDisconnectedSessionCleanup(session);
  sendSessionError(session, {
    code: "agent_run_failed",
    message: "The Agent run stopped unexpectedly. Try again.",
    requestId,
    runId: activeRun.id,
    recoverable: true
  });
  sendSessionEvent(session, {
    type: "run_done",
    requestId,
    runId: activeRun.id,
    status: "failed",
    timestamp: new Date().toISOString()
  });
}

function refreshConversationContextForSession(session: AgentSocketSession): void {
  if (!session.conversationId) {
    return;
  }

  const snapshot = getAgentConversationContext(session.conversationId);
  session.conversationContext = conversationContextFromSnapshot(snapshot);
}

async function handleAgentPlanMessage(
  message: Extract<AgentClientMessage, { type: "user_message" }>,
  session: AgentSocketSession,
  activeRun: ActiveAgentRun,
  llmConfig: NonNullable<ReturnType<typeof getUsableAgentLlmConfig>>
): Promise<void> {
  // Idle tabs can hold a stale in-memory context. Reload before a new plan so the latest
  // plan/output references from another tab are not dropped.
  refreshConversationContextForSession(session);
  let result: Awaited<ReturnType<typeof createGenerationPlan>>;
  const rawClientSelectedReferences = Array.isArray(message.selectedReferences)
    ? (message.selectedReferences as AgentSelectedCanvasReference[])
    : [];
  let clientSelectedReferences: AgentSelectedCanvasReference[];
  try {
    clientSelectedReferences = await persistAgentSelectedReferences(rawClientSelectedReferences);
  } catch (error) {
    finishAgentPlanRunWithError(
      session,
      message,
      activeRun,
      "invalid_selected_references",
      error instanceof Error && error.message ? error.message : "Selected canvas references could not be saved."
    );
    return;
  }

  clientSelectedReferences = await prepareSelectedReferencesForPlanning(
    clientSelectedReferences,
    llmConfig.supportsVision
  );
  let effectiveSelectedReferences: AgentSelectedCanvasReference[] = clientSelectedReferences;
  let selectedReferencesForPlanner: unknown = message.selectedReferences ?? [];
  let resolvedConversationReferences: AgentConversationOutputReference[] | undefined;

  const canUseImplicitContextReferences = message.selectedReferences === undefined || Array.isArray(message.selectedReferences);
  if (canUseImplicitContextReferences && clientSelectedReferences.length === 0) {
    const contextResolution = resolveImplicitAgentContextReferences({
      userText: message.text,
      previousOutputs: session.conversationContext.previousOutputs
    });
    if (!contextResolution.ok) {
      finishAgentPlanRunWithError(session, message, activeRun, contextResolution.code, contextResolution.message);
      return;
    }

    if (contextResolution.selectedReferences.length > 0) {
      effectiveSelectedReferences = contextResolution.selectedReferences;
      selectedReferencesForPlanner = effectiveSelectedReferences;
      resolvedConversationReferences = contextResolution.resolvedOutputs;
      sendSessionEvent(session, {
        type: "context_resolved",
        requestId: message.requestId,
        runId: activeRun.id,
        source: "previous_agent_outputs",
        referenceCount: contextResolution.resolvedOutputs.length,
        referenceIndexes: contextResolution.resolvedOutputs.map((output) => output.index),
        references: contextResolution.resolvedOutputs.map(contextResolvedReferenceFromOutput),
        timestamp: new Date().toISOString()
      });
    }
  }

  if (clientSelectedReferences.length > 0) {
    selectedReferencesForPlanner = clientSelectedReferences;
  }

  const conversationContext = createPlannerConversationContext(
    session.conversationContext,
    resolvedConversationReferences,
    resolvedConversationReferences ? "previous_agent_outputs" : clientSelectedReferences.length > 0 ? "manual_selection" : undefined
  );
  const planningSkillLoadout = resolveAvailablePlanningSkillLoadout();
  const plannerToolCallId = `tool-call-${randomUUID()}`;
  const plannerStartedAt = Date.now();
  sendAgentToolCallEvent(session, {
    phase: "started",
    toolCallId: plannerToolCallId,
    toolName: "create_generation_plan",
    requestId: message.requestId,
    runId: activeRun.id,
    input: {
      userText: message.text,
      defaults: message.defaults,
      plannerOptions: message.plannerOptions,
      selectedReferences: effectiveSelectedReferences.map(agentSelectedReferenceTrace),
      conversationContext: conversationContext
        ? {
            previousPlanId: conversationContext.previousPlan?.id,
            previousOutputCount: conversationContext.previousOutputs?.length ?? 0,
            resolvedReferenceCount: conversationContext.resolvedReferences?.length ?? 0,
            referenceResolution: conversationContext.referenceResolution
          }
        : undefined,
      model: llmConfig.model,
      supportsVision: llmConfig.supportsVision,
      skillSelectionMode: "deepagent_progressive_disclosure",
      skills: planningSkillLoadout.skills.map((skill) => skill.slug),
      deepAgent: {
        skillSources: [...DEEPAGENT_PLANNING_SKILL_SOURCES],
        memorySources: [...DEEPAGENT_PLANNING_MEMORY_SOURCES],
        subagents: [...DEEPAGENT_PLANNING_SUBAGENTS],
        hitlTools: [...DEEPAGENT_PLANNING_HITL_TOOLS],
        checkpointer: DEEPAGENT_PLANNING_CHECKPOINTER,
        deepSeekThinkingMode: DEEPAGENT_DEEPSEEK_THINKING_MODE
      }
    }
  });

  try {
    result = await createGenerationPlan({
      userText: message.text,
      imageTextMode: message.imageTextMode,
      defaults: message.defaults,
      selectedReferences: selectedReferencesForPlanner,
      conversationContext,
      plannerOptions: message.plannerOptions,
      llmConfig,
      skillLoadout: planningSkillLoadout,
      onAssistantDelta: (delta) => {
        if (session.activeRun?.id !== activeRun.id || activeRun.cancelled) {
          return;
        }

        sendSessionEvent(session, {
          type: "assistant_delta",
          requestId: message.requestId,
          runId: activeRun.id,
          delta,
          timestamp: new Date().toISOString()
        });
      },
      onThinkingDelta: (delta) => {
        if (session.activeRun?.id !== activeRun.id || activeRun.cancelled) {
          return;
        }

        sendSessionEvent(session, {
          type: "assistant_thinking_delta",
          requestId: message.requestId,
          runId: activeRun.id,
          delta,
          timestamp: new Date().toISOString()
        });
      },
      signal: activeRun.controller.signal
    });
  } catch {
    result = {
      ok: false,
      code: "agent_planner_failed",
      message: "Agent planner request failed."
    };
  }

  if (session.activeRun?.id !== activeRun.id || activeRun.cancelled) {
    return;
  }

  sendAgentToolCallEvent(session, {
    phase: result.ok ? "completed" : "failed",
    toolCallId: plannerToolCallId,
    toolName: "create_generation_plan",
    requestId: message.requestId,
    runId: activeRun.id,
    durationMs: Date.now() - plannerStartedAt,
    output: result.ok
      ? {
          planId: result.plan.id,
          title: result.plan.title,
          status: result.plan.status,
          jobCount: result.plan.jobs.length,
          totalImageCount: result.plan.jobs.reduce((total, job) => total + job.count, 0)
        }
      : {
          code: result.code,
          message: result.message,
          issueCount: result.issues?.length ?? 0
        },
    error: result.ok ? undefined : result.message
  });

  if (!result.ok) {
    if (isAgentUserInputErrorCode(result.code)) {
      session.conversationContext.pendingUserText = message.text;
      storeConversationContextForSession(session);
    }

    sendSessionError(session, {
      code: result.code,
      message: result.message,
      requestId: message.requestId,
      runId: activeRun.id,
      recoverable: true
    });
    sendSessionEvent(session, {
      type: "run_done",
      requestId: message.requestId,
      runId: activeRun.id,
      status: "failed",
      timestamp: new Date().toISOString()
    });
    session.activeRun = undefined;
    scheduleDisconnectedSessionCleanup(session);
    return;
  }

  storeSessionPlan(session, {
    plan: result.plan,
    selectedReferences: sanitizeSelectedReferencesForStorage(effectiveSelectedReferences)
  });
  session.conversationContext.previousUserText = resolvedConversationUserText(
    session.conversationContext.pendingUserText,
    message.text
  );
  session.conversationContext.pendingUserText = undefined;
  session.conversationContext.previousPlan = result.plan;
  storeConversationContextForSession(session);

  sendSessionEvent(session, {
    type: "plan_created",
    requestId: message.requestId,
    runId: activeRun.id,
    plan: result.plan,
    timestamp: new Date().toISOString()
  });
  sendSessionEvent(session, {
    type: "run_done",
    requestId: message.requestId,
    runId: activeRun.id,
    status: "succeeded",
    timestamp: new Date().toISOString()
  });

  // The run stays active until every persistence step and terminal event is done, so a failure
  // in any of them is still reported through runAgentWorkHandler instead of leaving a stuck run.
  session.activeRun = undefined;
  scheduleDisconnectedSessionCleanup(session);
}

function finishAgentPlanRunWithError(
  session: AgentSocketSession,
  message: Extract<AgentClientMessage, { type: "user_message" }>,
  activeRun: ActiveAgentRun,
  code: string,
  errorMessage: string
): void {
  if (session.activeRun?.id !== activeRun.id || activeRun.cancelled) {
    return;
  }

  session.activeRun = undefined;
  scheduleDisconnectedSessionCleanup(session);
  sendSessionError(session, {
    code,
    message: errorMessage,
    requestId: message.requestId,
    runId: activeRun.id,
    recoverable: true
  });
  sendSessionEvent(session, {
    type: "run_done",
    requestId: message.requestId,
    runId: activeRun.id,
    status: "failed",
    timestamp: new Date().toISOString()
  });
}

function createPlannerConversationContext(
  context: AgentConversationContext,
  resolvedReferences: AgentConversationOutputReference[] | undefined,
  referenceResolution: AgentPlannerConversationContext["referenceResolution"] | undefined
): AgentPlannerConversationContext | undefined {
  const previousUserText = context.pendingUserText ?? context.previousUserText;
  if (!previousUserText && !context.previousPlan && context.previousOutputs.length === 0 && !resolvedReferences?.length) {
    return undefined;
  }

  return {
    previousUserText,
    previousPlan: context.previousPlan,
    previousOutputs: context.previousOutputs,
    resolvedReferences,
    referenceResolution
  };
}

function isAgentUserInputErrorCode(code: string): boolean {
  return code === "missing_selected_canvas_reference" || code === "agent_requires_user_input";
}

function resolvedConversationUserText(pendingUserText: string | undefined, userText: string): string {
  const pending = pendingUserText?.trim();
  const current = userText.trim();
  if (!pending || !isShortClarificationResponse(current)) {
    return current;
  }

  return `Original request: ${pending}\nClarification: ${current}`;
}

function isShortClarificationResponse(userText: string): boolean {
  const text = userText.trim().toLowerCase();
  return (
    text.length <= 80 &&
    /新的设计图|新设计图|编辑原图|直接编辑|生成新的|生成新图|文生图|new design|new image|generate new|edit original|edit selected/u.test(
      text
    )
  );
}

function contextResolvedReferenceFromOutput(output: AgentConversationOutputReference): AgentContextResolvedReference {
  return {
    index: output.index,
    assetId: output.assetId,
    label: output.label
  };
}

async function prepareSelectedReferencesForPlanning(
  references: AgentSelectedCanvasReference[],
  supportsVision: boolean
): Promise<AgentSelectedCanvasReference[]> {
  if (!supportsVision) {
    // Generation resolves the stored assets by id; the planner is text-only, so do not keep
    // large base64 payloads in the run context.
    return references.map(({ dataUrl: _dataUrl, ...reference }) => reference);
  }

  return Promise.all(
    references.map(async (reference) => {
      const dataUrl = await readStoredAssetVisionDataUrl(reference.assetId);
      if (dataUrl) {
        return {
          ...reference,
          dataUrl,
          mimeType: "image/jpeg"
        };
      }

      // Drop an oversized client-provided payload if its stored preview is unavailable.
      const { dataUrl: _dataUrl, ...withoutData } = reference;
      return withoutData;
    })
  );
}

async function persistAgentSelectedReferences(
  references: AgentSelectedCanvasReference[]
): Promise<AgentSelectedCanvasReference[]> {
  const dataBytes = references.reduce((total, reference) => total + (reference.dataUrl?.length ?? 0), 0);
  if (dataBytes > 24 * 1024 * 1024) {
    throw new Error("Selected reference image data is too large.");
  }

  return Promise.all(
    references.slice(0, MAX_AGENT_SELECTED_REFERENCES).map(async (reference) => {
      const storedAssetId = storedAssetIdForAgentReference(reference.assetId);
      if (storedAssetId) {
        return {
          ...reference,
          assetId: storedAssetId
        };
      }

      if (!reference.dataUrl) {
        throw new Error(
          `Selected reference "${reference.label ?? reference.assetId}" is no longer available on the server.`
        );
      }

      const asset = await saveReferenceImageInput({
        dataUrl: reference.dataUrl,
        fileName: fileNameForSelectedReference(reference)
      });

      return {
        ...reference,
        assetId: asset.id,
        label: reference.label ?? asset.fileName,
        width: asset.width,
        height: asset.height,
        mimeType: asset.mimeType
      };
    })
  );
}

function storedAssetIdForAgentReference(assetId: string): string | undefined {
  for (const candidate of storedAssetIdCandidates(assetId)) {
    const stored = getStoredAssetFile(candidate);
    if (stored) {
      return stored.id;
    }
  }

  return undefined;
}

function storedAssetIdCandidates(assetId: string): string[] {
  const trimmed = assetId.trim();
  const candidates = [trimmed];
  const tldrawAssetMatch = /^asset:(.+)$/u.exec(trimmed);
  if (tldrawAssetMatch?.[1]) {
    candidates.push(tldrawAssetMatch[1]);
  }

  return candidates.filter((candidate, index) => candidate && candidates.indexOf(candidate) === index);
}

function fileNameForSelectedReference(reference: AgentSelectedCanvasReference): string | undefined {
  const label = reference.label?.trim();
  if (!label) {
    return undefined;
  }

  if (/\.(png|jpe?g|webp)$/iu.test(label)) {
    return label;
  }

  if (!reference.mimeType) {
    return label;
  }

  const extension = reference.mimeType === "image/jpeg" ? "jpg" : reference.mimeType.split("/")[1] || "png";
  return `${label}.${extension}`;
}

function sanitizeSelectedReferencesForStorage(references: AgentSelectedCanvasReference[]): AgentSelectedCanvasReference[] {
  return references.map(({ dataUrl: _dataUrl, ...reference }) => reference);
}

function agentSelectedReferenceTrace(reference: AgentSelectedCanvasReference): Omit<AgentSelectedCanvasReference, "dataUrl"> {
  const { dataUrl: _dataUrl, ...traceReference } = reference;
  return traceReference;
}

function storeSessionPlan(session: AgentSocketSession, plan: StoredAgentGenerationPlan): void {
  session.plans.set(plan.plan.id, plan);
  while (session.plans.size > 8) {
    const oldestPlanId = session.plans.keys().next().value;
    if (oldestPlanId === undefined) {
      break;
    }
    session.plans.delete(oldestPlanId);
  }
}

function storeConversationContextForSession(session: AgentSocketSession): void {
  if (!session.conversationId) {
    return;
  }

  saveAgentConversationContext(session.conversationId, {
    previousUserText: session.conversationContext.previousUserText,
    pendingUserText: session.conversationContext.pendingUserText,
    previousPlan: session.conversationContext.previousPlan,
    previousOutputs: session.conversationContext.previousOutputs
  });
}

async function handleAgentPlanExecutionMessage(
  message: Extract<AgentClientMessage, { type: "execute_plan" | "retry_failed" }>,
  session: AgentSocketSession,
  activeRun: ActiveAgentRun,
  storedPlan: StoredAgentGenerationPlan
): Promise<void> {
  let result: Awaited<ReturnType<typeof executeGenerationPlan>>;
  try {
    result = await executeGenerationPlan({
      ...storedPlan,
      mode: message.type === "execute_plan" ? "execute" : "retry_failed",
      requestId: message.requestId,
      runId: activeRun.id,
      signal: activeRun.controller.signal,
      isRunActive: () => session.activeRun?.id === activeRun.id && !activeRun.cancelled,
      sendEvent: (event) => sendAgentExecutionEvent(session, event)
    });
  } catch (error) {
    if (activeRun.controller.signal.aborted || activeRun.cancelled || session.activeRun?.id !== activeRun.id) {
      return;
    }

    const messageText = error instanceof Error && error.message ? error.message : "Agent plan execution failed.";
    sendSessionError(session, {
      code: "agent_execution_failed",
      message: messageText,
      requestId: message.requestId,
      runId: activeRun.id,
      recoverable: true
    });
    sendSessionEvent(session, {
      type: "run_done",
      requestId: message.requestId,
      runId: activeRun.id,
      status: "failed",
      timestamp: new Date().toISOString()
    });
    session.activeRun = undefined;
    scheduleDisconnectedSessionCleanup(session);
    return;
  }

  if (session.activeRun?.id !== activeRun.id || activeRun.cancelled) {
    return;
  }

  updateConversationContextAfterExecution(session, activeRun.id, result.plan, storedPlan.plan);
  storeConversationContextForSession(session);
  storeSessionPlan(session, {
    plan: result.plan,
    selectedReferences: storedPlan.selectedReferences
  });
  sendSessionEvent(session, {
    type: "run_done",
    requestId: message.requestId,
    runId: activeRun.id,
    status: result.status,
    timestamp: new Date().toISOString()
  });

  // The run stays active until every persistence step and terminal event is done, so a failure
  // in any of them is still reported through runAgentWorkHandler instead of leaving a stuck run.
  session.activeRun = undefined;
  scheduleDisconnectedSessionCleanup(session);
}

function sendAgentExecutionEvent(session: AgentSocketSession, event: AgentServerEvent): void {
  if (event.type === "asset_preview") {
    // A cancelled run must not collect outputs; nobody will move them into the conversation context.
    if (isAgentExecutionRunActive(session, event.runId)) {
      rememberAgentExecutionOutput(session, event);
    }
  } else if (event.type === "plan_updated") {
    session.conversationContext.previousPlan = event.plan;
  }

  sendSessionEvent(session, event);
}

function isAgentExecutionRunActive(session: AgentSocketSession, runId: string | undefined): boolean {
  const activeRun = session.activeRun;
  return runId !== undefined && activeRun !== undefined && activeRun.id === runId && !activeRun.cancelled;
}

function rememberAgentExecutionOutput(
  session: AgentSocketSession,
  event: Extract<AgentServerEvent, { type: "asset_preview" }>
): void {
  if (!event.runId) {
    return;
  }

  const outputs = session.conversationContext.pendingOutputsByRun.get(event.runId) ?? [];
  const output = outputReferenceFromAssetPreview(event.asset, {
    index: outputs.length + 1,
    planId: event.planId,
    jobId: event.jobId,
    outputId: event.outputId,
    assetId: event.assetId
  });
  const existingIndex = outputs.findIndex(
    (item) => item.assetId === output.assetId && item.jobId === output.jobId && item.outputId === output.outputId
  );
  const nextOutputs = [...outputs];
  if (existingIndex >= 0) {
    nextOutputs[existingIndex] = {
      ...output,
      index: nextOutputs[existingIndex]?.index ?? output.index
    };
  } else {
    nextOutputs.push(output);
  }

  session.conversationContext.pendingOutputsByRun.set(event.runId, nextOutputs);
}

function updateConversationContextAfterExecution(
  session: AgentSocketSession,
  runId: string,
  resultPlan: GenerationPlan,
  fallbackPlan: GenerationPlan
): void {
  session.conversationContext.previousPlan = resultPlan;
  const pendingOutputs = session.conversationContext.pendingOutputsByRun.get(runId);
  session.conversationContext.pendingOutputsByRun.delete(runId);
  if (pendingOutputs?.length) {
    session.conversationContext.previousOutputs = pendingOutputs.slice(0, MAX_AGENT_SELECTED_REFERENCES);
    return;
  }

  const outputsFromPlan = outputReferencesFromPlan(resultPlan);
  if (outputsFromPlan.length) {
    session.conversationContext.previousOutputs = outputsFromPlan.slice(0, MAX_AGENT_SELECTED_REFERENCES);
    return;
  }

  const fallbackOutputs = outputReferencesFromPlan(fallbackPlan);
  if (fallbackOutputs.length) {
    session.conversationContext.previousOutputs = fallbackOutputs.slice(0, MAX_AGENT_SELECTED_REFERENCES);
  }
}

function outputReferencesFromPlan(plan: GenerationPlan): AgentConversationOutputReference[] {
  const outputs: AgentConversationOutputReference[] = [];
  for (const job of plan.jobs) {
    for (const output of job.outputs) {
      if (output.status !== "succeeded" || !output.asset) {
        continue;
      }
      outputs.push(
        outputReferenceFromAsset(output.asset, {
          index: outputs.length + 1,
          planId: plan.id,
          jobId: job.id,
          outputId: output.id
        })
      );
    }
  }

  return outputs;
}

function outputReferenceFromAssetPreview(
  asset: GeneratedAsset,
  input: {
    index: number;
    planId: string;
    jobId: string;
    outputId: string;
    assetId: string;
  }
): AgentConversationOutputReference {
  return {
    ...outputReferenceFromAsset(asset, input),
    assetId: input.assetId
  };
}

function outputReferenceFromAsset(
  asset: GeneratedAsset,
  input: {
    index: number;
    planId?: string;
    jobId?: string;
    outputId?: string;
  }
): AgentConversationOutputReference {
  return {
    index: input.index,
    assetId: asset.id,
    label: asset.fileName,
    width: asset.width,
    height: asset.height,
    mimeType: asset.mimeType,
    planId: input.planId,
    jobId: input.jobId,
    outputId: input.outputId
  };
}

export type AgentImplicitContextReferenceResolution =
  | {
      ok: true;
      selectedReferences: AgentSelectedCanvasReference[];
      resolvedOutputs: AgentConversationOutputReference[];
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export function resolveImplicitAgentContextReferences(input: {
  userText: string;
  previousOutputs: AgentConversationOutputReference[];
}): AgentImplicitContextReferenceResolution {
  // Callers pass validated client text, but the resolver is also called directly by smoke checks.
  const userText = typeof input.userText === "string" ? input.userText : "";
  const outputs = (Array.isArray(input.previousOutputs) ? input.previousOutputs : [])
    .filter((output) => output?.assetId)
    .slice(0, MAX_AGENT_SELECTED_REFERENCES);
  if (outputs.length === 0) {
    return {
      ok: true,
      selectedReferences: [],
      resolvedOutputs: []
    };
  }

  const text = normalizeAgentContextText(userText);
  const followUpEdit = hasFollowUpEditAction(text);
  const explicitTarget = hasExplicitPreviousOutputTarget(text);
  const numberedEditCue = /\b(?:version|variant|based on|edit of)\b|版本|变体/iu.test(text);

  // A numbered reference only counts in an edit/follow-up context. Bare "#2" hashtags and
  // "image 1 a cat, image 2 a dog" in a brand-new request are plain copy, not references.
  const requestedIndexes = extractRequestedOutputIndexes(text);
  if (requestedIndexes.length > 0 && (followUpEdit || explicitTarget || numberedEditCue)) {
    const outOfRangeIndex = requestedIndexes.find((index) => index < 1 || index > outputs.length);
    if (outOfRangeIndex !== undefined) {
      return {
        ok: false,
        code: "agent_context_reference_out_of_range",
        message: `The previous Agent run has ${outputs.length} output image(s), so output ${outOfRangeIndex} is not available. Choose a number from 1 to ${outputs.length}, or ask to edit all outputs.`
      };
    }

    const resolvedOutputs = requestedIndexes.map((index) => outputs[index - 1]).filter(isDefined);
    return successfulImplicitResolution(resolvedOutputs);
  }

  // Phrases such as "\u8ba9\u521a\u521a\u751f\u6210\u7684\u6240\u6709\u56fe..." contain a creation verb but
  // explicitly point at the previous outputs, so all/last targets must win over that guard.
  if ((followUpEdit || explicitTarget) && hasAllPreviousOutputsTarget(text)) {
    return successfulImplicitResolution(outputs);
  }

  if ((followUpEdit || explicitTarget) && hasLastOutputTarget(text)) {
    return successfulImplicitResolution([outputs[outputs.length - 1]].filter(isDefined));
  }

  if (!followUpEdit) {
    return {
      ok: true,
      selectedReferences: [],
      resolvedOutputs: []
    };
  }

  // Explicit references survive creation verbs ("generate a new version of the last image").
  // Bare image nouns such as "image" or "\u56fe" are weak: a request that also creates a new image
  // ("generate a poster image with a bold title") is a standalone request, not a follow-up edit.
  const hasExplicitTarget = hasExplicitPreviousOutputTarget(text);
  const hasWeakTarget = !CREATION_REQUEST_PATTERN.test(text) && WEAK_PREVIOUS_OUTPUT_TARGET_PATTERN.test(text);
  if (hasExplicitTarget || hasWeakTarget) {
    if (outputs.length === 1) {
      return successfulImplicitResolution(outputs);
    }

    return {
      ok: false,
      code: "agent_context_reference_ambiguous",
      message: `The previous Agent run has ${outputs.length} output images. Specify an output number such as "image 3", or ask to edit all outputs.`
    };
  }

  return {
    ok: true,
    selectedReferences: [],
    resolvedOutputs: []
  };
}

function successfulImplicitResolution(
  outputs: AgentConversationOutputReference[]
): Extract<AgentImplicitContextReferenceResolution, { ok: true }> {
  return {
    ok: true,
    selectedReferences: selectedReferencesFromConversationOutputs(outputs),
    resolvedOutputs: outputs
  };
}

function selectedReferencesFromConversationOutputs(outputs: AgentConversationOutputReference[]): AgentSelectedCanvasReference[] {
  return outputs.slice(0, MAX_AGENT_SELECTED_REFERENCES).map((output) => ({
    id: `previous-agent-output-${output.index}`,
    assetId: output.assetId,
    label: output.label ?? `Agent output ${output.index}`,
    width: output.width,
    height: output.height,
    mimeType: output.mimeType
  }));
}

// Verbs that only make sense when an existing image is being changed.
const FOLLOW_UP_EDIT_VERB_PATTERN =
  /\u7f16\u8f91|\u4fee\u6539|\u8c03\u6574|\u6539\u6210|\u6539\u4e3a|\u4f18\u5316|\u6da6\u8272|\u91cd\u7ed8|\u4fee\u56fe|\u4fdd\u7559|\u57fa\u4e8e|\u52a0\u5b57|\u52a0\u6587\u5b57|\u914d\u5b57|\u914d\u6587|\u8d34\u5b57|\u53d8\u5927|\u53d8\u5c0f|\u5927\u4e00\u70b9|\u5c0f\u4e00\u70b9|\u5927\u4e00\u4e9b|\u5c0f\u4e00\u4e9b|\u8c03\u4eae|\u8c03\u6697|\u53d8\u4eae|\u53d8\u6697|\u53bb\u6389|\u5220\u9664|\u79fb\u9664|\u88c1\u526a|\u65cb\u8f6c|\u7ffb\u8f6c|\u9510\u5316|\u63d0\u4eae|\u8c03\u8272|\u6362\u80cc\u666f|\u53bb\u80cc\u666f|\u6362\u6210|\u6362\u4e3a|\u66ff\u6362|\b(?:edit|modify|adjust|retouch|polish|redesign|rework|resize|recolor|change|update|remove|delete|crop|rotate|flip|sharpen|brighten|darken|lighten|enhance|upscale|bigger|smaller|larger|brighter|darker|lighter|clearer|sharper)\b|\bbased\s+on\b/iu;

// Text edits only count when an edit verb governs the text noun ("replace the title text"),
// so "a poster with a bold title" or "\u56fe\u4e0a\u52a0\u6807\u9898" stays a standalone request.
const FOLLOW_UP_TEXT_EDIT_PHRASE_PATTERN =
  /\b(?:add|change|replace|update|remove|fix)\b(?:\s+[\p{L}'-]+){0,3}\s+(?:texts?|titles?|captions?|copy|fonts?|typography|wording)\b|(?:\u52a0|\u52a0\u4e0a|\u6dfb\u52a0|\u589e\u52a0|\u6362\u6210|\u66ff\u6362|\u4fee\u6539|\u6539\u6210|\u6539\u4e3a|\u66f4\u65b0|\u5220\u9664|\u53bb\u6389|\u79fb\u9664|\u4fee\u6b63|\u8c03\u6574|\u6539|\u5199|\u914d\u4e0a|\u653e\u4e0a)(?:\u4e0a|\u4e00\u4e9b|\u4e00\u884c|\u4e00\u6bb5|\u4e00\u53e5|\u66f4\u5927\u7684|\u66f4\u5c0f\u7684)?(?:\u7684)?(?:\u6587\u5b57|\u6587\u6848|\u6807\u9898|\u5b57\u5e55|\u5b57\u4f53|\u5b57\u53f7|\u6587\u672c|\u53e3\u53f7)/iu;

// Bare text nouns are ambiguous in creation requests ("generate a poster with a bold title"),
// so they only act as edit actions when the request does not create a new image.
const FOLLOW_UP_BARE_TEXT_NOUN_PATTERN =
  /\u6587\u6848|\u6587\u5b57|\u5b57\u4f53|\u5b57\u53f7|\u6807\u9898|\u5b57\u5e55|\u6392\u7248|\b(?:texts?|titles?|captions?|copy|fonts?|typography|wording)\b/iu;

// "\u8bbe\u8ba1\u611f" and "\u753b\u9762" contain a creation verb but are not creation requests.
const CREATION_REQUEST_PATTERN =
  /\u751f\u6210|\u521b\u5efa|\u65b0\u5efa|\u5236\u4f5c|\u8bbe\u8ba1(?!\u611f)|\u753b(?![\u753b\u9762\u5e03\u518c\u5bb6\u7b14\u6846\u98ce])|\b(?:generate|create|draw|paint|illustrate|produce|render)\b|\bmake\s+(?:me\s+)?(?:a|an|some|another|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b|\ba\s+new\b|\bnew\s+(?:image|picture|photo|poster|logo|version|variant|design|illustration)s?\b|\bbrand\s+new\b/iu;

const ALL_PREVIOUS_OUTPUTS_TARGET_PATTERN =
  /(?:\u6240\u6709|\u5168\u90e8|\u6bcf\u5f20|\u6bcf\u4e00\u5f20|\u6bcf\u4e2a|\u4e0a\u4e00\u8f6e\u8f93\u51fa|\u4e0a\u6b21\u8f93\u51fa|\ball\b|\beach\b|\bevery\b|\bprevious\s+outputs?\b|\blatest\s+outputs?\b|\bgenerated\s+outputs?\b)/iu;

const LAST_PREVIOUS_OUTPUT_TARGET_PATTERN = /(?:\u6700\u540e\u4e00\u5f20\u56fe|\u6700\u540e\u90a3\u4e00\u5f20|\u6700\u540e\u4e00\u5f20|\u6700\u540e\u4e00\u4e2a|\blast\s+(?:image|output|picture|photo|one)\b)/iu;

// References that name a previous output explicitly, even in a request that also creates images.
const EXPLICIT_PREVIOUS_OUTPUT_TARGET_PATTERN =
  /\u4e0a\u4e00\u8f6e|\u4e0a\u4e00\u6b21|\u4e0a\u6b21|\u521a\u521a\u751f\u6210\u7684|\u521a\u624d\u751f\u6210\u7684|\u521a\u751f\u6210\u7684|\u4e0a\u4e00\u5f20|\u4e0a\u4e00\u5e45|(?:\u8fd9\u5f20|\u90a3\u5f20|\u8fd9\u4e2a|\u90a3\u4e2a|\u8fd9\u5e45|\u90a3\u5e45)(?:\u7684)?(?:\u56fe|\u56fe\u7247|\u7167\u7247|\u753b\u9762|\u56fe\u50cf|\u6d77\u62a5|\u4f5c\u54c1|\u8f93\u51fa)|\b(?:this|that)\s+(?:image|output|picture|photo|one)\b|\b(?:previous|latest)\s+outputs?\b|\b(?:image|picture|photo|output)\s+(?:i|we)\s+(?:just|recently)\s+generated\b/iu;

// Bare demonstratives ("\u8fd9\u5f20\u6d77\u62a5") can point at the image a creation request describes,
// so they are treated like weak image nouns.
const DEICTIC_PREVIOUS_OUTPUT_TARGET_PATTERN = /\u8fd9\u5f20|\u90a3\u5f20|\u8fd9\u4e2a|\u90a3\u4e2a|\u8fd9\u5e45|\u90a3\u5e45/iu;

const WEAK_PREVIOUS_OUTPUT_TARGET_PATTERN = /\u56fe|\u753b\u9762|\b(?:images?|pictures?|photos?|outputs?)\b/iu;

function hasFollowUpEditAction(text: string): boolean {
  if (FOLLOW_UP_EDIT_VERB_PATTERN.test(text) || FOLLOW_UP_TEXT_EDIT_PHRASE_PATTERN.test(text)) {
    return true;
  }

  return !CREATION_REQUEST_PATTERN.test(text) && FOLLOW_UP_BARE_TEXT_NOUN_PATTERN.test(text);
}

function hasAllPreviousOutputsTarget(text: string): boolean {
  return ALL_PREVIOUS_OUTPUTS_TARGET_PATTERN.test(text);
}

function hasLastOutputTarget(text: string): boolean {
  return LAST_PREVIOUS_OUTPUT_TARGET_PATTERN.test(text);
}

function hasExplicitPreviousOutputTarget(text: string): boolean {
  if (EXPLICIT_PREVIOUS_OUTPUT_TARGET_PATTERN.test(text)) {
    return true;
  }

  return !CREATION_REQUEST_PATTERN.test(text) && DEICTIC_PREVIOUS_OUTPUT_TARGET_PATTERN.test(text);
}

function extractRequestedOutputIndexes(userText: string): number[] {
  const text = normalizeAgentContextText(userText);
  const indexes = new Set<number>();

  // "\u7b2c N" must be followed by an output unit so "\u7b2c2\u7248" or "\u7b2c3\u6b65" is not an output reference.
  for (const match of text.matchAll(/\u7b2c\s*(\d{1,2})\s*(?:\u5f20|\u4e2a|\u5e45|\u4efd)/giu)) {
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index > 0) {
      indexes.add(index);
    }
  }

  for (const match of text.matchAll(/\b(?:image|output|picture)\s*(?:#|number|no\.?)?\s*(\d{1,2})(?!\d)/giu)) {
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index > 0) {
      indexes.add(index);
    }
  }

  for (const match of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)\s+(?:image|output|picture)\b/giu)) {
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index > 0) {
      indexes.add(index);
    }
  }

  for (const match of text.matchAll(/\u7b2c\s*([\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]+)\s*(?:\u5f20|\u4e2a|\u5e45|\u4efd)/gu)) {
    const index = chineseOrdinalToNumber(match[1] ?? "");
    if (index !== undefined) {
      indexes.add(index);
    }
  }

  return [...indexes].sort((left, right) => left - right);
}

function chineseOrdinalToNumber(value: string): number | undefined {
  const digits = new Map<string, number>([
    ["\u4e00", 1],
    ["\u4e8c", 2],
    ["\u4e24", 2],
    ["\u4e09", 3],
    ["\u56db", 4],
    ["\u4e94", 5],
    ["\u516d", 6],
    ["\u4e03", 7],
    ["\u516b", 8],
    ["\u4e5d", 9]
  ]);
  if (!value) {
    return undefined;
  }

  if (digits.has(value)) {
    return digits.get(value);
  }

  const tenIndex = value.indexOf("\u5341");
  if (tenIndex < 0) {
    return undefined;
  }

  const beforeTen = value.slice(0, tenIndex);
  const afterTen = value.slice(tenIndex + 1);
  const tens = beforeTen ? digits.get(beforeTen) : 1;
  const ones = afterTen ? digits.get(afterTen) : 0;
  if (!tens || ones === undefined) {
    return undefined;
  }

  return tens * 10 + ones;
}

function normalizeAgentContextText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

type StoredPlanResolution =
  | { ok: true; storedPlan: StoredAgentGenerationPlan }
  | { ok: false; code: "invalid_agent_plan" | "unknown_agent_plan"; message: string };

function resolveStoredPlanForExecution(
  session: AgentSocketSession,
  message: Extract<AgentClientMessage, { type: "execute_plan" | "retry_failed" }>
): StoredPlanResolution {
  const suppliedPlan = message.plan;
  if (suppliedPlan !== undefined && (!isExecutableGenerationPlan(suppliedPlan) || suppliedPlan.id !== message.planId)) {
    return {
      ok: false,
      code: "invalid_agent_plan",
      message: "The supplied Agent plan is not valid for execution. Regenerate the plan, then run it again."
    };
  }

  const messagePlan = suppliedPlan;
  const storedPlan = session.plans.get(message.planId);

  // A plan from this session was produced by the planner, but it is re-validated before any
  // provider call so a corrupted or edited plan can never reach the executor.
  if (storedPlan && !isExecutableGenerationPlan(storedPlan.plan)) {
    return {
      ok: false,
      code: "invalid_agent_plan",
      message: "The stored Agent plan is not valid for execution. Regenerate the plan, then run it again."
    };
  }

  if (messagePlan) {
    return {
      ok: true,
      storedPlan: {
        plan: messagePlan,
        selectedReferences: message.selectedReferences ?? storedPlan?.selectedReferences ?? selectedReferencesFromPlan(messagePlan)
      }
    };
  }

  if (!storedPlan) {
    return {
      ok: false,
      code: "unknown_agent_plan",
      message: "The requested Agent plan is not available. Regenerate the plan or execute it from the canvas node payload."
    };
  }

  return {
    ok: true,
    storedPlan: {
      ...storedPlan,
      selectedReferences: message.selectedReferences ?? storedPlan.selectedReferences
    }
  };
}

function selectedReferencesFromPlan(plan: GenerationPlan): StoredAgentGenerationPlan["selectedReferences"] {
  const selectedReferences = new Map<string, StoredAgentGenerationPlan["selectedReferences"][number]>();
  for (const job of plan.jobs) {
    for (const reference of job.references) {
      if (reference.kind !== "selected_canvas_image" || !reference.assetId) {
        continue;
      }
      selectedReferences.set(reference.assetId, {
        id: reference.assetId,
        assetId: reference.assetId,
        label: reference.label
      });
    }
  }

  return [...selectedReferences.values()];
}

function cancelActiveRun(
  session: AgentSocketSession,
  reason: string,
  requestedRunId?: string
): { runId?: string; alreadyCancelled: boolean; reason: string } {
  const activeRun = session.activeRun;
  if (!activeRun || (requestedRunId && requestedRunId !== activeRun.id)) {
    return {
      runId: requestedRunId ?? activeRun?.id,
      alreadyCancelled: true,
      reason
    };
  }

  const alreadyCancelled = activeRun.cancelled;
  if (!activeRun.cancelled) {
    activeRun.cancelled = true;
    activeRun.controller.abort(reason);
  }
  session.activeRun = undefined;
  session.conversationContext.pendingOutputsByRun.delete(activeRun.id);

  // The run no longer needs the two-hour active-run grace, so re-evaluate the cleanup timer.
  scheduleDisconnectedSessionCleanup(session);

  return {
    runId: activeRun.id,
    alreadyCancelled,
    reason
  };
}

function parseAgentClientMessage(data: WSMessageReceive): ParsedMessage | MessageParseError {
  if (typeof data !== "string") {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: "Agent WebSocket messages must be JSON text."
    };
  }

  let value: unknown;
  try {
    value = JSON.parse(data) as unknown;
  } catch {
    return {
      ok: false,
      code: "invalid_json",
      message: "Agent WebSocket message must be valid JSON."
    };
  }

  if (!isRecord(value) || typeof value.type !== "string" || !isAgentClientMessageType(value.type)) {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: `Agent WebSocket message type must be one of: ${CLIENT_MESSAGE_TYPES.join(", ")}.`
    };
  }

  if (value.requestId !== undefined && typeof value.requestId !== "string") {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: "Agent WebSocket requestId must be a string when provided."
    };
  }

  if (value.runId !== undefined && typeof value.runId !== "string") {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: "Agent WebSocket runId must be a string when provided."
    };
  }

  if (value.imageTextMode !== undefined && value.imageTextMode !== "layout" && value.imageTextMode !== "render") {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: 'Agent WebSocket imageTextMode must be "layout" or "render" when provided.'
    };
  }

  if (value.type === "user_message" && (typeof value.text !== "string" || !value.text.trim())) {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: "Agent WebSocket user_message requires a non-empty text string."
    };
  }

  if (
    (value.type === "user_message" || value.type === "execute_plan" || value.type === "retry_failed") &&
    value.selectedReferences !== undefined &&
    !isValidSelectedReferences(value.selectedReferences)
  ) {
    return {
      ok: false,
      code: "invalid_agent_message",
      message: "Agent WebSocket selectedReferences must be an array of objects with a string assetId."
    };
  }

  return {
    ok: true,
    value: value as unknown as AgentClientMessage
  };
}

function isValidSelectedReferences(value: unknown): boolean {
  return Array.isArray(value) && value.every((reference) => isRecord(reference) && typeof reference.assetId === "string");
}

function sendSessionError(
  session: AgentSocketSession,
  input: Omit<AgentErrorEvent, "type" | "timestamp">
): void {
  sendSessionEvent(session, {
    type: "error",
    timestamp: new Date().toISOString(),
    ...input
  });
}

function sendAgentToolCallEvent(
  session: AgentSocketSession,
  input: Omit<AgentToolCallEvent, "type" | "timestamp">
): void {
  const event: AgentToolCallEvent = {
    type: "tool_call",
    timestamp: new Date().toISOString(),
    ...input
  };
  sendSessionEvent(session, event);
}

function sendSessionEvent(session: AgentSocketSession, event: AgentServerEvent): void {
  const ws = session.ws;
  if (ws) {
    if (sendDirectEvent(ws, event)) {
      return;
    }
    detachAgentSocket(session, ws, "socket_send_failed");
  }

  if (event.type === "plan_updated" && event.plan?.id) {
    const existingIndex = session.pendingEvents.findIndex(
      (pending) => pending.type === "plan_updated" && pending.plan?.id === event.plan.id
    );
    if (existingIndex >= 0) {
      session.pendingEvents.splice(existingIndex, 1);
    }
  }
  session.pendingEvents.push(event);
  if (session.pendingEvents.length > AGENT_PENDING_EVENT_LIMIT) {
    session.pendingEvents.splice(0, session.pendingEvents.length - AGENT_PENDING_EVENT_LIMIT);
  }
}

function sendDirectEvent(ws: WSContext, event: AgentServerEvent): boolean {
  if (ws.readyState !== OPEN_READY_STATE) {
    return false;
  }

  try {
    ws.send(JSON.stringify(event));
    return true;
  } catch {
    return false;
  }
}

function isAgentClientMessageType(value: string): value is AgentClientMessageType {
  return (CLIENT_MESSAGE_TYPES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
