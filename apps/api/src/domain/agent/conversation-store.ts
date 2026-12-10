import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import {
  MAX_AGENT_SELECTED_REFERENCES,
  type AgentConversation,
  type AgentConversationContextSnapshot,
  type AgentConversationMessage,
  type AgentConversationMessageRole,
  type AgentConversationSummary,
  type AgentTraceDirection,
  type AgentTraceEntry,
  type AgentTracePhase,
  type GenerationPlan
} from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import { agentConversations } from "../../infrastructure/schema.js";

const AGENT_CONVERSATION_HISTORY_LIMIT = 20;
const AGENT_CONVERSATION_HISTORY_MAX_LIMIT = 100;
const MAX_AGENT_CONVERSATION_MESSAGES = 200;
const MAX_AGENT_CONVERSATION_TITLE_LENGTH = 120;
const MAX_AGENT_CONVERSATION_PREVIEW_LENGTH = 160;
const MAX_AGENT_TRACE_ENTRIES = 1000;
const MAX_AGENT_TRACE_STRING_LENGTH = 20_000;
const AGENT_CONVERSATION_ROLES: readonly AgentConversationMessageRole[] = [
  "user",
  "assistant",
  "thinking",
  "system",
  "error",
  "question",
  "plan"
];
const AGENT_TRACE_DIRECTIONS: readonly AgentTraceDirection[] = ["client", "server", "local"];
const AGENT_TRACE_PHASES: readonly AgentTracePhase[] = [
  "connection",
  "planning",
  "execution",
  "tool_call",
  "stream",
  "error",
  "system"
];

const emptyContext: AgentConversationContextSnapshot = {
  previousOutputs: []
};

export interface AgentConversationPageCursor {
  updatedAt: string;
  id: string;
}

export interface AgentConversationSummaryPage {
  conversations: AgentConversationSummary[];
  nextCursor: AgentConversationPageCursor | null;
  hasMore: boolean;
}

export class AgentConversationConflictError extends Error {
  readonly code = "agent_conversation_conflict";

  constructor(readonly currentRevision: number) {
    super("The conversation was updated by another tab. Reload it before saving again.");
  }
}

export function getAgentConversationSummaries(
  input: { limit?: number; cursor?: AgentConversationPageCursor } = {}
): AgentConversationSummaryPage {
  const limit = Math.min(
    AGENT_CONVERSATION_HISTORY_MAX_LIMIT,
    Math.max(1, Math.trunc(input.limit ?? AGENT_CONVERSATION_HISTORY_LIMIT))
  );
  let scanCursor = input.cursor;
  const conversations: AgentConversationSummary[] = [];
  let hasMore = false;

  // Zero-message rows are context-only conversations. Scan a bounded number of batches so a
  // page can still fill up without letting a large pile of empty rows stall the request.
  for (let pass = 0; pass < 5 && conversations.length < limit; pass += 1) {
    const rows = queryConversationSummaryRows(scanCursor, limit + 1);
    if (rows.length === 0) {
      hasMore = false;
      break;
    }

    const visibleRows: AgentConversationSummary[] = [];
    for (const row of rows) {
      const summary = toAgentConversationSummary(row);
      if (summary.messageCount > 0) {
        visibleRows.push(summary);
      }
    }

    const remaining = limit - conversations.length;
    if (visibleRows.length > remaining) {
      // The page filled in the middle of this batch. Keep the cursor on the last returned row
      // so the visible rows that did not fit are reachable on the next page.
      conversations.push(...visibleRows.slice(0, remaining));
      const lastReturned = conversations[conversations.length - 1];
      scanCursor = { updatedAt: lastReturned.updatedAt, id: lastReturned.id };
      hasMore = true;
      break;
    }

    conversations.push(...visibleRows);
    const lastScanned = rows[rows.length - 1];
    scanCursor = { updatedAt: lastScanned.updatedAt, id: lastScanned.id };
    const rowsRemainAfterBatch = rows.length > limit;
    hasMore = rowsRemainAfterBatch;

    if (conversations.length >= limit) {
      // The page is full. `rowsRemainAfterBatch` tells whether older rows exist after this batch.
      hasMore = rowsRemainAfterBatch;
      break;
    }
    if (!rowsRemainAfterBatch) {
      hasMore = false;
      break;
    }
  }

  return {
    conversations,
    nextCursor: hasMore ? scanCursor ?? null : null,
    hasMore
  };
}

