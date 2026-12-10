import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { closeAllAgentSessions } from "./domain/agent/websocket-session.js";
import { closeDatabase } from "./infrastructure/database.js";
import { closeGenerationTaskManager } from "./domain/generation/generation-tasks.js";
import { serverConfig } from "./infrastructure/runtime.js";
import { agentWebSocketServer, app } from "./server/app.js";

export { agentWebSocketServer, app } from "./server/app.js";

function isMainModule(): boolean {
  const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
  return entryUrl === import.meta.url;
}

if (isMainModule()) {
  const server = serve(
    {
      fetch: app.fetch,
      websocket: { server: agentWebSocketServer },
      hostname: serverConfig.host,
      port: serverConfig.port
    },
    (info) => {
      console.log(`API listening at http://${info.address}:${info.port}`);
    }
  );

  let isShuttingDown = false;
  let isDatabaseClosed = false;
  const httpServer = server as typeof server & {
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  const closeDatabaseOnce = (): void => {
    if (!isDatabaseClosed) {
      isDatabaseClosed = true;
      closeDatabase();
    }
  };
  const shutdown = (): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    // Stop accepting work, then give background tasks a short window to observe the abort before
    // the database closes. Closing SQLite first can turn graceful shutdown into failed saves.
    closeAllAgentSessions("server_shutdown");
    agentWebSocketServer.close();
    const serverClosed = new Promise<void>((resolveClose) => {
      httpServer.close(() => resolveClose());
    });
    httpServer.closeIdleConnections?.();
    // Close the database only after HTTP handlers and background tasks have had a chance to
    // finish; the timeout is a hard upper bound for a stuck socket/provider call.
    void Promise.all([serverClosed, closeGenerationTaskManager()]).finally(() => {
      httpServer.closeAllConnections?.();
      closeDatabaseOnce();
    });
    setTimeout(() => {
      httpServer.closeAllConnections?.();
      closeDatabaseOnce();
    }, 8_000).unref();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
