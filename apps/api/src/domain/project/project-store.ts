import { createHash, randomUUID } from "node:crypto";
import { readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type {
  GeneratedAsset,
  GalleryCollection,
  GalleryImageItem,
  GalleryTag,
  GenerationRecord as ApiGenerationRecord,
  GenerationStatus,
  ImageMode,
  ImageQuality,
  OutputFormat,
  OutputStatus,
  ProjectState
} from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import { runtimePaths } from "../../infrastructure/runtime.js";
import {
  assets,
  galleryCollectionItems,
  galleryCollections,
  galleryItemMeta,
  galleryItemTags,
  galleryTags,
  generationOutputs,
  generationRecords,
  generationReferenceAssets,
  projects
} from "../../infrastructure/schema.js";

export const DEFAULT_PROJECT_ID = "default";
const DEFAULT_PROJECT_NAME = "Default Project";
const PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT = readPositiveIntegerEnv("PROJECT_SNAPSHOT_BACKUP_MAX_COUNT", 20);
const PROJECT_SNAPSHOT_BACKUP_TOTAL_BYTES_LIMIT = readPositiveIntegerEnv(
  "PROJECT_SNAPSHOT_BACKUP_MAX_BYTES",
  256 * 1024 * 1024
);
const PROJECT_SNAPSHOT_BACKUP_MIN_COUNT = Math.min(
  readPositiveIntegerEnv("PROJECT_SNAPSHOT_BACKUP_MIN_COUNT", 3),
  PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT
);
const PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS = readPositiveIntegerEnv(
  "PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS",
  5 * 60 * 1000
);
const LARGE_PROJECT_SNAPSHOT_BYTES = 1024 * 1024;
const EMPTY_PROJECT_OVERWRITE_BYTES = 16 * 1024;
const EMPTY_PROJECT_STORE_RECORDS = 2;
// SQLite allows at most 32766 bound parameters per statement, so ID lists have to stay bounded.
export const MAX_GALLERY_BATCH_IDS = 2000;
const fallbackWarnings = new Set<string>();

export interface GalleryPageCursor {
  createdAt: string;
  id: string;
}

export type GallerySortOrder = "newest" | "oldest";

export interface GalleryListFilters {
  favorite?: boolean;
  tag?: string;
  collectionId?: string;
  mode?: ImageMode;
  outputFormat?: OutputFormat;
  from?: string;
  to?: string;
  trash?: boolean;
  sort?: GallerySortOrder;
}

export interface GalleryImagePage {
  items: GalleryImageItem[];
  nextCursor: GalleryPageCursor | null;
  hasMore: boolean;
  total: number;
}

export interface GalleryMetaUpdate {
  title?: string | null;
  notes?: string | null;
  favorite?: boolean;
  tags?: string[];
  collectionIds?: string[];
}

export interface GalleryBatchMetaUpdate {
  outputIds: string[];
  favorite?: boolean;
  addTags?: string[];
  collectionId?: string;
  collectionAction?: "add" | "remove";
}

const MAX_GALLERY_TITLE_LENGTH = 160;
const MAX_GALLERY_NOTES_LENGTH = 4000;
const MAX_GALLERY_TAGS = 20;
const MAX_GALLERY_TAG_LENGTH = 40;
const MAX_GALLERY_COLLECTION_NAME_LENGTH = 60;
const GALLERY_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const GALLERY_TRASH_PURGE_BATCH_LIMIT = 500;
let lastGalleryTrashPurgeAt = 0;

interface ProjectSnapshotInput {
  name?: string;
  snapshotJson: string;
  expectedUpdatedAt?: string;
}

export interface GalleryExportAsset {
  outputId: string;
  assetId: string;
  fileName: string;
  mimeType: string;
}

export class ProjectStoreUnavailableError extends Error {
  readonly code = "project_unavailable";
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ProjectStoreUnavailableError";
    this.cause = cause;
  }
}

export class ProjectSnapshotOverwriteRejectedError extends Error {
  readonly code = "project_snapshot_overwrite_rejected";
}

export class ProjectSnapshotConflictError extends Error {
  readonly code = "project_snapshot_conflict";

  constructor(readonly currentUpdatedAt: string) {
    super("The project was updated by another tab. Reload before saving again.");
    this.name = "ProjectSnapshotConflictError";
  }
}

interface EnsureDefaultProjectOptions {
  backupExisting: boolean;
}

interface SnapshotStats {
  bytes: number;
  storeRecords: number;
  shapeRecords: number;
  assetRecords: number;
  meaningful: boolean;
}