function queryConversationSummaryRows(
  cursor: AgentConversationPageCursor | undefined,
  limit: number
): Array<{
  id: string;
  title: string;
  messagesJson: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}> {
  const cursorCondition = cursor
    ? or(
        lt(agentConversations.updatedAt, cursor.updatedAt),
        and(eq(agentConversations.updatedAt, cursor.updatedAt), lt(agentConversations.id, cursor.id))
      )
    : undefined;

  return db
    .select({
      id: agentConversations.id,
      title: agentConversations.title,
      messagesJson: agentConversations.messagesJson,
      revision: agentConversations.revision,
      createdAt: agentConversations.createdAt,
      updatedAt: agentConversations.updatedAt
    })
    .from(agentConversations)
    .where(cursorCondition)
    .orderBy(desc(agentConversations.updatedAt), desc(agentConversations.id))
    .limit(limit)
    .all();
}

export function getAgentConversation(conversationId: string): AgentConversation | undefined {
  const row = getAgentConversationRow(conversationId);
  return row ? toAgentConversation(row) : undefined;
}

export function getAgentConversationContext(conversationId: string | undefined): AgentConversationContextSnapshot | undefined {
  const id = normalizeConversationId(conversationId);
  if (!id) {
    return undefined;
  }

  const row = getAgentConversationRow(id);
  return row ? parseContext(row.contextJson) : undefined;
}

export function saveAgentConversation(input: {
  id: string;
  title?: string;
  messages: AgentConversationMessage[];
  trace?: AgentTraceEntry[];
  expectedRevision?: number;
}): AgentConversation {
  const id = normalizeConversationId(input.id);
  if (!id) {
    throw new Error("Agent conversation id is required.");
  }

  let existing = getAgentConversationRow(id);
  const createdAt = existing?.createdAt ?? nowIso();
  const updatedAt = nowIso();
  const messages = sanitizeMessages(input.messages);
  const existingTrace = existing ? parseConversationPayload(existing.messagesJson).trace : undefined;
  const trace = input.trace === undefined ? (existingTrace ?? []) : sanitizeTrace(input.trace);
  const title = normalizeTitle(input.title) ?? inferConversationTitle(messages) ?? existing?.title ?? "Agent conversation";
  const messagesJson = JSON.stringify({ messages, trace });

  if (!existing) {
    try {
      db.insert(agentConversations)
        .values({
          id,
          title,
          messagesJson,
          contextJson: JSON.stringify(emptyContext),
          revision: 1,
          createdAt,
          updatedAt
        })
        .run();

      return getAgentConversation(id) ?? {
        id,
        title,
        messages,
        trace,
        createdAt,
        updatedAt,
        revision: 1
      };
    } catch (error) {
      // A WebSocket context save can create the row concurrently. Fall through to the
      // conditional update instead of failing the first transcript save.
      existing = getAgentConversationRow(id);
      if (!existing) {
        throw error;
      }
    }
  }

  if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
    throw new AgentConversationConflictError(existing.revision);
  }

  const result = db
    .update(agentConversations)
    .set({
      title,
      messagesJson,
      updatedAt,
      revision: sql`${agentConversations.revision} + 1`
    })
    .where(
      and(
        eq(agentConversations.id, id),
        input.expectedRevision === undefined
          ? undefined
          : eq(agentConversations.revision, input.expectedRevision)
      )
    )
    .run();

  if (result.changes === 0) {
    const current = getAgentConversationRow(id);
    throw new AgentConversationConflictError(current?.revision ?? existing.revision);
  }

  return getAgentConversation(id) ?? {
    id,
    title,
    messages,
    trace,
    createdAt,
    updatedAt,
    revision: existing.revision + 1
  };
}

export function saveAgentConversationContext(
  conversationId: string | undefined,
  context: AgentConversationContextSnapshot | undefined
): void {
  const id = normalizeConversationId(conversationId);
  if (!id || !context) {
    return;
  }

  const createdAt = nowIso();
  const updatedAt = createdAt;
  const contextJson = JSON.stringify(sanitizeContext(context));

  // Context and transcript are written by different actors. An upsert keeps the transcript
  // untouched and avoids the old read-then-write race with a concurrent transcript save.
  db.insert(agentConversations)
    .values({
      id,
      title: "Agent conversation",
      messagesJson: "[]",
      contextJson,
      revision: 0,
      createdAt,
      updatedAt
    })
    .onConflictDoUpdate({
      target: agentConversations.id,
      set: {
        contextJson,
        updatedAt
      }
    })
    .run();
}

function getAgentConversationRow(conversationId: string): (typeof agentConversations.$inferSelect) | undefined {
  return db.select().from(agentConversations).where(eq(agentConversations.id, conversationId)).get();
}

