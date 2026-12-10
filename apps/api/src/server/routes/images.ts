import type { Hono } from "hono";
import { readStoredAsset, UserFacingAssetError } from "../../domain/generation/image-generation.js";
import {
  cancelGenerationTask,
  initializeGenerationTaskManager,
  readGenerationTaskRecord,
  registerPendingEditRequest,
  startReferenceImageGenerationTask,
  startTextToImageGenerationTask,
  unregisterPendingEditRequest
} from "../../domain/generation/generation-tasks.js";
import { ProviderError } from "../../infrastructure/providers/image-provider.js";
import { resolveEditMask } from "../http/edit-mask.js";
import { isAbortError } from "../../domain/generation/image-generation.js";
import { errorResponse, providerErrorJson } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { parseEditPayload, parseGeneratePayload } from "../http/validation.js";

export function registerImageRoutes(app: Hono): void {
  initializeGenerationTaskManager();

  app.post("/api/images/generate", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }

    const parsed = parseGeneratePayload(payload.value);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json({ record: startTextToImageGenerationTask(parsed.value) });
    } catch (error) {
      if (error instanceof ProviderError) {
        return providerErrorJson(c, error);
      }

      throw error;
    }
  });

  app.post("/api/images/edit", async (c) => {
    // Register before reading the (potentially large) body so a cancel during upload can stop
    // the request before any mask/reference asset work starts.
    const headerRequestId = c.req.header("x-client-request-id")?.trim();
    const prepController = new AbortController();
    if (headerRequestId) {
      registerPendingEditRequest(headerRequestId, prepController);
    }

    let clientRequestId = headerRequestId;
    try {
      const payload = await readJson(c.req.raw);
      if (!payload.ok) {
        return c.json(payload.error, payload.status ?? 400);
      }

      const parsed = parseEditPayload(payload.value);
      if (!parsed.ok) {
        return c.json(parsed.error, 400);
      }

      const bodyRequestId = parsed.value.clientRequestId?.trim();
      if (bodyRequestId && bodyRequestId !== clientRequestId) {
        clientRequestId = bodyRequestId;
        registerPendingEditRequest(bodyRequestId, prepController);
      }
      if (prepController.signal.aborted) {
        return c.json(errorResponse("generation_cancelled", "Generation was cancelled."), 400);
      }

      // Decoding the mask and the masked reference image needs sharp, so this runs after parsing.
      const resolved = await resolveEditMask(parsed.value, prepController.signal);
      if (!resolved.ok) {
        return c.json(resolved.error, 400);
      }

      return c.json({ record: await startReferenceImageGenerationTask(resolved.value, prepController.signal) });
    } catch (error) {
      if (isAbortError(error)) {
        return c.json(errorResponse("generation_cancelled", "Generation was cancelled."), 400);
      }

      if (error instanceof ProviderError) {
        return providerErrorJson(c, error);
      }

      if (error instanceof UserFacingAssetError) {
        return c.json(errorResponse("invalid_reference_image", error.message), 400);
      }

      throw error;
    } finally {
      if (clientRequestId) {
        unregisterPendingEditRequest(clientRequestId, prepController);
      }
      if (headerRequestId && headerRequestId !== clientRequestId) {
        unregisterPendingEditRequest(headerRequestId, prepController);
      }
    }
  });

  app.get("/api/generations/:id/mask", async (c) => {
    const generationId = c.req.param("id").trim();
    const record = generationId ? readGenerationTaskRecord(generationId) : undefined;
    if (!record?.maskAssetId) {
      return c.json(errorResponse("mask_not_found", "找不到该记录的遮罩。"), 404);
    }

    const asset = await readStoredAsset(record.maskAssetId);
    if (!asset) {
      return c.json(errorResponse("mask_not_found", "找不到该记录的遮罩。"), 404);
    }

    return c.json({
      maskDataUrl: `data:${asset.file.mimeType};base64,${asset.bytes.toString("base64")}`
    });
  });

  app.get("/api/generations/:id", (c) => {
    const generationId = c.req.param("id").trim();
    const record = generationId ? readGenerationTaskRecord(generationId) : undefined;
    if (!record) {
      return c.json(errorResponse("not_found", "Generation record not found."), 404);
    }

    return c.json({ record });
  });

  app.post("/api/generations/:id/cancel", (c) => {
    const generationId = c.req.param("id").trim();
    const record = generationId ? cancelGenerationTask(generationId) : undefined;
    if (!record) {
      return c.json(errorResponse("not_found", "Generation record not found."), 404);
    }

    return c.json({ record });
  });
}