interface ProjectSnapshotBackupFile {
  filePath: string;
  fileName: string;
  mtimeMs: number;
  size: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseSnapshot(snapshotJson: string): unknown | null {
  try {
    return JSON.parse(snapshotJson) as unknown;
  } catch (error) {
    throw new ProjectStoreUnavailableError("Saved project snapshot could not be parsed.", error);
  }
}

export function ensureDefaultProject(): void {
  ensureDefaultProjectRow({ backupExisting: true });
}

function ensureDefaultProjectRow(options: EnsureDefaultProjectOptions): void {
  const existing = getDefaultProjectRow();

  if (existing) {
    if (options.backupExisting) {
      tryWriteProjectSnapshotBackup(existing.snapshotJson, existing.updatedAt);
    }
    return;
  }
  if (defaultProjectRowExists()) {
    return;
  }

  const createdAt = nowIso();
  db.insert(projects)
    .values({
      id: DEFAULT_PROJECT_ID,
      name: DEFAULT_PROJECT_NAME,
      snapshotJson: "null",
      createdAt,
      updatedAt: createdAt
    })
    .run();
}

export function saveProjectSnapshot(input: ProjectSnapshotInput): ProjectState {
  saveProjectSnapshotRow(input);
  return getProjectState();
}

/** Saves the snapshot and returns only the new revision. Autosave does not need to read the whole
 * project/history back on every PUT. */
export function saveProjectSnapshotTimestamp(input: ProjectSnapshotInput): string {
  return saveProjectSnapshotRow(input);
}

function saveProjectSnapshotRow(input: ProjectSnapshotInput): string {
  ensureDefaultProjectRow({ backupExisting: false });

  const updatedAt = nowIso();
  const current = getDefaultProjectRow();
  if (
    current &&
    input.expectedUpdatedAt !== undefined &&
    current.updatedAt !== input.expectedUpdatedAt
  ) {
    throw new ProjectSnapshotConflictError(current.updatedAt);
  }

  if (current && shouldRejectDestructiveSnapshotSave(current.snapshotJson, input.snapshotJson)) {
    throw new ProjectSnapshotOverwriteRejectedError(
      "Refusing to overwrite a non-empty saved canvas with an empty snapshot."
    );
  }

  tryWriteProjectSnapshotBackup(input.snapshotJson, updatedAt);

  db.update(projects)
    .set({
      name: input.name ?? current?.name ?? DEFAULT_PROJECT_NAME,
      snapshotJson: input.snapshotJson,
      updatedAt
    })
    .where(eq(projects.id, DEFAULT_PROJECT_ID))
    .run();

  return updatedAt;
}

export function getProjectState(): ProjectState {
  ensureDefaultProject();

  const project = getDefaultProjectRow();

  if (!project) {
    return {
      id: DEFAULT_PROJECT_ID,
      name: DEFAULT_PROJECT_NAME,
      snapshot: null,
      history: getGenerationHistory(),
      updatedAt: nowIso()
    };
  }

  return {
    id: project.id,
    name: project.name,
    snapshot: parseSnapshot(project.snapshotJson),
    history: getGenerationHistory(),
    updatedAt: project.updatedAt
  };
}

export function getGalleryImages(
  input: {
    limit?: number;
    cursor?: GalleryPageCursor;
    q?: string;
    filters?: GalleryListFilters;
  } = {}
): GalleryImagePage {
  maybePurgeExpiredGalleryTrash();
  const limit = Math.min(100, Math.max(1, Math.trunc(input.limit ?? 24)));
  const filters = input.filters ?? {};
  const sort: GallerySortOrder = filters.sort === "oldest" ? "oldest" : "newest";
  const cursorCondition = input.cursor
    ? sort === "oldest"
      ? or(
          gt(generationOutputs.createdAt, input.cursor.createdAt),
          and(
            eq(generationOutputs.createdAt, input.cursor.createdAt),
            gt(generationOutputs.id, input.cursor.id)
          )
        )
      : or(
          lt(generationOutputs.createdAt, input.cursor.createdAt),
          and(
            eq(generationOutputs.createdAt, input.cursor.createdAt),
            lt(generationOutputs.id, input.cursor.id)
          )
        )
    : undefined;
  const query = input.q?.trim();
  const searchCondition = query
    ? or(
        sql`${generationRecords.prompt} LIKE ${`%${escapeLikePattern(query)}%`} ESCAPE '\\'`,
        sql`${generationRecords.effectivePrompt} LIKE ${`%${escapeLikePattern(query)}%`} ESCAPE '\\'`
      )
    : undefined;
  const deletedCondition = filters.trash
    ? isNotNull(galleryItemMeta.deletedAt)
    : isNull(galleryItemMeta.deletedAt);
  const favoriteCondition = filters.favorite ? eq(galleryItemMeta.favorite, 1) : undefined;
  const tagCondition = filters.tag
    ? sql`EXISTS (
        SELECT 1 FROM gallery_item_tags git
        JOIN gallery_tags gt ON gt.id = git.tag_id
        WHERE git.output_id = ${generationOutputs.id} AND gt.name = ${filters.tag}
      )`
    : undefined;
  const collectionCondition = filters.collectionId
    ? sql`EXISTS (
        SELECT 1 FROM gallery_collection_items gci
        WHERE gci.output_id = ${generationOutputs.id} AND gci.collection_id = ${filters.collectionId}
      )`
    : undefined;
  const modeCondition = filters.mode ? eq(generationRecords.mode, filters.mode) : undefined;
  const formatCondition = filters.outputFormat ? eq(generationRecords.outputFormat, filters.outputFormat) : undefined;
  const fromCondition = filters.from ? gte(generationOutputs.createdAt, filters.from) : undefined;
  const toCondition = filters.to ? lte(generationOutputs.createdAt, filters.to) : undefined;
  const baseCondition = and(
    eq(generationOutputs.status, "succeeded"),
    deletedCondition,
    searchCondition,
    favoriteCondition,
    tagCondition,
    collectionCondition,
    modeCondition,
    formatCondition,
    fromCondition,
    toCondition
  );
  const orderBy = sort === "oldest"
    ? [asc(generationOutputs.createdAt), asc(generationOutputs.id)]
    : [desc(generationOutputs.createdAt), desc(generationOutputs.id)];

  const rows = db
    .select({
      output: generationOutputs,
      generation: generationRecords,
      asset: assets,
      meta: galleryItemMeta
    })
    .from(generationOutputs)
    .innerJoin(generationRecords, eq(generationOutputs.generationId, generationRecords.id))
    .innerJoin(assets, eq(generationOutputs.assetId, assets.id))
    .leftJoin(galleryItemMeta, eq(galleryItemMeta.outputId, generationOutputs.id))
    .where(and(baseCondition, cursorCondition))
    .orderBy(...orderBy)
    .limit(limit + 1)
    .all();

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const lastOutput = pageRows[pageRows.length - 1]?.output;
  const totalRow = db
    .select({ count: sql<number>`count(*)` })
    .from(generationOutputs)
    .innerJoin(generationRecords, eq(generationOutputs.generationId, generationRecords.id))
    .innerJoin(assets, eq(generationOutputs.assetId, assets.id))
    .leftJoin(galleryItemMeta, eq(galleryItemMeta.outputId, generationOutputs.id))
    .where(baseCondition)
    .get();

  const outputIds = pageRows.map((row) => row.output.id);
  const tagRows = outputIds.length > 0
    ? db
        .select({ outputId: galleryItemTags.outputId, name: galleryTags.name })
        .from(galleryItemTags)
        .innerJoin(galleryTags, eq(galleryItemTags.tagId, galleryTags.id))
        .where(inArray(galleryItemTags.outputId, outputIds))
        .all()
    : [];
  const collectionRows = outputIds.length > 0
    ? db
        .select({ outputId: galleryCollectionItems.outputId, collectionId: galleryCollectionItems.collectionId })
        .from(galleryCollectionItems)
        .where(inArray(galleryCollectionItems.outputId, outputIds))
        .all()
    : [];
  const tagsByOutputId = new Map<string, string[]>();
  for (const row of tagRows) {
    const tags = tagsByOutputId.get(row.outputId) ?? [];
    tags.push(row.name);
    tagsByOutputId.set(row.outputId, tags);
  }
  const collectionsByOutputId = new Map<string, string[]>();
  for (const row of collectionRows) {
    const ids = collectionsByOutputId.get(row.outputId) ?? [];
    ids.push(row.collectionId);
    collectionsByOutputId.set(row.outputId, ids);
  }

  return {
    items: pageRows.flatMap(({ output, generation, asset, meta }) => {
      const generatedAsset = toGeneratedAsset(asset);
      if (!generatedAsset) {
        return [];
      }

      return [
        {
          outputId: output.id,
          generationId: generation.id,
          mode: generation.mode as ImageMode,
          prompt: generation.prompt,
          effectivePrompt: generation.effectivePrompt,
          presetId: generation.presetId,
          size: {
            width: generation.width,
            height: generation.height
          },
          quality: generation.quality as ImageQuality,
          outputFormat: generation.outputFormat as OutputFormat,
          createdAt: output.createdAt,
          asset: generatedAsset,
          maskUsed: generation.maskUsed === 1,
          transparentBackground: generation.transparentBackground === 1,
          title: meta?.title ?? undefined,
          notes: meta?.notes ?? undefined,
          favorite: meta?.favorite === 1,
          tags: tagsByOutputId.get(output.id) ?? [],
          collectionIds: collectionsByOutputId.get(output.id) ?? [],
          deletedAt: meta?.deletedAt ?? undefined,
          batchId: generation.agentPlanId
            ? `agent-plan:${generation.agentPlanId}`
            : generation.agentRunId
              ? `agent-run:${generation.agentRunId}`
              // Older Agent records have no batch metadata. Approximate their run by minute;
              // merging is opt-in so manual records from the same minute are not forced together.
              : `legacy:${generation.createdAt.slice(0, 16)}`,
          agentPlanId: generation.agentPlanId ?? undefined,
          agentRunId: generation.agentRunId ?? undefined,
          agentJobId: generation.agentJobId ?? undefined
        }
      ];
    }),
    nextCursor:
      hasMore && lastOutput
        ? {
            createdAt: lastOutput.createdAt,
            id: lastOutput.id
          }
        : null,
    hasMore,
    total: Number(totalRow?.count ?? 0)
  };
}

export function updateGalleryItemMeta(
  outputId: string,
  update: GalleryMetaUpdate
): {
  outputId: string;
  title?: string;
  notes?: string;
  favorite: boolean;
  tags: string[];
  collectionIds: string[];
  deletedAt?: string;
} {
  const output = db
    .select({ id: generationOutputs.id })
    .from(generationOutputs)
    .where(and(eq(generationOutputs.id, outputId), eq(generationOutputs.status, "succeeded")))
    .get();
  if (!output) {
    throw new GalleryItemNotFoundError();
  }

  ensureGalleryMetaRow(outputId);
  const now = nowIso();
  const nextTitle = update.title === undefined ? undefined : normalizeGalleryTitle(update.title);
  const nextNotes = update.notes === undefined ? undefined : normalizeGalleryNotes(update.notes);
  const patch: {
    title?: string | null;
    notes?: string | null;
    favorite?: number;
    updatedAt: string;
  } = { updatedAt: now };

  if (update.title !== undefined) {
    patch.title = nextTitle ?? null;
  }
  if (update.notes !== undefined) {
    patch.notes = nextNotes ?? null;
  }
  if (update.favorite !== undefined) {
    patch.favorite = update.favorite ? 1 : 0;
  }

  db.update(galleryItemMeta).set(patch).where(eq(galleryItemMeta.outputId, outputId)).run();
  if (update.tags !== undefined) {
    setGalleryItemTags(outputId, update.tags);
  }
  if (update.collectionIds !== undefined) {
    setGalleryItemCollections(outputId, update.collectionIds);
  }

  return getGalleryItemMetaSummary(outputId);
}

export function updateGalleryItemsMeta(input: GalleryBatchMetaUpdate): string[] {
  assertGalleryBatchSize(input.outputIds);
  const outputIds = normalizeGalleryOutputIds(input.outputIds);
  if (outputIds.length === 0) {
    return [];
  }

  const existingOutputs = db
    .select({ id: generationOutputs.id })
    .from(generationOutputs)
    .where(and(inArray(generationOutputs.id, outputIds), eq(generationOutputs.status, "succeeded")))
    .all()
    .map((row) => row.id);
  if (existingOutputs.length === 0) {
    return [];
  }

  const now = nowIso();
  const tags = input.addTags === undefined ? undefined : normalizeGalleryTagNames(input.addTags);
  db.transaction((tx) => {
    for (const outputId of existingOutputs) {
      ensureGalleryMetaRow(outputId);
      const patch: { favorite?: number; updatedAt: string } = { updatedAt: now };
      if (input.favorite !== undefined) {
        patch.favorite = input.favorite ? 1 : 0;
      }
      tx.update(galleryItemMeta).set(patch).where(eq(galleryItemMeta.outputId, outputId)).run();

      if (tags && tags.length > 0) {
        for (const tagName of tags) {
          const tag = ensureGalleryTag(tagName);
          tx.insert(galleryItemTags)
            .values({ outputId, tagId: tag.id })
            .onConflictDoNothing()
            .run();
        }
      }

      if (input.collectionId !== undefined) {
        const collection = db
          .select({ id: galleryCollections.id })
          .from(galleryCollections)
          .where(eq(galleryCollections.id, input.collectionId))
          .get();
        if (collection) {
          if (input.collectionAction === "remove") {
            tx.delete(galleryCollectionItems)
              .where(and(
                eq(galleryCollectionItems.collectionId, collection.id),
                eq(galleryCollectionItems.outputId, outputId)
              ))
              .run();
          } else {
            tx.insert(galleryCollectionItems)
              .values({
                collectionId: collection.id,
                outputId,
                addedAt: now
              })
              .onConflictDoNothing()
              .run();
          }
        }
      }
    }
  });

  return existingOutputs;
}

export function getGalleryTags(): GalleryTag[] {
  const rows = db
    .select({
      name: galleryTags.name,
      count: sql<number>`count(distinct ${galleryItemTags.outputId})`
    })
    .from(galleryTags)
    .innerJoin(galleryItemTags, eq(galleryItemTags.tagId, galleryTags.id))
    .innerJoin(generationOutputs, eq(generationOutputs.id, galleryItemTags.outputId))
    .leftJoin(galleryItemMeta, eq(galleryItemMeta.outputId, galleryItemTags.outputId))
    .where(and(eq(generationOutputs.status, "succeeded"), isNull(galleryItemMeta.deletedAt)))
    .groupBy(galleryTags.id, galleryTags.name)
    .orderBy(desc(sql`count(distinct ${galleryItemTags.outputId})`), asc(galleryTags.name))
    .all();

  return rows.map((row) => ({ name: row.name, count: Number(row.count) }));
}

export function getGalleryCollections(): GalleryCollection[] {
  const collections = db.select().from(galleryCollections).orderBy(asc(galleryCollections.name)).all();
  return collections.map((collection) => {
    const countRow = db
      .select({ count: sql<number>`count(distinct ${galleryCollectionItems.outputId})` })
      .from(galleryCollectionItems)
      .innerJoin(generationOutputs, eq(generationOutputs.id, galleryCollectionItems.outputId))
      .leftJoin(galleryItemMeta, eq(galleryItemMeta.outputId, galleryCollectionItems.outputId))
      .where(and(
        eq(galleryCollectionItems.collectionId, collection.id),
        eq(generationOutputs.status, "succeeded"),
        isNull(galleryItemMeta.deletedAt)
      ))
      .get();

    return {
      id: collection.id,
      name: collection.name,
      itemCount: Number(countRow?.count ?? 0),
      createdAt: collection.createdAt,
      updatedAt: collection.updatedAt
    };
  });
}

export function createGalleryCollection(name: string): GalleryCollection {
  const normalized = normalizeGalleryCollectionName(name);
  if (!normalized) {
    throw new GalleryInvalidCollectionNameError();
  }

  const existing = db
    .select({ id: galleryCollections.id })
    .from(galleryCollections)
    .where(sql`lower(${galleryCollections.name}) = ${normalized.toLowerCase()}`)
    .get();
  if (existing) {
    throw new GalleryCollectionConflictError();
  }

  const now = nowIso();
  const id = `gallery-collection-${randomUUID()}`;
  db.insert(galleryCollections)
    .values({
      id,
      name: normalized,
      createdAt: now,
      updatedAt: now
    })
    .run();

  return {
    id,
    name: normalized,
    itemCount: 0,
    createdAt: now,
    updatedAt: now
  };
}

export function deleteGalleryCollection(collectionId: string): boolean {
  return db.delete(galleryCollections).where(eq(galleryCollections.id, collectionId)).run().changes > 0;
}

export function updateGalleryCollectionItems(
  collectionId: string,
  outputIds: string[],
  action: "add" | "remove"
): number {
  assertGalleryBatchSize(outputIds);
  const ids = normalizeGalleryOutputIds(outputIds);
  if (ids.length === 0) {
    return 0;
  }

  const collection = db
    .select({ id: galleryCollections.id })
    .from(galleryCollections)
    .where(eq(galleryCollections.id, collectionId))
    .get();
  if (!collection) {
    throw new GalleryCollectionNotFoundError();
  }

  if (action === "remove") {
    return db
      .delete(galleryCollectionItems)
      .where(and(
        eq(galleryCollectionItems.collectionId, collectionId),
        inArray(galleryCollectionItems.outputId, ids)
      ))
      .run().changes;
  }

  const existingOutputs = db
    .select({ id: generationOutputs.id })
    .from(generationOutputs)
    .where(and(inArray(generationOutputs.id, ids), eq(generationOutputs.status, "succeeded")))
    .all()
    .map((row) => row.id);
  const now = nowIso();
  db.transaction((tx) => {
    for (const outputId of existingOutputs) {
      tx.insert(galleryCollectionItems)
        .values({ collectionId, outputId, addedAt: now })
        .onConflictDoNothing()
        .run();
    }
    tx.update(galleryCollections).set({ updatedAt: now }).where(eq(galleryCollections.id, collectionId)).run();
  });
  return existingOutputs.length;
}

export function trashGalleryOutputs(outputIds: string[]): string[] {
  assertGalleryBatchSize(outputIds);
  const ids = normalizeGalleryOutputIds(outputIds);
  if (ids.length === 0) {
    return [];
  }

  const existingOutputs = db
    .select({ id: generationOutputs.id })
    .from(generationOutputs)
    .where(and(inArray(generationOutputs.id, ids), eq(generationOutputs.status, "succeeded")))
    .all()
    .map((row) => row.id);
  const now = nowIso();
  db.transaction((tx) => {
    for (const outputId of existingOutputs) {
      tx.insert(galleryItemMeta)
        .values({
          outputId,
          favorite: 0,
          deletedAt: now,
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: galleryItemMeta.outputId,
          set: {
            deletedAt: now,
            updatedAt: now
          }
        })
        .run();
    }
  });

  return existingOutputs;
}

export function restoreGalleryOutputs(outputIds: string[]): string[] {
  assertGalleryBatchSize(outputIds);
  const ids = normalizeGalleryOutputIds(outputIds);
  if (ids.length === 0) {
    return [];
  }

  const restored = db
    .select({ outputId: galleryItemMeta.outputId })
    .from(galleryItemMeta)
    .where(and(inArray(galleryItemMeta.outputId, ids), isNotNull(galleryItemMeta.deletedAt)))
    .all()
    .map((row) => row.outputId);
  if (restored.length === 0) {
    return [];
  }

  const now = nowIso();
  db.update(galleryItemMeta)
    .set({ deletedAt: null, updatedAt: now })
    .where(inArray(galleryItemMeta.outputId, restored))
    .run();
  return restored;
}

export function permanentlyDeleteGalleryOutputs(outputIds: string[]): string[] {
  return deleteGalleryOutputs(outputIds);
}

export function emptyGalleryTrash(): number {
  let deletedCount = 0;
  for (let pass = 0; pass < 100; pass += 1) {
    const rows = db
      .select({ outputId: galleryItemMeta.outputId })
      .from(galleryItemMeta)
      .where(isNotNull(galleryItemMeta.deletedAt))
      .limit(500)
      .all();
    if (rows.length === 0) {
      break;
    }
    deletedCount += deleteGalleryOutputs(rows.map((row) => row.outputId)).length;
  }
  return deletedCount;
}

function getGalleryItemMetaSummary(outputId: string): {
  outputId: string;
  title?: string;
  notes?: string;
  favorite: boolean;
  tags: string[];
  collectionIds: string[];
  deletedAt?: string;
} {
  const meta = db.select().from(galleryItemMeta).where(eq(galleryItemMeta.outputId, outputId)).get();
  const tags = db
    .select({ name: galleryTags.name })
    .from(galleryItemTags)
    .innerJoin(galleryTags, eq(galleryItemTags.tagId, galleryTags.id))
    .where(eq(galleryItemTags.outputId, outputId))
    .orderBy(asc(galleryTags.name))
    .all()
    .map((row) => row.name);
  const collectionIds = db
    .select({ collectionId: galleryCollectionItems.collectionId })
    .from(galleryCollectionItems)
    .where(eq(galleryCollectionItems.outputId, outputId))
    .all()
    .map((row) => row.collectionId);

  return {
    outputId,
    title: meta?.title ?? undefined,
    notes: meta?.notes ?? undefined,
    favorite: meta?.favorite === 1,
    tags,
    collectionIds,
    deletedAt: meta?.deletedAt ?? undefined
  };
}

function ensureGalleryMetaRow(outputId: string): void {
  const exists = db
    .select({ outputId: galleryItemMeta.outputId })
    .from(galleryItemMeta)
    .where(eq(galleryItemMeta.outputId, outputId))
    .get();
  if (exists) {
    return;
  }

  const now = nowIso();
  db.insert(galleryItemMeta)
    .values({
      outputId,
      favorite: 0,
      createdAt: now,
      updatedAt: now
    })
    .onConflictDoNothing()
    .run();
}

function ensureGalleryTag(name: string): { id: string; name: string } {
  const existing = db
    .select({ id: galleryTags.id, name: galleryTags.name })
    .from(galleryTags)
    .where(sql`lower(${galleryTags.name}) = ${name.toLowerCase()}`)
    .get();
  if (existing) {
    return existing;
  }

  const now = nowIso();
  const row = {
    id: `gallery-tag-${randomUUID()}`,
    name,
    createdAt: now
  };
  const result = db.insert(galleryTags).values(row).onConflictDoNothing().run();
  if (result.changes === 0) {
    const concurrent = db
      .select({ id: galleryTags.id, name: galleryTags.name })
      .from(galleryTags)
      .where(sql`lower(${galleryTags.name}) = ${name.toLowerCase()}`)
      .get();
    if (concurrent) {
      return concurrent;
    }
  }
  return { id: row.id, name: row.name };
}

function setGalleryItemTags(outputId: string, input: string[]): void {
  const names = normalizeGalleryTagNames(input);
  db.transaction((tx) => {
    tx.delete(galleryItemTags).where(eq(galleryItemTags.outputId, outputId)).run();
    for (const name of names) {
      const tag = ensureGalleryTag(name);
      tx.insert(galleryItemTags)
        .values({ outputId, tagId: tag.id })
        .onConflictDoNothing()
        .run();
    }
    tx.update(galleryItemMeta).set({ updatedAt: nowIso() }).where(eq(galleryItemMeta.outputId, outputId)).run();
  });
}

function setGalleryItemCollections(outputId: string, collectionIds: string[]): void {
  const validCollections = db
    .select({ id: galleryCollections.id })
    .from(galleryCollections)
    .where(inArray(galleryCollections.id, collectionIds.length > 0 ? collectionIds : ["__none__"]))
    .all()
    .map((row) => row.id);

  db.transaction((tx) => {
    if (validCollections.length > 0) {
      tx.delete(galleryCollectionItems)
        .where(and(
          eq(galleryCollectionItems.outputId, outputId),
          notInArray(galleryCollectionItems.collectionId, validCollections)
        ))
        .run();
    } else {
      tx.delete(galleryCollectionItems).where(eq(galleryCollectionItems.outputId, outputId)).run();
    }

    const now = nowIso();
    for (const collectionId of validCollections) {
      tx.insert(galleryCollectionItems)
        .values({ collectionId, outputId, addedAt: now })
        .onConflictDoNothing()
        .run();
    }
    tx.update(galleryItemMeta).set({ updatedAt: now }).where(eq(galleryItemMeta.outputId, outputId)).run();
  });
}

function normalizeGalleryOutputIds(input: string[]): string[] {
  const ids = new Set<string>();
  for (const value of input) {
    const id = value.trim();
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}

function normalizeGalleryTitle(value: string | null): string | undefined {
  const title = value?.trim().replace(/\s+/gu, " ");
  return title ? title.slice(0, MAX_GALLERY_TITLE_LENGTH) : undefined;
}

function normalizeGalleryNotes(value: string | null): string | undefined {
  const notes = value?.trim();
  return notes ? notes.slice(0, MAX_GALLERY_NOTES_LENGTH) : undefined;
}

function normalizeGalleryCollectionName(value: string): string | undefined {
  const name = value?.trim().replace(/\s+/gu, " ");
  return name ? name.slice(0, MAX_GALLERY_COLLECTION_NAME_LENGTH) : undefined;
}

function normalizeGalleryTagNames(input: string[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    const tag = value.trim().replace(/\s+/gu, " ");
    if (!tag) {
      continue;
    }
    const truncated = tag.slice(0, MAX_GALLERY_TAG_LENGTH);
    const key = truncated.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    tags.push(truncated);
    if (tags.length >= MAX_GALLERY_TAGS) {
      break;
    }
  }
  return tags;
}

function maybePurgeExpiredGalleryTrash(): void {
  const now = Date.now();
  if (now - lastGalleryTrashPurgeAt < 60 * 60 * 1000) {
    return;
  }
  lastGalleryTrashPurgeAt = now;
  const cutoff = new Date(now - GALLERY_TRASH_RETENTION_MS).toISOString();
  const rows = db
    .select({ outputId: galleryItemMeta.outputId })
    .from(galleryItemMeta)
    .where(and(isNotNull(galleryItemMeta.deletedAt), lt(galleryItemMeta.deletedAt, cutoff)))
    .limit(GALLERY_TRASH_PURGE_BATCH_LIMIT)
    .all();
  if (rows.length > 0) {
    deleteGalleryOutputs(rows.map((row) => row.outputId));
  }
}

export class GalleryItemNotFoundError extends Error {
  readonly code = "gallery_item_not_found";
}
export class GalleryCollectionNotFoundError extends Error {
  readonly code = "gallery_collection_not_found";
}
export class GalleryCollectionConflictError extends Error {
  readonly code = "gallery_collection_conflict";
}
export class GalleryInvalidCollectionNameError extends Error {
  readonly code = "invalid_gallery_collection";
}

export function deleteGalleryOutput(outputId: string): boolean {
  const output = db
    .select({ generationId: generationOutputs.generationId })
    .from(generationOutputs)
    .where(eq(generationOutputs.id, outputId))
    .get();
  const result = db.delete(generationOutputs).where(eq(generationOutputs.id, outputId)).run();
  if (result.changes > 0 && output?.generationId) {
    deleteGenerationRecordIfEmpty(output.generationId);
  }
  return result.changes > 0;
}

function deleteGenerationRecordIfEmpty(generationId: string): void {
  const remaining = db
    .select({ id: generationOutputs.id })
    .from(generationOutputs)
    .where(eq(generationOutputs.generationId, generationId))
    .get();
  if (!remaining) {
    db.delete(generationRecords).where(eq(generationRecords.id, generationId)).run();
  }
}

export function deleteGalleryOutputs(outputIds: string[]): string[] {
  if (outputIds.length === 0) {
    return [];
  }

  const deletedOutputIds: string[] = [];
  for (const outputId of outputIds) {
    if (deleteGalleryOutput(outputId)) {
      deletedOutputIds.push(outputId);
    }
  }

  return deletedOutputIds;
}

export function deleteGalleryOutputsByAssetIds(assetIds: string[]): string[] {
  if (assetIds.length === 0) {
    return [];
  }

  assertGalleryBatchSize(assetIds);

  const rows = db
    .select({
      outputId: generationOutputs.id
    })
    .from(generationOutputs)
    .where(and(inArray(generationOutputs.assetId, assetIds), eq(generationOutputs.status, "succeeded")))
    .all();

  return deleteGalleryOutputs(rows.map((row) => row.outputId));
}

export function getGalleryExportAssets(outputIds: string[]): GalleryExportAsset[] {
  if (outputIds.length === 0) {
    return [];
  }

  assertGalleryBatchSize(outputIds);

  const rows = db
    .select({
      outputId: generationOutputs.id,
      assetId: assets.id,
      fileName: assets.fileName,
      mimeType: assets.mimeType
    })
    .from(generationOutputs)
    .innerJoin(assets, eq(generationOutputs.assetId, assets.id))
    .leftJoin(galleryItemMeta, eq(galleryItemMeta.outputId, generationOutputs.id))
    .where(and(
      inArray(generationOutputs.id, outputIds),
      eq(generationOutputs.status, "succeeded"),
      isNull(galleryItemMeta.deletedAt)
    ))
    .all();

  const rowByOutputId = new Map(rows.map((row) => [row.outputId, row]));
  return outputIds.flatMap((outputId) => {
    const row = rowByOutputId.get(outputId);
    return row ? [row] : [];
  });
}

export class GalleryBatchTooLargeError extends Error {
  readonly code = "gallery_batch_too_large";

  constructor() {
    super(`Gallery export and delete support at most ${MAX_GALLERY_BATCH_IDS} images per request.`);
    this.name = "GalleryBatchTooLargeError";
  }
}

function assertGalleryBatchSize(ids: string[]): void {
  if (ids.length > MAX_GALLERY_BATCH_IDS) {
    throw new GalleryBatchTooLargeError();
  }
}

function getDefaultProjectRow(): (typeof projects.$inferSelect) | undefined {
  try {
    return db.select().from(projects).where(eq(projects.id, DEFAULT_PROJECT_ID)).get();
  } catch (error) {
    throw new ProjectStoreUnavailableError("Saved project row could not be read.", error);
  }
}

function defaultProjectRowExists(): boolean {
  try {
    const row = db.select({ id: projects.id }).from(projects).where(eq(projects.id, DEFAULT_PROJECT_ID)).get();
    return Boolean(row);
  } catch (error) {
    throw new ProjectStoreUnavailableError("Saved project row existence could not be checked.", error);
  }
}

function getGenerationHistory(): ApiGenerationRecord[] {
  try {
    return readGenerationHistory();
  } catch (error) {
    warnOnce(
      "history-read-fallback",
      `Generation history could not be read; returning an empty history. ${formatErrorSummary(error)}`
    );
    return [];
  }
}

function warnOnce(key: string, message: string): void {
  if (fallbackWarnings.has(key)) {
    return;
  }

  fallbackWarnings.add(key);
  console.warn(message);
}

function formatErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const codeValue = (error as { code?: unknown }).code;
    const code = typeof codeValue === "string" ? `${codeValue}: ` : "";
    return `${code}${error.message}`;
  }