function toAgentConversation(row: typeof agentConversations.$inferSelect): AgentConversation {
  const payload = parseConversationPayload(row.messagesJson);
  return {
    id: row.id,
    title: row.title,
    messages: payload.messages,
    trace: payload.trace,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision
  };
}

function toAgentConversationSummary(row: {
  id: string;
  title: string;
  messagesJson: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}): AgentConversationSummary {
  const messages = parseConversationPayload(row.messagesJson).messages;
  return {
    id: row.id,
    title: row.title,
    messageCount: messages.length,
    lastMessagePreview: lastMessagePreview(messages),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision
  };
}

function parseConversationPayload(messagesJson: string): { messages: AgentConversationMessage[]; trace?: AgentTraceEntry[] } {
  try {
    const parsed = JSON.parse(messagesJson) as unknown;
    if (Array.isArray(parsed)) {
      return {
        messages: sanitizeMessages(parsed)
      };
    }

    if (isRecord(parsed)) {
      const trace = sanitizeTrace(parsed.trace);
      return {
        messages: sanitizeMessages(parsed.messages),
        trace: trace.length > 0 ? trace : undefined
      };
    }

    return {
      messages: []
    };
  } catch {
    return {
      messages: []
    };
  }
}

function parseContext(contextJson: string): AgentConversationContextSnapshot {
  try {
    return sanitizeContext(JSON.parse(contextJson) as unknown);
  } catch {
    return { ...emptyContext };
  }
}

function sanitizeMessages(input: unknown): AgentConversationMessage[] {
  if (!Array.isArray(input)) {
    return [];
  }

  // Messages are stored oldest first, so keep the newest ones when the conversation is too long.
  return keepLatest(input, MAX_AGENT_CONVERSATION_MESSAGES, sanitizeMessage);
}

function sanitizeTrace(input: unknown): AgentTraceEntry[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return keepLatest(input, MAX_AGENT_TRACE_ENTRIES, sanitizeTraceEntry);
}

function keepLatest<T>(entries: unknown[], limit: number, sanitizeEntry: (entry: unknown) => T | undefined): T[] {
  const kept: T[] = [];
  for (let index = entries.length - 1; index >= 0 && kept.length < limit; index -= 1) {
    const normalized = sanitizeEntry(entries[index]);
    if (normalized) {
      kept.push(normalized);
    }
  }

  return kept.reverse();
}

function sanitizeTraceEntry(input: unknown): AgentTraceEntry | undefined {
  if (!isRecord(input)) {
    return undefined;
  }

  const id = stringValue(input.id);
  const timestamp = stringValue(input.timestamp);
  const direction = isTraceDirection(input.direction) ? input.direction : undefined;
  const phase = isTracePhase(input.phase) ? input.phase : undefined;
  const eventType = stringValue(input.eventType);
  const label = stringValue(input.label);
  if (!id || !timestamp || !direction || !phase || !eventType || !label) {
    return undefined;
  }

  const durationMs = typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
    ? Math.round(input.durationMs)
    : undefined;

  return {
    id,
    timestamp,
    direction,
    phase,
    eventType,
    label: truncate(label, MAX_AGENT_TRACE_STRING_LENGTH),
    requestId: stringValue(input.requestId),
    runId: stringValue(input.runId),
    toolName: stringValue(input.toolName),
    status: stringValue(input.status),
    durationMs,
    summary: input.summary ? truncate(String(input.summary), MAX_AGENT_TRACE_STRING_LENGTH) : undefined,
    payload: sanitizeTracePayload(input.payload, 0)
  };
}

function sanitizeTracePayload(input: unknown, depth: number): unknown {
  if (input === undefined) {
    return undefined;
  }

  if (input === null || typeof input === "number" || typeof input === "boolean") {
    return input;
  }

  if (typeof input === "string") {
    return truncate(input, MAX_AGENT_TRACE_STRING_LENGTH);
  }

  if (depth >= 8) {
    return "[truncated]";
  }

  if (Array.isArray(input)) {
    return input.slice(0, 100).map((item) => sanitizeTracePayload(item, depth + 1));
  }

  if (!isRecord(input)) {
    return undefined;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input).slice(0, 100)) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey === "dataurl" ||
      normalizedKey === "bytes" ||
      normalizedKey.includes("apikey") ||
      normalizedKey.includes("secret") ||
      normalizedKey.includes("token") ||
      normalizedKey === "authorization"
    ) {
      sanitized[key] = "[redacted]";
      continue;
    }

    sanitized[key] = sanitizeTracePayload(value, depth + 1);
  }

  return sanitized;
}

