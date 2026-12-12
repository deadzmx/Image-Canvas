import type { Hono } from "hono";
import { getPromptPool } from "../../domain/prompt-pool/prompt-pool.js";

export function registerPromptPoolRoutes(app: Hono): void {
  app.get("/api/pool", async (c) => {
    const pool = await getPromptPool();
    c.header("Cache-Control", "public, max-age=300, stale-while-revalidate=86400");
    return c.json(pool);
  });
}