  return String(error);
}

function shouldRejectDestructiveSnapshotSave(currentSnapshotJson: string, nextSnapshotJson: string): boolean {
  const current = snapshotStats(currentSnapshotJson);
  const next = snapshotStats(nextSnapshotJson);

  return (
    current.meaningful &&
    current.bytes >= LARGE_PROJECT_SNAPSHOT_BYTES &&
    next.bytes <= EMPTY_PROJECT_OVERWRITE_BYTES &&
    next.storeRecords <= EMPTY_PROJECT_STORE_RECORDS &&
    next.shapeRecords === 0 &&
    next.assetRecords === 0
  );
}

function snapshotStats(snapshotJson: string): SnapshotStats {
  const bytes = Buffer.byteLength(snapshotJson, "utf8");
  const snapshot = parseSnapshot(snapshotJson);
  const store = snapshotStore(snapshot);
  const keys = store ? Object.keys(store) : [];
  const shapeRecords = keys.filter((key) => key.startsWith("shape:")).length;
  const assetRecords = keys.filter((key) => key.startsWith("asset:")).length;

  return {
    bytes,
    storeRecords: keys.length,
    shapeRecords,
    assetRecords,
    meaningful: bytes >= LARGE_PROJECT_SNAPSHOT_BYTES || shapeRecords > 0 || assetRecords > 0
  };
}