function sanitizeMessage(input: unknown): AgentConversationMessage | undefined {
  if (!isRecord(input) || !isAgentConversationRole(input.role) || typeof input.content !== "string") {
    return undefined;
  }

  const id = stringValue(input.id);
  const timestamp = stringValue(input.timestamp);
  if (!id || !timestamp) {
    return undefined;
  }

  const details = stringValue(input.details);
  const runId = stringValue(input.runId);
  const previews = sanitizeAssetPreviews(input.previews);
  const plan = stripPersistentDataUrls(input.plan);
  return {
    id,
    role: input.role,
    content: input.content,
    details,
    timestamp,
    runId,
    plan,
    previews
  };
}

function sanitizeAssetPreviews(input: unknown): AgentConversationMessage["previews"] {
  if (!Array.isArray(input)) {
    return undefined;
  }

  const previews = input.flatMap((preview) => {
    if (!isRecord(preview)) {
      return [];
    }

    const id = stringValue(preview.id);
    const assetId = stringValue(preview.assetId);
    const jobId = stringValue(preview.jobId);
    const url = stringValue(preview.url);
    if (!id || !assetId || !jobId || !url) {
      return [];
    }

    return [
      {
        id,
        assetId,
        jobId,
        outputId: stringValue(preview.outputId),
        planId: stringValue(preview.planId),
        shapeId: stringValue(preview.shapeId),
        url
      }
    ];
  });

  return previews.length > 0 ? previews : undefined;
}

function sanitizeContext(input: unknown): AgentConversationContextSnapshot {
  if (!isRecord(input)) {
    return { ...emptyContext };
  }

  const previousUserText = stringValue(input.previousUserText);
  const pendingUserText = stringValue(input.pendingUserText);
  return {
    previousUserText,
    pendingUserText,
    previousPlan: isRecord(input.previousPlan) ? (stripPersistentDataUrls(input.previousPlan) as GenerationPlan) : undefined,
    previousOutputs: sanitizeConversationOutputs(input.previousOutputs)
  };
}

function sanitizeConversationOutputs(input: unknown): AgentConversationContextSnapshot["previousOutputs"] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input.slice(0, MAX_AGENT_SELECTED_REFERENCES).flatMap((output) => {
    if (!isRecord(output)) {
      return [];
    }

    const index = positiveIntegerValue(output.index);
    const assetId = stringValue(output.assetId);
    if (!index || !assetId) {
      return [];
    }

    return [
      {
        index,
        assetId,
        label: stringValue(output.label),
        width: positiveIntegerValue(output.width),
        height: positiveIntegerValue(output.height),
        mimeType: stringValue(output.mimeType),
        planId: stringValue(output.planId),
        jobId: stringValue(output.jobId),
        outputId: stringValue(output.outputId)
      }
    ];
  });
}

function stripPersistentDataUrls(input: unknown): unknown {
  if (Array.isArray(input)) {
    return input.map(stripPersistentDataUrls);
  }

  if (!isRecord(input)) {
    return input;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "dataUrl") {
      continue;
    }
    sanitized[key] = stripPersistentDataUrls(value);
  }

  return sanitized;
}

function inferConversationTitle(messages: AgentConversationMessage[]): string | undefined {
  const firstUserMessage = messages.find((message) => message.role === "user" && message.content.trim());
  return normalizeTitle(firstUserMessage?.content);
}

function lastMessagePreview(messages: AgentConversationMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index]?.content.trim();
    if (content) {
      return truncate(content, MAX_AGENT_CONVERSATION_PREVIEW_LENGTH);
    }
  }

  return undefined;
}

function normalizeTitle(value: string | undefined): string | undefined {
  const title = value?.trim().replace(/\s+/gu, " ");
  return title ? truncate(title, MAX_AGENT_CONVERSATION_TITLE_LENGTH) : undefined;
}

function normalizeConversationId(value: string | undefined): string | undefined {
  const id = value?.trim();
  return id && /^[a-zA-Z0-9:_-]{1,120}$/u.test(id) ? id : undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}...` : value;
}

function isAgentConversationRole(value: unknown): value is AgentConversationMessageRole {
  return typeof value === "string" && (AGENT_CONVERSATION_ROLES as readonly string[]).includes(value);
}

function isTraceDirection(value: unknown): value is AgentTraceDirection {
  return typeof value === "string" && (AGENT_TRACE_DIRECTIONS as readonly string[]).includes(value);
}

function isTracePhase(value: unknown): value is AgentTracePhase {
  return typeof value === "string" && (AGENT_TRACE_PHASES as readonly string[]).includes(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveIntegerValue(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== "string" || !/^\d+$/u.test(value.trim())) {
    return undefined;
  }

  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
