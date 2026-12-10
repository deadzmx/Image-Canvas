import { access } from "node:fs/promises";
import type { Hono } from "hono";
import type {
  GalleryAssetDeleteRequest,
  GalleryBatchDeleteRequest,
  GalleryBatchMetaRequest,
  GalleryCollectionCreateRequest,
  GalleryCollectionItemsRequest,
  GalleryExportRequest,
  GalleryRestoreRequest,
  UpdateGalleryItemMetaRequest
} from "../../domain/contracts.js";
import { createZipStream, prepareZipFiles, ZipExportTooLargeError, type ZipFileInput } from "../../domain/assets/zip.js";
import { getStoredAssetFile, readStoredAsset } from "../../domain/generation/image-generation.js";
import {
  createGalleryCollection,
  deleteGalleryCollection,
  deleteGalleryOutput,
  deleteGalleryOutputs,
  deleteGalleryOutputsByAssetIds,
  emptyGalleryTrash,
  getGalleryCollections,
  getGalleryExportAssets,
  getGalleryImages,
  getGalleryTags,
  GalleryBatchTooLargeError,
  GalleryCollectionConflictError,
  GalleryCollectionNotFoundError,
  GalleryInvalidCollectionNameError,
  GalleryItemNotFoundError,
  MAX_GALLERY_BATCH_IDS,
  permanentlyDeleteGalleryOutputs,
  restoreGalleryOutputs,
  trashGalleryOutputs,
  updateGalleryCollectionItems,
  updateGalleryItemMeta,
  updateGalleryItemsMeta,
  type GalleryExportAsset,
  type GalleryListFilters,
  type GalleryPageCursor,
  type GallerySortOrder
} from "../../domain/project/project-store.js";
import { downloadFileName, errorResponse } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { encodeCursor, parsePaginationQuery } from "../http/pagination.js";