function snapshotStore(snapshot: unknown): Record<string, unknown> | undefined {
  if (!isRecord(snapshot)) {
    return undefined;
  }

  const document = snapshot.document;
  if (isRecord(document) && isRecord(document.store)) {
    return document.store;
  }

  return isRecord(snapshot.store) ? snapshot.store : undefined;
}

function tryWriteProjectSnapshotBackup(snapshotJson: string, updatedAt: string): void {
  try {
    writeProjectSnapshotBackup(snapshotJson, updatedAt);
  } catch (error) {
    warnOnce("project-snapshot-backup-write-failed", `Project snapshot backup write failed. ${formatErrorSummary(error)}`);
  }

  try {
    pruneProjectSnapshotBackups();
  } catch (error) {
    warnOnce("project-snapshot-backup-prune-failed", `Project snapshot backup prune failed. ${formatErrorSummary(error)}`);
  }
}

function writeProjectSnapshotBackup(snapshotJson: string, updatedAt: string): void {
  const stats = snapshotStats(snapshotJson);
  if (!stats.meaningful) {
    return;
  }

  const hash = createHash("sha256").update(snapshotJson).digest("hex");
  if (backupExists(hash)) {
    return;
  }
  if (shouldDelayProjectSnapshotBackup()) {
    return;
  }

  const timestamp = safeTimestamp(updatedAt);
  const hashPrefix = hash.slice(0, 16);
  const fileName = `${timestamp}-${hashPrefix}.json.gz`;
  const tempFileName = `.${fileName}.${process.pid}.tmp`;
  const finalPath = join(runtimePaths.projectSnapshotBackupsDir, fileName);
  const tempPath = join(runtimePaths.projectSnapshotBackupsDir, tempFileName);

  writeFileSync(tempPath, gzipSync(snapshotJson));
  renameSync(tempPath, finalPath);
}

