import { upgradeWebSocket } from "@hono/node-server";
import type { Hono } from "hono";
import { cancelAgentRunById, createAgentWebSocketEvents } from "../../domain/agent/websocket-session.js";
import { errorResponse } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { strictOriginGuard } from "../http/origin.js";

export function registerAgentWebSocketRoutes(app: Hono): void {
  app.post("/api/agent/cancel", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }

    const runId =
      payload.value && typeof payload.value === "object" && !Array.isArray(payload.value)
        ? (payload.value as { runId?: unknown }).runId
        : undefined;
    if (typeof runId !== "string" || runId.trim().length === 0) {
      return c.json(errorResponse("invalid_agent_run_id", "Agent cancel requires runId."), 400);
    }

    return c.json(cancelAgentRunById(runId.trim()));
  });

  // The upgrade handshake is a GET request, so it bypasses the global safe-method exemption.
  // Returning a response here makes @hono/node-server reject the upgrade without a connection.
  app.use("/api/agent/ws", strictOriginGuard);

  app.get(
    "/api/agent/ws",
    upgradeWebSocket((c) => createAgentWebSocketEvents(c.req.query("connectionId"), c.req.query("runId"), c.req.query("conversationId")), {
      onError(error) {
        console.error("Agent WebSocket error.", error);
      }
    })
  );
}