export function registerGalleryRoutes(app: Hono): void {
  app.get("/api/gallery", (c) => {
    const parsed = parsePaginationQuery(
      {
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor")
      },
      {
        defaultLimit: 24,
        maxLimit: 100,
        errorCode: "invalid_gallery_query"
      }
    );
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    const cursor = galleryCursorFromQuery(parsed.value.cursor);
    if (parsed.value.cursor && !cursor) {
      return c.json(errorResponse("invalid_gallery_query", "cursor is invalid or expired."), 400);
    }
    const searchQuery = c.req.query("q")?.trim();
    if (searchQuery && searchQuery.length > 200) {
      return c.json(errorResponse("invalid_gallery_query", "q must be at most 200 characters."), 400);
    }
    const filters = galleryFiltersFromQuery(c.req.query());
    if (!filters.ok) {
      return c.json(errorResponse("invalid_gallery_query", filters.message), 400);
    }

    const page = getGalleryImages({
      limit: parsed.value.limit,
      cursor,
      q: searchQuery || undefined,
      filters: filters.value
    });
    return c.json({
      items: page.items,
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
      hasMore: page.hasMore,
      total: page.total
    });
  });

  app.get("/api/gallery/tags", (c) => c.json({ tags: getGalleryTags() }));

  app.get("/api/gallery/collections", (c) => c.json({ collections: getGalleryCollections() }));

  app.post("/api/gallery/collections", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }
    const parsed = parseGalleryCollectionPayload(payload.value);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }

    try {
      return c.json({ collection: createGalleryCollection(parsed.name) }, 201);
    } catch (error) {
      if (error instanceof GalleryCollectionConflictError) {
        return c.json(errorResponse(error.code, "A Gallery collection with this name already exists."), 409);
      }
      if (error instanceof GalleryInvalidCollectionNameError) {
        return c.json(errorResponse(error.code, "Gallery collection name is invalid."), 400);
      }
      throw error;
    }
  });

  app.delete("/api/gallery/collections/:collectionId", (c) => {
    const deleted = deleteGalleryCollection(c.req.param("collectionId"));
    if (!deleted) {
      return c.json(errorResponse("not_found", "Gallery collection not found."), 404);
    }
    return c.json({ ok: true });
  });

  app.put("/api/gallery/collections/:collectionId/items", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }
    const parsed = parseGalleryCollectionItemsPayload(payload.value);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }

    try {
      const changed = updateGalleryCollectionItems(c.req.param("collectionId"), parsed.outputIds, parsed.action);
      return c.json({ ok: true, changed });
    } catch (error) {
      if (error instanceof GalleryCollectionNotFoundError) {
        return c.json(errorResponse(error.code, "Gallery collection not found."), 404);
      }
      return galleryBatchTooLargeJson(error);
    }
  });

  app.post("/api/gallery/restore", async (c) => {
    const parsed = await parseGalleryOutputIdsRequest(c.req.raw, {
      emptyCode: "gallery_restore_empty",
      emptyMessage: "Gallery restore requires at least one image.",
      invalidMessage: "Gallery restore requires outputIds."
    });
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }
    const restoredOutputIds = restoreGalleryOutputs(parsed.outputIds);
    return c.json({ ok: true, restoredOutputIds });
  });

  app.put("/api/gallery/batch/meta", async (c) => {
    const parsed = await parseGalleryBatchMetaRequest(c.req.raw);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }
    try {
      const updatedOutputIds = updateGalleryItemsMeta(parsed.value);
      return c.json({ ok: true, updatedOutputIds });
    } catch (error) {
      return galleryBatchTooLargeJson(error);
    }
  });

  app.put("/api/gallery/:outputId/meta", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, payload.status ?? 400);
    }
    const parsed = parseUpdateGalleryItemMetaPayload(payload.value);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }
    try {
      return c.json({ item: updateGalleryItemMeta(c.req.param("outputId"), parsed.value) });
    } catch (error) {
      if (error instanceof GalleryItemNotFoundError) {
        return c.json(errorResponse(error.code, "Gallery image not found."), 404);
      }
      throw error;
    }
  });

  app.post("/api/gallery/:outputId/restore", (c) => {
    const restoredOutputIds = restoreGalleryOutputs([c.req.param("outputId")]);
    if (restoredOutputIds.length === 0) {
      return c.json(errorResponse("not_found", "Gallery image is not in the trash."), 404);
    }
    return c.json({ ok: true, restoredOutputIds });
  });

  app.post("/api/gallery/export", async (c) => {
    const parsed = await parseGalleryExportRequest(c.req.raw);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }

    let exportAssets: GalleryExportAsset[];
    try {
      exportAssets = getGalleryExportAssets(parsed.outputIds);
    } catch (error) {
      return galleryBatchTooLargeJson(error);
    }

    if (exportAssets.length !== parsed.outputIds.length) {
      return c.json(errorResponse("gallery_export_not_found", "One or more Gallery images were not found."), 404);
    }

    const zipInputs: ZipFileInput[] = [];
    for (const [index, exportAsset] of exportAssets.entries()) {
      // Materialize a cloud-only asset into the local cache before the ZIP stream starts.
      // getStoredAssetFile only proves the DB row exists, so stat the path before trusting it.
      let file = getStoredAssetFile(exportAsset.assetId);
      if (file) {
        try {
          await access(file.filePath);
        } catch {
          file = undefined;
        }
      }
      if (!file) {
        const materialized = await readStoredAsset(exportAsset.assetId);
        file = materialized ? getStoredAssetFile(exportAsset.assetId) : undefined;
        if (file) {
          try {
            await access(file.filePath);
          } catch {
            file = undefined;
          }
        }
      }
      if (!file) {
        return c.json(errorResponse("gallery_export_asset_unavailable", "One or more Gallery assets are unavailable."), 404);
      }

      zipInputs.push({
        filePath: file.filePath,
        name: `${String(index + 1).padStart(3, "0")}-${downloadFileName(file.fileName)}`
      });
    }

    try {
      const zipFiles = await prepareZipFiles(zipInputs);
      return new Response(createZipStream(zipFiles), {
        status: 200,
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Disposition": `attachment; filename="${galleryExportFileName()}"`,
          "Content-Type": "application/zip"
        }
      });
    } catch (error) {
      if (error instanceof ZipExportTooLargeError) {
        return c.json(errorResponse("gallery_export_too_large", "Gallery export is too large for ZIP32."), 400);
      }
      return c.json(errorResponse("gallery_export_asset_unavailable", "One or more Gallery assets are unavailable."), 404);
    }
  });

  app.delete("/api/gallery/batch", async (c) => {
    const parsed = await parseGalleryOutputIdsRequest(c.req.raw, {
      emptyCode: "gallery_delete_empty",
      emptyMessage: "Gallery delete requires at least one image.",
      invalidMessage: "Gallery delete requires outputIds."
    });
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }

    // Output ids are deleted one by one, so this route is not bound by the SQL parameter limit.
    const permanent = parsed.permanent === true;
    let deletedOutputIds: string[];
    try {
      deletedOutputIds = permanent
        ? permanentlyDeleteGalleryOutputs(parsed.outputIds)
        : trashGalleryOutputs(parsed.outputIds);
    } catch (error) {
      return galleryBatchTooLargeJson(error);
    }

    if (deletedOutputIds.length === 0) {
      return c.json(errorResponse("not_found", "Gallery image records not found."), 404);
    }

    return c.json({
      ok: true,
      deletedOutputIds,
      permanent
    });
  });

  app.delete("/api/gallery/assets", async (c) => {
    const parsed = await parseGalleryAssetIdsRequest(c.req.raw);
    if (!parsed.ok) {
      return c.json(errorResponse(parsed.code, parsed.message), 400);
    }

    let deletedOutputIds: string[];
    try {
      deletedOutputIds = deleteGalleryOutputsByAssetIds(parsed.assetIds);
    } catch (error) {
      return galleryBatchTooLargeJson(error);
    }

    return c.json({
      ok: true,
      deletedOutputIds
    });
  });

  app.delete("/api/gallery/trash", (c) => {
    const deletedCount = emptyGalleryTrash();
    return c.json({ ok: true, deletedCount });
  });

  app.delete("/api/gallery/:outputId", (c) => {
    const outputId = c.req.param("outputId");
    if (c.req.query("permanent") === "1") {
      const deleted = deleteGalleryOutput(outputId);
      if (!deleted) {
        return c.json(errorResponse("not_found", "Gallery image record not found."), 404);
      }
      return c.json({ ok: true, permanent: true });
    }

    let trashedOutputIds: string[];
    try {
      trashedOutputIds = trashGalleryOutputs([outputId]);
    } catch (error) {
      return galleryBatchTooLargeJson(error);
    }
    if (trashedOutputIds.length === 0) {
      return c.json(errorResponse("not_found", "Gallery image record not found."), 404);
    }

    return c.json({ ok: true, permanent: false });
  });
}