function backupExists(hash: string): boolean {
  const hashPrefix = hash.slice(0, 16);
  return readdirSync(runtimePaths.projectSnapshotBackupsDir).some((fileName) =>
    fileName.endsWith(`${hashPrefix}.json.gz`)
  );
}

function shouldDelayProjectSnapshotBackup(): boolean {
  const latestBackup = readProjectSnapshotBackups()[0];
  if (!latestBackup) {
    return false;
  }

  return Date.now() - latestBackup.mtimeMs < PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS;
}

function pruneProjectSnapshotBackups(): void {
  const backups = readProjectSnapshotBackups();
  let keptCount = 0;
  let keptBytes = 0;

  for (const backup of backups) {
    const keepForRecoveryFloor = keptCount < PROJECT_SNAPSHOT_BACKUP_MIN_COUNT;
    const keepWithinCountLimit = keptCount < PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT;
    const keepWithinBytesLimit = keptBytes + backup.size <= PROJECT_SNAPSHOT_BACKUP_TOTAL_BYTES_LIMIT;

    if (keepForRecoveryFloor || (keepWithinCountLimit && keepWithinBytesLimit)) {
      keptCount += 1;
      keptBytes += backup.size;
      continue;
    }

    rmSync(backup.filePath, { force: true });
  }
}

