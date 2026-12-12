import { relative } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { WebSocketServer } from "ws";
import { runtimePaths } from "../infrastructure/runtime.js";
import { errorResponse } from "./http/errors.js";
import { originGuard } from "./http/origin.js";
import { registerAgentConfigRoutes } from "./routes/agent-config.js";
import { registerAgentConversationRoutes } from "./routes/agent-conversations.js";
import { registerAgentSkillRoutes } from "./routes/agent-skills.js";
import { registerAgentWebSocketRoutes } from "./routes/agent-ws.js";
import { registerAssetRoutes } from "./routes/assets.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCoreRoutes } from "./routes/core.js";
import { registerGalleryRoutes } from "./routes/gallery.js";
import { registerImageRoutes } from "./routes/images.js";
import { registerProjectRoutes } from "./routes/project.js";
import { registerPromptFavoriteRoutes } from "./routes/prompt-favorites.js";
import { registerPromptPoolRoutes } from "./routes/prompt-pool.js";
import { registerProviderConfigRoutes } from "./routes/provider-config.js";
import { registerStorageRoutes } from "./routes/storage.js";

export const agentWebSocketServer = new WebSocketServer({
  noServer: true,
  // Client references are bounded and normally use asset ids; this keeps accidental large
  // payloads from exhausting the connection while still comfortably above the client budget.
  maxPayload: 64 * 1024 * 1024
});
export const app = createApp();

export function createApp(): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    console.error(error);
    return c.json(errorResponse("internal_error", "Internal server error."), 500);
  });

  app.use("*", originGuard);
  app.use("*", async (c, next) => {
    await next();
    if (c.res.status === 200 && c.req.path.startsWith("/assets/")) {
      c.header("Cache-Control", "public, max-age=31536000, immutable");
    }
  });
  app.use("*", compress());

  registerCoreRoutes(app);
  registerAuthRoutes(app);
  registerProviderConfigRoutes(app);
  registerAgentConfigRoutes(app);
  registerAgentConversationRoutes(app);
  registerAgentSkillRoutes(app);
  registerProjectRoutes(app);
  registerGalleryRoutes(app);
  registerPromptPoolRoutes(app);
  registerPromptFavoriteRoutes(app);
  registerStorageRoutes(app);
  registerAssetRoutes(app);
  registerImageRoutes(app);
  registerAgentWebSocketRoutes(app);

  const webDistRoot = relative(process.cwd(), runtimePaths.webDistDir) || ".";

  app.get("/api/*", (c) => c.json(errorResponse("not_found", "Not found."), 404));

  app.get("*", serveStatic({ root: webDistRoot }));
  app.get(
    "*",
    serveStatic({
      root: webDistRoot,
      path: "index.html",
      onNotFound: () => {
        console.error(`Built web bundle not found at ${runtimePaths.webDistDir}. Run pnpm build before pnpm start.`);
      }
    })
  );

  return app;
}