function galleryBatchTooLargeJson(error: unknown): Response {
  if (!(error instanceof GalleryBatchTooLargeError)) {
    throw error;
  }

  return Response.json(errorResponse(error.code, error.message), { status: 400 });
}

type GalleryOutputIdsParseResult =
  | {
      ok: true;
      outputIds: string[];
      permanent?: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

type GalleryAssetIdsParseResult =
  | {
      ok: true;
      assetIds: string[];
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

async function parseGalleryExportRequest(request: Request): Promise<GalleryOutputIdsParseResult> {
  return parseGalleryOutputIdsRequest(request, {
    emptyCode: "gallery_export_empty",
    emptyMessage: "Gallery export requires at least one image.",
    invalidMessage: "Gallery export requires outputIds."
  });
}

async function parseGalleryAssetIdsRequest(request: Request): Promise<GalleryAssetIdsParseResult> {
  const payload = await readJson(request);
  if (!payload.ok) {
    return {
      ok: false,
      code: payload.error.error.code,
      message: payload.error.error.message
    };
  }

  const body = payload.value;
  if (!isRecord(body) || !Array.isArray(body.assetIds)) {
    return {
      ok: false,
      code: "invalid_gallery_asset_delete_request",
      message: "Gallery asset delete requires assetIds."
    };
  }

  const assetIdsRequest: GalleryAssetDeleteRequest = {
    assetIds: body.assetIds.filter((assetId): assetId is string => typeof assetId === "string")
  };
  const assetIds = normalizeIds(assetIdsRequest.assetIds);
  if (assetIds.length === 0) {
    return {
      ok: false,
      code: "gallery_asset_delete_empty",
      message: "Gallery asset delete requires at least one asset."
    };
  }
  if (assetIds.length > MAX_GALLERY_BATCH_IDS) {
    return {
      ok: false,
      code: "gallery_batch_too_large",
      message: `Gallery actions support at most ${MAX_GALLERY_BATCH_IDS} images per request.`
    };
  }

  return {
    ok: true,
    assetIds
  };
}

async function parseGalleryOutputIdsRequest(
  request: Request,
  messages: { emptyCode: string; emptyMessage: string; invalidMessage: string }
): Promise<GalleryOutputIdsParseResult> {
  const payload = await readJson(request);
  if (!payload.ok) {
    return {
      ok: false,
      code: payload.error.error.code,
      message: payload.error.error.message
    };
  }

  const body = payload.value;
  if (!isRecord(body) || !Array.isArray(body.outputIds)) {
    return {
      ok: false,
      code: "invalid_gallery_export_request",
      message: messages.invalidMessage
    };
  }
  if (body.permanent !== undefined && typeof body.permanent !== "boolean") {
    return {
      ok: false,
      code: "invalid_gallery_delete_request",
      message: "permanent must be a boolean."
    };
  }

  const outputIdsRequest: GalleryExportRequest | GalleryBatchDeleteRequest = {
    outputIds: body.outputIds.filter((outputId): outputId is string => typeof outputId === "string"),
    ...(typeof body.permanent === "boolean" ? { permanent: body.permanent } : {})
  };
  const outputIds = normalizeIds(outputIdsRequest.outputIds);
  if (outputIds.length === 0) {
    return {
      ok: false,
      code: messages.emptyCode,
      message: messages.emptyMessage
    };
  }
  if (outputIds.length > MAX_GALLERY_BATCH_IDS) {
    return {
      ok: false,
      code: "gallery_batch_too_large",
      message: `Gallery actions support at most ${MAX_GALLERY_BATCH_IDS} images per request.`
    };
  }

  return {
    ok: true,
    outputIds,
    permanent: body.permanent === true
  };
}

function galleryFiltersFromQuery(
  input: Record<string, string>
): { ok: true; value: GalleryListFilters } | { ok: false; message: string } {
  const favorite = parseGalleryBooleanQuery(input.favorite, "favorite");
  if (!favorite.ok) {
    return favorite;
  }
  const trash = parseGalleryBooleanQuery(input.trash, "trash");
  if (!trash.ok) {
    return trash;
  }

  const tag = input.tag?.trim();
  if (tag && tag.length > 40) {
    return { ok: false, message: "tag must be at most 40 characters." };
  }
  const collectionId = input.collection?.trim();
  if (collectionId && collectionId.length > 120) {
    return { ok: false, message: "collection must be at most 120 characters." };
  }

  const mode = input.mode?.trim();
  if (mode && (mode !== "generate" && mode !== "edit")) {
    return { ok: false, message: "mode must be generate or edit." };
  }
  const rawFormat = input.format?.trim().toLowerCase();
  const outputFormat = rawFormat === "jpg" ? "jpeg" : rawFormat;
  if (outputFormat && (outputFormat !== "png" && outputFormat !== "jpeg" && outputFormat !== "webp")) {
    return { ok: false, message: "format must be png, jpeg, jpg, or webp." };
  }
  const sort = input.sort?.trim();
  if (sort && sort !== "newest" && sort !== "oldest") {
    return { ok: false, message: "sort must be newest or oldest." };
  }

  const from = parseGalleryDateQuery(input.from, "from");
  if (!from.ok) {
    return from;
  }
  const to = parseGalleryDateQuery(input.to, "to");
  if (!to.ok) {
    return to;
  }

  return {
    ok: true,
    value: {
      favorite: favorite.value || undefined,
      tag: tag || undefined,
      collectionId: collectionId || undefined,
      mode: mode === "generate" || mode === "edit" ? mode : undefined,
      outputFormat: outputFormat === "png" || outputFormat === "jpeg" || outputFormat === "webp" ? outputFormat : undefined,
      from: from.value,
      to: to.value,
      trash: trash.value || undefined,
      sort: (sort === "oldest" ? "oldest" : sort === "newest" ? "newest" : undefined) satisfies GallerySortOrder | undefined
    }
  };
}

function parseGalleryBooleanQuery(
  value: string | undefined,
  field: string
): { ok: true; value: boolean } | { ok: false; message: string } {
  if (value === undefined || value.trim() === "") {
    return { ok: true, value: false };
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") {
    return { ok: true, value: true };
  }
  if (normalized === "0" || normalized === "false") {
    return { ok: true, value: false };
  }
  return { ok: false, message: `${field} must be true, false, 1, or 0.` };
}

function parseGalleryDateQuery(
  value: string | undefined,
  field: string
): { ok: true; value?: string } | { ok: false; message: string } {
  const raw = value?.trim();
  if (!raw) {
    return { ok: true, value: undefined };
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    return { ok: false, message: `${field} must be a valid ISO timestamp.` };
  }
  return { ok: true, value: new Date(timestamp).toISOString() };
}

function parseUpdateGalleryItemMetaPayload(input: unknown):
  | { ok: true; value: UpdateGalleryItemMetaRequest }
  | { ok: false; code: string; message: string } {
  if (!isRecord(input)) {
    return { ok: false, code: "invalid_gallery_meta", message: "Gallery metadata must be a JSON object." };
  }
  if (input.title !== undefined && input.title !== null && typeof input.title !== "string") {
    return { ok: false, code: "invalid_gallery_meta", message: "title must be a string or null." };
  }
  if (typeof input.title === "string" && input.title.length > 160) {
    return { ok: false, code: "invalid_gallery_meta", message: "title must be at most 160 characters." };
  }
  if (input.notes !== undefined && input.notes !== null && typeof input.notes !== "string") {
    return { ok: false, code: "invalid_gallery_meta", message: "notes must be a string or null." };
  }
  if (typeof input.notes === "string" && input.notes.length > 4000) {
    return { ok: false, code: "invalid_gallery_meta", message: "notes must be at most 4000 characters." };
  }
  if (input.favorite !== undefined && typeof input.favorite !== "boolean") {
    return { ok: false, code: "invalid_gallery_meta", message: "favorite must be a boolean." };
  }
  const tags = parseGalleryStringArray(input.tags, "tags", 20, 40);
  if (!tags.ok) {
    return { ok: false, code: "invalid_gallery_meta", message: tags.message };
  }
  const collectionIds = parseGalleryStringArray(input.collectionIds, "collectionIds", 50, 120);
  if (!collectionIds.ok) {
    return { ok: false, code: "invalid_gallery_meta", message: collectionIds.message };
  }

  return {
    ok: true,
    value: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.favorite !== undefined ? { favorite: input.favorite } : {}),
      ...(tags.value !== undefined ? { tags: tags.value } : {}),
      ...(collectionIds.value !== undefined ? { collectionIds: collectionIds.value } : {})
    }
  };
}