function readProjectSnapshotBackups(): ProjectSnapshotBackupFile[] {
  return readdirSync(runtimePaths.projectSnapshotBackupsDir)
    .flatMap((fileName): ProjectSnapshotBackupFile[] => {
      if (!fileName.endsWith(".json.gz")) {
        return [];
      }

      const filePath = join(runtimePaths.projectSnapshotBackupsDir, fileName);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(filePath);
      } catch {
        return [];
      }
      if (!stats.isFile()) {
        return [];
      }

      return [
        {
          filePath,
          fileName,
          mtimeMs: stats.mtimeMs,
          size: stats.size
        }
      ];
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.fileName.localeCompare(left.fileName));
}

function safeTimestamp(value: string): string {
  const date = new Date(value);
  const iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();

  return iso.replace(/[:.]/gu, "-");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readGenerationHistory(): ApiGenerationRecord[] {
  const records = db.select().from(generationRecords).orderBy(desc(generationRecords.createdAt)).limit(20).all();
  if (records.length === 0) {
    return [];
  }

  const generationIds = records.map((record) => record.id);
  const outputs = db
    .select()
    .from(generationOutputs)
    .where(inArray(generationOutputs.generationId, generationIds))
    .orderBy(generationOutputs.createdAt)
    .all();
  const referenceRows = db
    .select()
    .from(generationReferenceAssets)
    .where(inArray(generationReferenceAssets.generationId, generationIds))
    .all()
    .sort((left, right) =>
      left.generationId === right.generationId
        ? left.position - right.position
        : left.generationId.localeCompare(right.generationId)
    );

  const assetIds = outputs.flatMap((output) => (output.assetId ? [output.assetId] : []));
  const assetRows =
    assetIds.length > 0 ? db.select().from(assets).where(inArray(assets.id, assetIds)).all() : [];
  const assetById = new Map(assetRows.map((asset) => [asset.id, asset]));

  const outputsByGenerationId = new Map<string, typeof outputs>();
  for (const output of outputs) {
    const existing = outputsByGenerationId.get(output.generationId) ?? [];
    existing.push(output);
    outputsByGenerationId.set(output.generationId, existing);
  }
  const referenceAssetIdsByGenerationId = new Map<string, string[]>();
  for (const referenceRow of referenceRows) {
    const existing = referenceAssetIdsByGenerationId.get(referenceRow.generationId) ?? [];
    existing.push(referenceRow.assetId);
    referenceAssetIdsByGenerationId.set(referenceRow.generationId, existing);
  }

  return records.map((record) => {
    const mappedOutputs = (outputsByGenerationId.get(record.id) ?? []).map((output) => ({
      id: output.id,
      status: output.status as OutputStatus,
      asset: output.assetId ? toGeneratedAsset(assetById.get(output.assetId)) : undefined,
      error: output.error ?? undefined
    }));

    return {
      id: record.id,
      mode: record.mode as ImageMode,
      prompt: record.prompt,
      effectivePrompt: record.effectivePrompt,
      presetId: record.presetId,
      size: {
        width: record.width,
        height: record.height
      },
      quality: record.quality as ImageQuality,
      outputFormat: record.outputFormat as OutputFormat,
      count: record.count,
      status: record.status as GenerationStatus,
      error: record.error ?? undefined,
      referenceAssetIds: referenceAssetIdsByGenerationId.get(record.id) ?? (record.referenceAssetId ? [record.referenceAssetId] : undefined),
      referenceAssetId: record.referenceAssetId ?? undefined,
      maskAssetId: record.maskAssetId ?? undefined,
      // Rows written before transparent background support existed have no value here.
      transparentBackground: record.transparentBackground === 1,
      maskUsed: record.maskUsed === 1,
      createdAt: record.createdAt,
      outputs: mappedOutputs
    };
  });
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, (character) => `\\${character}`);
}

function toGeneratedAsset(asset: (typeof assets.$inferSelect) | undefined): GeneratedAsset | undefined {
  if (!asset) {
    return undefined;
  }

  return {
    id: asset.id,
    url: `/api/assets/${asset.id}`,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    cloud:
      (asset.cloudProvider === "cos" || asset.cloudProvider === "s3") && (asset.cloudStatus === "uploaded" || asset.cloudStatus === "failed")
        ? {
            provider: asset.cloudProvider,
            status: asset.cloudStatus,
            lastError: asset.cloudError ?? undefined,
            uploadedAt: asset.cloudUploadedAt ?? undefined
          }
        : undefined
  };
}
