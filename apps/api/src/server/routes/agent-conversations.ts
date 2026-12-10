import type { Hono } from "hono";
import type { AgentConversationMessage, SaveAgentConversationRequest } from "../../domain/contracts.js";
import {
  AgentConversationConflictError,
  getAgentConversation,
  getAgentConversationSummaries,
  saveAgentConversation,
  type AgentConversationPageCursor
} from "../../domain/agent/conversation-store.js";
import { errorResponse, type ErrorResponseBody } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { encodeCursor, parsePaginationQuery } from "../http/pagination.js";

const AGENT_CONVERSATION_ROLES = new Set(["user", "assistant", "thinking", "system", "error", "question", "plan"]);
const AGENT_CONVERSATION_HISTORY_LIMIT = 20;
const AGENT_CONVERSATION_HISTORY_MAX_LIMIT = 100;

export function registerAgentConversationRoutes(app: Hono): void {
  app.get("/api/agent-conversations", (c) => {
    const parsed = parsePaginationQuery(
      {
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor")
      },
      {
        defaultLimit: AGENT_CONVERSATION_HISTORY_LIMIT,
        maxLimit: AGENT_CONVERSATION_HISTORY_MAX_LIMIT,
        errorCode: "invalid_agent_conversation_query"
      }
    );
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    const cursor = conversationCursorFromQuery(parsed.value.cursor);
    if (parsed.value.cursor && !cursor) {
      return c.json(errorResponse("invalid_agent_conversation_query", "cursor is invalid or expired."), 400);
    }

    const page = getAgentConversationSummaries({
      limit: parsed.value.limit,
      cursor
    });
    return c.json({
      conversations: page.conversations,
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
      hasMore: page.hasMore
    });
  });

  app.get("/api/agent-conversations/:id", (c) => {
    const conversation = getAgentConversation(c.req.param("id"));
    if (!conversation) {
      return c.json(errorResponse("not_found", "Agent conversation not found."), 404);
    }

    return c.json(conversation);
  });

  app.put("/api/agent-conversations/:id", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }

    const parsed = parseSaveAgentConversationPayload(payload.value);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json({ conversation: saveAgentConversation({ id: c.req.param("id"), ...parsed.value }) });
    } catch (error) {
      if (error instanceof AgentConversationConflictError) {
        return c.json(
          errorResponse(
            "agent_conversation_conflict",
            "The conversation was updated by another tab. Reload it before saving again."
          ),
          409,
          {
            "X-Agent-Conversation-Revision": String(error.currentRevision)
          }
        );
      }
      return c.json(errorResponse("invalid_agent_conversation", "Agent conversation could not be saved."), 400);
    }
  });
}

function conversationCursorFromQuery(input: Record<string, string> | undefined): AgentConversationPageCursor | undefined {
  if (!input) {
    return undefined;
  }

  const updatedAt = input.updatedAt?.trim();
  const id = input.id?.trim();
  if (!updatedAt || !id || id.length > 120) {
    return undefined;
  }

  return { updatedAt, id };
}

function parseSaveAgentConversationPayload(input: unknown):
  | {
      ok: true;
      value: SaveAgentConversationRequest;
    }
  | {
      ok: false;
      error: ErrorResponseBody;
    } {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "Agent conversation payload must be a JSON object.")
    };
  }

  if (input.title !== undefined && typeof input.title !== "string") {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "Agent conversation title must be a string.")
    };
  }

  if (!Array.isArray(input.messages)) {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "Agent conversation messages must be an array.")
    };
  }

  if (!input.messages.every(isAgentConversationMessageInput)) {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "Agent conversation messages are invalid.")
    };
  }

  if (input.trace !== undefined && !Array.isArray(input.trace)) {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "Agent conversation trace must be an array.")
    };
  }

  if (
    input.expectedRevision !== undefined &&
    (typeof input.expectedRevision !== "number" ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 0)
  ) {
    return {
      ok: false,
      error: errorResponse("invalid_agent_conversation", "expectedRevision must be a non-negative integer.")
    };
  }

  return {
    ok: true,
    value: {
      title: input.title,
      messages: input.messages as AgentConversationMessage[],
      trace: input.trace as SaveAgentConversationRequest["trace"],
      expectedRevision: input.expectedRevision as number | undefined
    }
  };
}

function isAgentConversationMessageInput(input: unknown): boolean {
  if (!isRecord(input)) {
    return false;
  }

  return (
    typeof input.id === "string" &&
    typeof input.role === "string" &&
    AGENT_CONVERSATION_ROLES.has(input.role) &&
    typeof input.content === "string" &&
    typeof input.timestamp === "string" &&
    (input.details === undefined || typeof input.details === "string") &&
    (input.runId === undefined || typeof input.runId === "string") &&
    (input.previews === undefined || Array.isArray(input.previews))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