async function parseGalleryBatchMetaRequest(request: Request): Promise<
  | { ok: true; value: GalleryBatchMetaRequest }
  | { ok: false; code: string; message: string }
> {
  const payload = await readJson(request);
  if (!payload.ok) {
    return { ok: false, code: payload.error.error.code, message: payload.error.error.message };
  }
  const body = payload.value;
  if (!isRecord(body) || !Array.isArray(body.outputIds)) {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "Batch metadata requires outputIds." };
  }
  const outputIds = normalizeIds(body.outputIds.filter((id): id is string => typeof id === "string"));
  if (outputIds.length === 0) {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "Batch metadata requires at least one image." };
  }
  if (outputIds.length > MAX_GALLERY_BATCH_IDS) {
    return { ok: false, code: "gallery_batch_too_large", message: `Gallery actions support at most ${MAX_GALLERY_BATCH_IDS} images per request.` };
  }
  if (body.favorite !== undefined && typeof body.favorite !== "boolean") {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "favorite must be a boolean." };
  }
  const addTags = parseGalleryStringArray(body.addTags, "addTags", 20, 40);
  if (!addTags.ok) {
    return { ok: false, code: "invalid_gallery_batch_meta", message: addTags.message };
  }
  if (body.collectionId !== undefined && (typeof body.collectionId !== "string" || body.collectionId.trim().length > 120)) {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "collectionId must be a string up to 120 characters." };
  }
  if (body.collectionAction !== undefined && body.collectionAction !== "add" && body.collectionAction !== "remove") {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "collectionAction must be add or remove." };
  }
  if (body.collectionAction !== undefined && typeof body.collectionId !== "string") {
    return { ok: false, code: "invalid_gallery_batch_meta", message: "collectionAction requires collectionId." };
  }

  return {
    ok: true,
    value: {
      outputIds,
      ...(typeof body.favorite === "boolean" ? { favorite: body.favorite } : {}),
      ...(addTags.value !== undefined ? { addTags: addTags.value } : {}),
      ...(typeof body.collectionId === "string" ? { collectionId: body.collectionId.trim() } : {}),
      ...(body.collectionAction === "add" || body.collectionAction === "remove"
        ? { collectionAction: body.collectionAction }
        : {})
    }
  };
}

function parseGalleryCollectionPayload(input: unknown):
  | { ok: true; name: string }
  | { ok: false; code: string; message: string } {
  if (!isRecord(input) || typeof input.name !== "string") {
    return { ok: false, code: "invalid_gallery_collection", message: "Collection name is required." };
  }
  const name = input.name.trim().replace(/\s+/gu, " ");
  if (!name || name.length > 60) {
    return { ok: false, code: "invalid_gallery_collection", message: "Collection name must be 1-60 characters." };
  }
  return { ok: true, name };
}

function parseGalleryCollectionItemsPayload(input: unknown):
  | { ok: true; outputIds: string[]; action: "add" | "remove" }
  | { ok: false; code: string; message: string } {
  if (!isRecord(input) || !Array.isArray(input.outputIds)) {
    return { ok: false, code: "invalid_gallery_collection_items", message: "Collection items require outputIds." };
  }
  if (input.action !== "add" && input.action !== "remove") {
    return { ok: false, code: "invalid_gallery_collection_items", message: "action must be add or remove." };
  }
  const outputIds = normalizeIds(input.outputIds.filter((id): id is string => typeof id === "string"));
  if (outputIds.length === 0) {
    return { ok: false, code: "invalid_gallery_collection_items", message: "Collection items require at least one image." };
  }
  if (outputIds.length > MAX_GALLERY_BATCH_IDS) {
    return { ok: false, code: "gallery_batch_too_large", message: `Gallery actions support at most ${MAX_GALLERY_BATCH_IDS} images per request.` };
  }
  return { ok: true, outputIds, action: input.action };
}

function parseGalleryStringArray(
  value: unknown,
  field: string,
  maxItems: number,
  maxLength: number
): { ok: true; value?: string[] } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return { ok: false, message: `${field} must be an array of strings.` };
  }
  if (value.length > maxItems) {
    return { ok: false, message: `${field} supports at most ${maxItems} entries.` };
  }
  if (value.some((item) => item.trim().length > maxLength)) {
    return { ok: false, message: `${field} entries must be at most ${maxLength} characters.` };
  }
  return { ok: true, value: value as string[] };
}

function galleryCursorFromQuery(input: Record<string, string> | undefined): GalleryPageCursor | undefined {
  if (!input) {
    return undefined;
  }

  const createdAt = input.createdAt?.trim();
  const id = input.id?.trim();
  if (!createdAt || !id) {
    return undefined;
  }

  return { createdAt, id };
}

function normalizeIds(value: unknown[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }

    const outputId = item.trim();
    if (!outputId || seen.has(outputId)) {
      continue;
    }

    seen.add(outputId);
    ids.push(outputId);
  }

  return ids;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function galleryExportFileName(now = new Date()): string {
  const parts = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    "-",
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds())
  ];
  return `gpt-image-canvas-gallery-${parts.join("")}.zip`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}
