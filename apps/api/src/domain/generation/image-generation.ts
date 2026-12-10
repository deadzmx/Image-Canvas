import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import type {
  AssetMetadataResponse,
  GeneratedAsset,
  GeneratedAssetCloudInfo,
  GenerationOutput,
  GenerationRecord,
  GenerationResponse,
  GenerationStatus,
  ImageMode,
  ImageQuality,
  ImageSize,
  OutputStatus,
  OutputFormat,
  ReferenceImageInput
} from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import {
  ProviderError,
  type EditImageProviderInput,
  type ImageProvider,
  type ImageProviderInput,
  type ProviderImage
} from "../../infrastructure/providers/image-provider.js";
import {
  CLOUD_STORAGE_CLEANUP_TIMEOUT_MS,
  CosAssetStorageAdapter,
  LocalAssetStorageAdapter,
  S3CompatibleAssetStorageAdapter,
  buildCloudObjectKey,
  storageErrorMessage,
  type CosAssetLocation,
  type CosStorageAdapterConfig,
  type S3AssetLocation,
  type S3StorageAdapterConfig
} from "../../infrastructure/storage/asset-storage.js";
import { runtimePaths } from "../../infrastructure/runtime.js";
import { assets, generationOutputs, generationRecords, generationReferenceAssets } from "../../infrastructure/schema.js";
import { getActiveCloudStorageConfig } from "../storage/storage-config.js";

const BATCH_CONCURRENCY = 2;
const MAX_REFERENCE_IMAGE_BYTES = 50 * 1024 * 1024;
const SUPPORTED_REFERENCE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);
const TRANSIENT_PROVIDER_RETRY_DELAYS_MS = [1500, 4000] as const;
const VISION_PREVIEW_CACHE_LIMIT = 32;
const visionPreviewCache = new Map<string, string>();
const INTERRUPTED_GENERATION_ERROR = "Generation was interrupted by an API restart. Rerun it from history.";
const CANCELLED_GENERATION_ERROR = "This generation was cancelled.";
const localAssetStorage = new LocalAssetStorageAdapter();

/** Error whose message is written for end users and is safe to return from API routes. */
export class UserFacingAssetError extends Error {}

export interface StoredAssetFile {
  id: string;
  fileName: string;
  filePath: string;
  mimeType: string;
  cloud?: StoredCloudAssetLocation;
}

interface BatchOutputResult {
  id: string;
  status: "succeeded" | "failed";
  asset?: GeneratedAsset;
  cloudStorage?: AssetCloudStorageRecord;
  error?: string;
}

interface SavedProviderImage {
  asset: GeneratedAsset;
  cloudStorage?: AssetCloudStorageRecord;
}

interface ImageMetadata extends ImageSize {
  format: string;
  orientation?: number;
  /** Size after the EXIF orientation is applied. */
  autoOrient: ImageSize;
}

type CloudUploadTarget =
  | {
      provider: "cos";
      config: CosStorageAdapterConfig;
      objectKey: string;
    }
  | {
      provider: "s3";
      config: S3StorageAdapterConfig;
      objectKey: string;
    };

interface CloudObjectLocation {
  provider: "cos" | "s3";
  bucket: string;
  region: string;
  objectKey: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}

interface AssetCloudStorageRecord extends CloudObjectLocation {
  status: "uploaded" | "failed";
  endpoint?: string;
  forcePathStyle?: boolean;
  error?: string;
  uploadedAt?: string;
  etag?: string;
  requestId?: string;
}

type StoredCloudAssetLocation =
  | ({
      provider: "cos";
    } & CosAssetLocation)
  | ({
      provider: "s3";
    } & S3AssetLocation);

type PersistedGenerationInput = ImageProviderInput & {
  mode: "generate" | "edit";
  referenceAssetIds?: string[];
  referenceAssetId?: string;
  maskDataUrl?: string;
  maskAssetId?: string;
};

const mimeTypes: Record<OutputFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
};
// Formats that can be stored as-is; anything else is rejected instead of being mislabeled.
const outputFormatsByImageFormat: Record<string, OutputFormat> = {
  png: "png",
  jpeg: "jpeg",
  webp: "webp"
};

export async function runTextToImageGeneration(input: ImageProviderInput, provider: ImageProvider, signal?: AbortSignal): Promise<GenerationResponse> {
  const outputs = await runOutputBatch(
    input.count,
    () => generateSingleOutput(input, provider, signal),
    signal
  );
  if (signal?.aborted) {
    await discardBatchOutputs(outputs);
    throwIfAborted(signal);
  }

  const record = saveCompletedGenerationRecord(
    randomUUID(),
    {
      ...input,
      mode: "generate"
    },
    outputs
  );

  return {
    record
  };
}

export async function runReferenceImageGeneration(
  input: EditImageProviderInput,
  provider: ImageProvider,
  signal?: AbortSignal
): Promise<GenerationResponse> {
  const referenceAssets = await ensureReferenceAssetIds(input);
  let maskAssetId: string | undefined;
  try {
    maskAssetId = await ensureMaskAssetId(input);
  } catch (error) {
    await discardReferenceAssets(referenceAssets.createdAssetIds);
    throw error;
  }

  const createdMaskAssetId = input.maskDataUrl && !input.maskAssetId ? maskAssetId : undefined;
  const inputWithReferenceAssets: EditImageProviderInput & { maskAssetId?: string } = {
    ...input,
    referenceImages: referenceAssets.referenceImages,
    referenceAssetIds: referenceAssets.assetIds,
    referenceAssetId: referenceAssets.assetIds[0],
    maskAssetId
  };

  let outputs: BatchOutputResult[];
  try {
    outputs = await runOutputBatch(
      inputWithReferenceAssets.count,
      () => editSingleOutput(inputWithReferenceAssets, provider, signal),
      signal
    );
  } catch (error) {
    await discardReferenceAssets(referenceAssets.createdAssetIds);
    if (createdMaskAssetId) {
      await discardReferenceAsset(createdMaskAssetId);
    }
    throw error;
  }

  try {
    if (signal?.aborted) {
      await discardBatchOutputs(outputs);
      throwIfAborted(signal);
    }
    const record = saveCompletedGenerationRecord(
      randomUUID(),
      {
        ...inputWithReferenceAssets,
        mode: "edit"
      },
      outputs
    );

    return {
      record
    };
  } catch (error) {
    await discardReferenceAssets(referenceAssets.createdAssetIds);
    if (createdMaskAssetId) {
      await discardReferenceAsset(createdMaskAssetId);
    }
    await discardBatchOutputs(outputs);
    throw error;
  }
}

async function discardReferenceAssets(assetIds: string[]): Promise<void> {
  await Promise.all(assetIds.map((assetId) => discardReferenceAsset(assetId)));
}

export function createRunningTextToImageGeneration(input: ImageProviderInput): GenerationRecord {
  return createRunningGenerationRecord({
    ...input,
    mode: "generate"
  });
}

export async function createRunningReferenceImageGeneration(
  input: EditImageProviderInput,
  signal?: AbortSignal
): Promise<{ record: GenerationRecord; input: EditImageProviderInput & { maskAssetId?: string } }> {
  // A retry with the same client request id reuses the existing record; saving the reference
  // images first would leave assets that no record points at.
  const existing = input.clientRequestId ? readGenerationRecord(input.clientRequestId) : undefined;
  if (existing) {
    return { record: existing, input };
  }

  const referenceAssets = await ensureReferenceAssetIds(input);
  let maskAssetId: string | undefined;
  try {
    throwIfAborted(signal);
    maskAssetId = await ensureMaskAssetId(input);
    throwIfAborted(signal);
  } catch (error) {
    await discardReferenceAssets(referenceAssets.createdAssetIds);
    if (maskAssetId) {
      await discardReferenceAsset(maskAssetId);
    }
    throw error;
  }

  const inputWithReferenceAssets: EditImageProviderInput & { maskAssetId?: string } = {
    ...input,
    referenceImages: referenceAssets.referenceImages,
    referenceAssetIds: referenceAssets.assetIds,
    referenceAssetId: referenceAssets.assetIds[0],
    maskAssetId
  };

  try {
    throwIfAborted(signal);
    return {
      record: createRunningGenerationRecord({
        ...inputWithReferenceAssets,
        mode: "edit"
      }),
      input: inputWithReferenceAssets
    };
  } catch (error) {
    await discardReferenceAssets(referenceAssets.createdAssetIds);
    if (input.maskDataUrl && !input.maskAssetId && maskAssetId) {
      await discardReferenceAsset(maskAssetId);
    }
    throw error;
  }
}

export async function finishTextToImageGeneration(
  generationId: string,
  input: ImageProviderInput,
  provider: ImageProvider,
  signal?: AbortSignal
): Promise<GenerationRecord> {
  const outputs = await runOutputBatch(
    input.count,
    () => generateSingleOutput(input, provider, signal),
    signal
  );
  if (signal?.aborted) {
    await discardBatchOutputs(outputs);
    throwIfAborted(signal);
  }

  return completeGenerationRecord(
    generationId,
    {
      ...input,
      mode: "generate"
    },
    outputs
  );
}

export async function finishReferenceImageGeneration(
  generationId: string,
  input: EditImageProviderInput,
  provider: ImageProvider,
  signal?: AbortSignal
): Promise<GenerationRecord> {
  const outputs = await runOutputBatch(
    input.count,
    () => editSingleOutput(input, provider, signal),
    signal
  );
  if (signal?.aborted) {
    await discardBatchOutputs(outputs);
    throwIfAborted(signal);
  }

  return completeGenerationRecord(
    generationId,
    {
      ...input,
      mode: "edit"
    },
    outputs
  );
}

export function getGenerationRecord(generationId: string): GenerationRecord | undefined {
  return readGenerationRecord(generationId);
}

export function cancelGenerationRecord(generationId: string): GenerationRecord | undefined {
  return updateGenerationRecordStatus(generationId, "cancelled", CANCELLED_GENERATION_ERROR);
}

export function failGenerationRecord(generationId: string, error: string): GenerationRecord | undefined {
  return updateGenerationRecordStatus(generationId, "failed", sanitizeGenerationErrorMessage(error));
}

export function markInterruptedGenerationRecordsFailed(): void {
  db.update(generationRecords)
    .set({
      status: "failed",
      error: INTERRUPTED_GENERATION_ERROR
    })
    .where(inArray(generationRecords.status, ["pending", "running"]))
    .run();
}

async function ensureReferenceAssetIds(
  input: EditImageProviderInput
): Promise<{ assetIds: string[]; createdAssetIds: string[]; referenceImages: ReferenceImageInput[] }> {
  const referenceAssetIds: string[] = [];
  const createdAssetIds: string[] = [];

  try {
    for (const [index, referenceImage] of input.referenceImages.entries()) {
      const existingAssetId = persistedReferenceAssetId(input.referenceAssetIds?.[index]);
      if (existingAssetId) {
        referenceAssetIds.push(existingAssetId);
        continue;
      }

      const savedReferenceAsset = await saveReferenceImageInput(referenceImage);
      referenceAssetIds.push(savedReferenceAsset.id);
      createdAssetIds.push(savedReferenceAsset.id);
    }

    // Send the normalized stored files to the provider. This applies EXIF orientation and the
    // real MIME type even when the caller supplied a raw or mislabeled data URL. Mask requests
    // keep the caller's first reference (already normalized to the mask size); additional
    // references still need normalization.
    const referenceImages = await Promise.all(
      referenceAssetIds.map(async (assetId, index) => {
        if (input.maskDataUrl && index === 0) {
          return input.referenceImages[0];
        }

        const stored = await readStoredAsset(assetId);
        if (!stored) {
          throw new UserFacingAssetError(`参考图像资源不可用：${assetId}`);
        }

        return {
          dataUrl: `data:${stored.file.mimeType};base64,${stored.bytes.toString("base64")}`,
          fileName: stored.file.fileName
        };
      })
    );

    return { assetIds: referenceAssetIds, createdAssetIds, referenceImages };
  } catch (error) {
    // Saving is not atomic across files and rows, so a failed batch removes what it created.
    await Promise.all(createdAssetIds.map((assetId) => discardReferenceAsset(assetId)));
    throw error;
  }
}

async function ensureMaskAssetId(input: { maskDataUrl?: string; maskAssetId?: string }): Promise<string | undefined> {
  if (!input.maskDataUrl || input.maskAssetId) {
    return input.maskAssetId;
  }

  // The mask is stored after normalization so reruns reuse exactly the pixels the provider saw.
  const maskAsset = await saveReferenceImageInput({ dataUrl: input.maskDataUrl, fileName: "mask.png" });
  return maskAsset.id;
}

async function discardReferenceAsset(assetId: string): Promise<void> {
  const row = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (!row) {
    return;
  }

  db.delete(assets).where(eq(assets.id, assetId)).run();
  await localAssetStorage
    .deleteObject({ filePath: resolve(runtimePaths.dataDir, row.relativePath) })
    .catch(() => undefined);
}

function persistedReferenceAssetId(assetId: string | undefined): string | undefined {
  if (!assetId) {
    return undefined;
  }

  for (const candidateAssetId of persistedReferenceAssetIdCandidates(assetId)) {
    const asset = db.select({ id: assets.id }).from(assets).where(eq(assets.id, candidateAssetId)).get();
    if (asset?.id) {
      return asset.id;
    }
  }

  return undefined;
}

function persistedReferenceAssetIdCandidates(assetId: string): string[] {
  const trimmedAssetId = assetId.trim();
  const candidates = [trimmedAssetId];
  const tldrawAssetMatch = /^asset:(.+)$/u.exec(trimmedAssetId);
  if (tldrawAssetMatch?.[1]) {
    candidates.push(tldrawAssetMatch[1]);
  }

  return candidates.filter((candidate, index, values) => candidate && values.indexOf(candidate) === index);
}

export async function saveReferenceImageInput(input: ReferenceImageInput): Promise<GeneratedAsset> {
  const parsed = referenceDataUrlToBytes(input);
  const metadata = await readImageMetadata(parsed.bytes);
  if (!metadata) {
    throw new UserFacingAssetError("无法读取参考图像的尺寸，请确认文件是完整的图片。");
  }

  // The data URL can claim a different MIME than the bytes, so the stored file uses the real format.
  const mimeType = referenceMimeTypeForFormat(metadata.format);
  if (!mimeType) {
    throw new UserFacingAssetError("参考图像必须是 PNG、JPEG 或 WebP 格式。");
  }

  // EXIF orientation is applied before the file is stored so the asset matches its reported size.
  const normalized = await normalizeReferenceImage(parsed.bytes, metadata);
  const storedMimeType = referenceMimeTypeForFormat(normalized.format) ?? mimeType;
  const imageSize = { width: normalized.width, height: normalized.height };
  const assetId = randomUUID();
  const extension = extensionForMimeType(storedMimeType);
  const fileName = `${assetId}.${extension}`;
  const relativePath = `assets/${fileName}`;
  const filePath = resolve(runtimePaths.dataDir, relativePath);
  const createdAt = new Date().toISOString();

  await localAssetStorage.putObject({ filePath, bytes: normalized.bytes });
  db.insert(assets)
    .values({
      id: assetId,
      fileName,
      relativePath,
      mimeType: storedMimeType,
      width: imageSize.width,
      height: imageSize.height,
      createdAt
    })
    .run();

  return {
    id: assetId,
    url: `/api/assets/${assetId}`,
    fileName,
    mimeType: storedMimeType,
    width: imageSize.width,
    height: imageSize.height
  };
}

/**
 * Re-encodes images that carry a non-default EXIF orientation. The stored file is upright, so
 * asset dimensions and the bytes shown to users always agree. Other images keep their bytes.
 */
async function normalizeReferenceImage(
  bytes: Buffer,
  metadata: ImageMetadata
): Promise<{ bytes: Buffer; width: number; height: number; format: string }> {
  if (!metadata.orientation || metadata.orientation === 1) {
    return {
      bytes,
      width: metadata.autoOrient.width,
      height: metadata.autoOrient.height,
      format: metadata.format
    };
  }

  try {
    const pipeline = sharp(bytes).rotate();
    const oriented =
      metadata.format === "jpeg"
        ? pipeline.jpeg()
        : metadata.format === "webp"
          ? pipeline.webp()
          : pipeline.png();
    const { data, info } = await oriented.toBuffer({ resolveWithObject: true });
    return {
      bytes: data,
      width: info.width,
      height: info.height,
      format: info.format
    };
  } catch {
    throw new UserFacingAssetError("参考图像方向处理失败，请更换文件后重试。");
  }
}

function referenceMimeTypeForFormat(format: string): string | undefined {
  const normalized = format.toLowerCase();
  if (normalized === "png") {
    return "image/png";
  }
  if (normalized === "jpeg" || normalized === "jpg") {
    return "image/jpeg";
  }
  if (normalized === "webp") {
    return "image/webp";
  }
  return undefined;
}

function referenceDataUrlToBytes(input: ReferenceImageInput): { bytes: Buffer; mimeType: string } {
  const match = /^data:([^;,]+);base64,(.+)$/u.exec(input.dataUrl);
  if (!match) {
    throw new UserFacingAssetError("参考图像格式不受支持。");
  }

  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_REFERENCE_MIME_TYPES.has(mimeType)) {
    throw new UserFacingAssetError("参考图像必须是 PNG、JPEG 或 WebP 格式。");
  }

  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > MAX_REFERENCE_IMAGE_BYTES) {
    throw new UserFacingAssetError("参考图像不能超过 50MB。");
  }

  return {
    bytes,
    mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType
  };
}

function outputFormatForMime(mimeType: string | undefined): OutputFormat | undefined {
  if (mimeType === "image/png") {
    return "png";
  }
  if (mimeType === "image/jpeg") {
    return "jpeg";
  }
  if (mimeType === "image/webp") {
    return "webp";
  }
  return undefined;
}

function extensionForMimeType(mimeType: string): string {
  return mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1] || "png";
}

export function getStoredAssetFile(assetId: string): StoredAssetFile | undefined {
  const asset = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (!asset) {
    return undefined;
  }

  const filePath = resolve(runtimePaths.dataDir, asset.relativePath);
  if (!isInsideDirectory(filePath, runtimePaths.assetsDir)) {
    return undefined;
  }

  return {
    id: asset.id,
    fileName: asset.fileName,
    filePath,
    mimeType: asset.mimeType,
    cloud: toCloudAssetLocation(asset)
  };
}

export async function readStoredAsset(assetId: string): Promise<{ file: StoredAssetFile; bytes: Buffer } | undefined> {
  const file = getStoredAssetFile(assetId);
  if (!file) {
    return undefined;
  }

  try {
    return {
      file,
      bytes: await localAssetStorage.getObject({ filePath: file.filePath })
    };
  } catch {
    const bytes = await readCloudAsset(file.cloud);
    if (!bytes) {
      return undefined;
    }

    // Await the cache write: callers such as ZIP export stat the path immediately afterwards.
    await localAssetStorage.putObject({ filePath: file.filePath, bytes }).catch(() => undefined);
    return {
      file,
      bytes
    };
  }
}

/**
 * Builds a bounded JPEG data URL for the planning model. Canvas images stay full-resolution on
 * disk for generation; only this preview-sized copy is sent to the vision LLM.
 */
export async function readStoredAssetVisionDataUrl(
  assetId: string,
  maxEdge = 2048
): Promise<string | undefined> {
  const cacheKey = `${assetId}:${maxEdge}`;
  const cached = visionPreviewCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const asset = await readStoredAsset(assetId);
  if (!asset) {
    return undefined;
  }

  try {
    const bytes = await sharp(asset.bytes)
      .rotate()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true
      })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 85 })
      .toBuffer();
    const dataUrl = `data:image/jpeg;base64,${bytes.toString("base64")}`;
    visionPreviewCache.set(cacheKey, dataUrl);
    if (visionPreviewCache.size > VISION_PREVIEW_CACHE_LIMIT) {
      const oldest = visionPreviewCache.keys().next().value;
      if (oldest) {
        visionPreviewCache.delete(oldest);
      }
    }
    return dataUrl;
  } catch {
    return undefined;
  }
}

export async function readStoredAssetMetadata(assetId: string): Promise<AssetMetadataResponse | undefined> {
  const asset = await readStoredAsset(assetId);
  if (!asset) {
    return undefined;
  }

  const size = await readImageSize(asset.bytes);
  if (!size) {
    return undefined;
  }

  return {
    id: asset.file.id,
    width: size.width,
    height: size.height
  };
}

async function generateSingleOutput(input: ImageProviderInput, provider: ImageProvider, signal?: AbortSignal): Promise<BatchOutputResult> {
  const outputId = randomUUID();

  try {
    throwIfAborted(signal);
    const result = await callProviderWithRetry(
      () =>
        provider.generate(
          {
            ...input,
            count: 1
          },
          signal
        ),
      signal
    );
    throwIfAborted(signal);

    const providerImage = result.images[0];
    if (!providerImage) {
      throw new ProviderError("unsupported_provider_behavior", "上游图像服务没有返回图像结果。", 502);
    }

    const saved = await saveProviderImage(providerImage, input, signal);

    return {
      id: outputId,
      status: "succeeded",
      asset: saved.asset,
      cloudStorage: saved.cloudStorage
    };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }

    return {
      id: outputId,
      status: "failed",
      error: errorToMessage(error)
    };
  }
}

async function editSingleOutput(input: EditImageProviderInput, provider: ImageProvider, signal?: AbortSignal): Promise<BatchOutputResult> {
  const outputId = randomUUID();

  try {
    throwIfAborted(signal);
    const result = await callProviderWithRetry(
      () =>
        provider.edit(
          {
            ...input,
            count: 1
          },
          signal
        ),
      signal
    );
    throwIfAborted(signal);

    const providerImage = result.images[0];
    if (!providerImage) {
      throw new ProviderError("unsupported_provider_behavior", "上游图像服务没有返回图像结果。", 502);
    }

    const saved = await saveProviderImage(providerImage, input, signal);

    return {
      id: outputId,
      status: "succeeded",
      asset: saved.asset,
      cloudStorage: saved.cloudStorage
    };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }

    return {
      id: outputId,
      status: "failed",
      error: errorToMessage(error)
    };
  }
}

/**
 * Stores one provider image locally and in the configured cloud storage.
 *
 * The asset row is written later, together with the generation record. If the run is cancelled
 * before that happens nothing references the file, so an aborted save removes what it wrote.
 */
async function saveProviderImage(image: ProviderImage, input: ImageProviderInput, signal?: AbortSignal): Promise<SavedProviderImage> {
  throwIfAborted(signal);

  const assetId = randomUUID();
  const bytes = Buffer.from(image.b64Json, "base64");
  const imageMetadata = await readImageMetadata(bytes);

  if (!imageMetadata) {
    throw new ProviderError("unsupported_provider_behavior", "Generated image dimensions could not be read.", 502);
  }

  // Trust the actual bytes over the requested format; providers do not always honor the request.
  const detectedFormat = outputFormatsByImageFormat[imageMetadata.format];
  if (!detectedFormat) {
    throw new ProviderError(
      "unsupported_provider_behavior",
      `图像服务返回了不受支持的格式：${imageMetadata.format}。请改用 PNG、JPEG 或 WebP。`,
      502
    );
  }
  const outputFormat = detectedFormat;
  const fileName = `${assetId}.${outputFormat === "jpeg" ? "jpg" : outputFormat}`;
  const relativePath = `assets/${fileName}`;
  const filePath = resolve(runtimePaths.dataDir, relativePath);
  const mimeType = mimeTypes[outputFormat];
  const uploadTarget = prepareCloudUpload(fileName, new Date().toISOString());

  throwIfAborted(signal);
  await localAssetStorage.putObject({ filePath, bytes });

  let cloudStorage: AssetCloudStorageRecord | undefined;
  try {
    cloudStorage = await uploadAssetToCloud(uploadTarget, bytes, mimeType, signal);
  } catch (error) {
    if (!isAbortError(error)) {
      throw error;
    }

    await discardUnrecordedAsset({ fileName, cloud: uploadTarget && cloudStorageBase(uploadTarget) });
    throw error;
  }

  if (signal?.aborted) {
    await discardUnrecordedAsset({
      fileName,
      cloud: cloudStorage?.status === "uploaded" ? cloudStorage : uploadTarget && cloudStorageBase(uploadTarget)
    });
    throwIfAborted(signal);
  }

  return {
    asset: {
      id: assetId,
      url: `/api/assets/${assetId}`,
      fileName,
      mimeType,
      width: imageMetadata.width,
      height: imageMetadata.height,
      cloud: toGeneratedAssetCloud(cloudStorage)
    },
    cloudStorage
  };
}

async function readImageSize(bytes: Buffer): Promise<ImageSize | undefined> {
  return readImageMetadata(bytes);
}

async function readImageMetadata(bytes: Buffer): Promise<ImageMetadata | undefined> {
  try {
    const metadata = await sharp(bytes).metadata();
    if (!metadata.width || !metadata.height || !metadata.format) {
      return undefined;
    }

    return {
      width: metadata.width,
      height: metadata.height,
      format: metadata.format,
      orientation: metadata.orientation,
      autoOrient: {
        width: metadata.autoOrient?.width ?? metadata.width,
        height: metadata.autoOrient?.height ?? metadata.height
      }
    };
  } catch {
    return undefined;
  }
}

function createRunningGenerationRecord(input: PersistedGenerationInput): GenerationRecord {
  const createdAt = new Date().toISOString();
  const generationId = input.clientRequestId || randomUUID();
  const existing = readGenerationRecord(generationId);
  if (existing) {
    return existing;
  }

  const referenceAssetIds = input.referenceAssetIds ?? (input.referenceAssetId ? [input.referenceAssetId] : []);
  const primaryReferenceAssetId = referenceAssetIds[0] ?? input.referenceAssetId;

  db.insert(generationRecords)
    .values({
      id: generationId,
      mode: input.mode,
      prompt: input.originalPrompt,
      effectivePrompt: input.prompt,
      presetId: input.presetId,
      width: input.size.width,
      height: input.size.height,
      quality: input.quality,
      outputFormat: input.outputFormat,
      count: input.count,
      status: "running",
      error: null,
      referenceAssetId: primaryReferenceAssetId ?? null,
      maskAssetId: input.maskAssetId ?? null,
      ...maskUsedColumn(input),
      ...transparentBackgroundColumn(input),
      agentPlanId: input.agentPlanId ?? null,
      agentRunId: input.agentRunId ?? null,
      agentJobId: input.agentJobId ?? null,
      createdAt
    })
    .run();

  referenceAssetIds.forEach((assetId, position) => {
    db.insert(generationReferenceAssets)
      .values({
        generationId,
        assetId,
        position,
        createdAt
      })
      .run();
  });

  return {
    id: generationId,
    mode: input.mode,
    prompt: input.originalPrompt,
    effectivePrompt: input.prompt,
    presetId: input.presetId,
    size: input.size,
    quality: input.quality,
    outputFormat: input.outputFormat,
    count: input.count,
    status: "running",
    referenceAssetIds: referenceAssetIds.length > 0 ? referenceAssetIds : undefined,
    referenceAssetId: primaryReferenceAssetId,
    maskAssetId: input.maskAssetId,
    maskUsed: recordMaskUsed(input),
    transparentBackground: recordTransparentBackground(input),
    createdAt,
    outputs: []
  };
}

function completeGenerationRecord(generationId: string, input: PersistedGenerationInput, outputs: BatchOutputResult[]): GenerationRecord {
  const existing = readGenerationRecord(generationId);
  if (existing && isTerminalGenerationStatus(existing.status)) {
    return existing;
  }

  const successCount = outputs.filter((output) => output.status === "succeeded").length;
  const failureCount = outputs.length - successCount;
  const status = resolveGenerationStatus(successCount, failureCount);
  const error = failureCount > 0 ? `${failureCount} images failed.` : undefined;
  const referenceAssetIds = input.referenceAssetIds ?? (input.referenceAssetId ? [input.referenceAssetId] : []);
  const primaryReferenceAssetId = referenceAssetIds[0] ?? input.referenceAssetId;
  const recordedOutputFormat =
    outputFormatForMime(outputs.find((output) => output.status === "succeeded" && output.asset)?.asset?.mimeType) ??
    input.outputFormat;

  // Database readers must never see a terminal record before its assets/outputs exist.
  db.transaction((tx) => {
    tx.update(generationRecords)
      .set({
        status,
        error: error ?? null,
        outputFormat: recordedOutputFormat,
        referenceAssetId: primaryReferenceAssetId ?? null
      })
      .where(eq(generationRecords.id, generationId))
      .run();

    tx.delete(generationOutputs).where(eq(generationOutputs.generationId, generationId)).run();

    insertGenerationOutputs(generationId, outputs, tx);
  });

  return readGenerationRecord(generationId) ?? {
    id: generationId,
    mode: input.mode,
    prompt: input.originalPrompt,
    effectivePrompt: input.prompt,
    presetId: input.presetId,
    size: input.size,
    quality: input.quality,
    outputFormat: recordedOutputFormat,
    count: input.count,
    status,
    error,
    referenceAssetIds: referenceAssetIds.length > 0 ? referenceAssetIds : undefined,
    referenceAssetId: primaryReferenceAssetId,
    maskAssetId: input.maskAssetId,
    maskUsed: recordMaskUsed(input),
    transparentBackground: recordTransparentBackground(input),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    outputs: outputs.map(toGenerationOutput)
  };
}

function saveCompletedGenerationRecord(generationId: string, input: PersistedGenerationInput, outputs: BatchOutputResult[]): GenerationRecord {
  const createdAt = new Date().toISOString();
  // Providers do not always return the requested format, so the record follows the real asset.
  const recordedOutputFormat =
    outputFormatForMime(outputs.find((output) => output.status === "succeeded" && output.asset)?.asset?.mimeType) ??
    input.outputFormat;
  const successCount = outputs.filter((output) => output.status === "succeeded").length;
  const failureCount = outputs.length - successCount;
  const status = resolveGenerationStatus(successCount, failureCount);
  const error = failureCount > 0 ? `${failureCount} 张图像生成失败。` : undefined;

  const referenceAssetIds = input.referenceAssetIds ?? (input.referenceAssetId ? [input.referenceAssetId] : []);
  const primaryReferenceAssetId = referenceAssetIds[0] ?? input.referenceAssetId;

  db.transaction((tx) => {
    tx.insert(generationRecords)
      .values({
        id: generationId,
        mode: input.mode,
        prompt: input.originalPrompt,
        effectivePrompt: input.prompt,
        presetId: input.presetId,
        width: input.size.width,
        height: input.size.height,
        quality: input.quality,
        outputFormat: recordedOutputFormat,
        count: input.count,
        status,
        error,
        referenceAssetId: primaryReferenceAssetId ?? null,
        maskAssetId: input.maskAssetId ?? null,
        ...maskUsedColumn(input),
        ...transparentBackgroundColumn(input),
        agentPlanId: input.agentPlanId ?? null,
        agentRunId: input.agentRunId ?? null,
        agentJobId: input.agentJobId ?? null,
        createdAt
      })
      .run();

    referenceAssetIds.forEach((assetId, position) => {
      tx.insert(generationReferenceAssets)
        .values({
          generationId,
          assetId,
          position,
          createdAt
        })
        .run();
    });

    insertGenerationOutputs(generationId, outputs, tx);
  });

  return {
    id: generationId,
    mode: input.mode,
    prompt: input.originalPrompt,
    effectivePrompt: input.prompt,
    presetId: input.presetId,
    size: input.size,
    quality: input.quality,
    outputFormat: recordedOutputFormat,
    count: input.count,
    status,
    error,
    referenceAssetIds: referenceAssetIds.length > 0 ? referenceAssetIds : undefined,
    referenceAssetId: primaryReferenceAssetId,
    maskAssetId: input.maskAssetId,
    maskUsed: recordMaskUsed(input),
    transparentBackground: recordTransparentBackground(input),
    createdAt,
    outputs: outputs.map(toGenerationOutput)
  };
}

type GenerationWriteDb = Pick<typeof db, "insert">;

function insertGenerationOutputs(generationId: string, outputs: BatchOutputResult[], database: GenerationWriteDb = db): void {
  const createdAt = new Date().toISOString();

  for (const output of outputs) {
    if (output.asset) {
      database.insert(assets)
        .values({
          id: output.asset.id,
          fileName: output.asset.fileName,
          relativePath: `assets/${output.asset.fileName}`,
          mimeType: output.asset.mimeType,
          width: output.asset.width,
          height: output.asset.height,
          cloudProvider: output.cloudStorage?.provider ?? null,
          cloudBucket: output.cloudStorage?.bucket ?? null,
          cloudRegion: output.cloudStorage?.region ?? null,
          cloudObjectKey: output.cloudStorage?.objectKey ?? null,
          cloudStatus: output.cloudStorage?.status ?? null,
          cloudError: output.cloudStorage?.error ?? null,
          cloudUploadedAt: output.cloudStorage?.uploadedAt ?? null,
          cloudEtag: output.cloudStorage?.etag ?? null,
          cloudRequestId: output.cloudStorage?.requestId ?? null,
          cloudEndpoint: output.cloudStorage?.endpoint ?? null,
          cloudForcePathStyle: output.cloudStorage?.provider === "s3" ? (output.cloudStorage.forcePathStyle ? 1 : 0) : null,
          createdAt
        })
        .run();
    }

    database.insert(generationOutputs)
      .values({
        id: output.id,
        generationId,
        status: output.status,
        assetId: output.asset?.id ?? null,
        error: output.error ?? null,
        createdAt
      })
      .run();
  }
}

/** Leaves the column NULL for ordinary edits so their rows stay identical to records without a mask. */
function maskUsedColumn(input: PersistedGenerationInput): { maskUsed?: number } {
  return hasMask(input) ? { maskUsed: 1 } : {};
}

/** Records built before the database row is read back report the flag the same way stored records do. */
function recordMaskUsed(input: PersistedGenerationInput): boolean {
  return hasMask(input);
}

function hasMask(input: PersistedGenerationInput): boolean {
  return Boolean(input.maskDataUrl);
}

/** New rows store an explicit 0 or 1; rows written before this option existed read as 0. */
function transparentBackgroundColumn(input: PersistedGenerationInput): { transparentBackground: number } {
  return { transparentBackground: input.transparentBackground === true ? 1 : 0 };
}

function recordTransparentBackground(input: PersistedGenerationInput): boolean {
  return input.transparentBackground === true;
}

function updateGenerationRecordStatus(
  generationId: string,
  status: Extract<GenerationStatus, "cancelled" | "failed">,
  error: string
): GenerationRecord | undefined {
  const existing = readGenerationRecord(generationId);
  if (!existing) {
    return undefined;
  }

  if (isTerminalGenerationStatus(existing.status)) {
    return existing;
  }

  db.update(generationRecords)
    .set({
      status,
      error
    })
    .where(eq(generationRecords.id, generationId))
    .run();

  return readGenerationRecord(generationId);
}

function isTerminalGenerationStatus(status: GenerationStatus): boolean {
  return status === "succeeded" || status === "partial" || status === "failed" || status === "cancelled";
}

function readGenerationRecord(generationId: string): GenerationRecord | undefined {
  const record = db.select().from(generationRecords).where(eq(generationRecords.id, generationId)).get();
  if (!record) {
    return undefined;
  }

  const outputRows = db
    .select()
    .from(generationOutputs)
    .where(eq(generationOutputs.generationId, generationId))
    .orderBy(generationOutputs.createdAt)
    .all();
  const referenceRows = db
    .select()
    .from(generationReferenceAssets)
    .where(eq(generationReferenceAssets.generationId, generationId))
    .all()
    .sort((left, right) => left.position - right.position);
  const assetIds = outputRows.flatMap((output) => (output.assetId ? [output.assetId] : []));
  const assetRows = assetIds.length > 0 ? db.select().from(assets).where(inArray(assets.id, assetIds)).all() : [];
  const assetById = new Map(assetRows.map((asset) => [asset.id, asset]));
  const referenceAssetIds = referenceRows.map((referenceRow) => referenceRow.assetId);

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
    referenceAssetIds: referenceAssetIds.length > 0 ? referenceAssetIds : record.referenceAssetId ? [record.referenceAssetId] : undefined,
    referenceAssetId: record.referenceAssetId ?? undefined,
    maskAssetId: record.maskAssetId ?? undefined,
    // Rows written before mask editing existed have no value here, which means no mask was used.
    maskUsed: record.maskUsed === 1,
    // Rows written before transparent background support existed have no value here.
    transparentBackground: record.transparentBackground === 1,
    createdAt: record.createdAt,
    outputs: outputRows.map((output) => ({
      id: output.id,
      status: output.status as OutputStatus,
      asset: output.assetId ? toGeneratedAsset(assetById.get(output.assetId)) : undefined,
      error: output.error ?? undefined
    }))
  };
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

function resolveGenerationStatus(successCount: number, failureCount: number): GenerationStatus {
  if (successCount > 0 && failureCount > 0) {
    return "partial";
  }
  if (successCount > 0) {
    return "succeeded";
  }
  return "failed";
}

function toGenerationOutput(output: BatchOutputResult): GenerationOutput {
  return {
    id: output.id,
    status: output.status,
    asset: output.asset,
    error: output.error
  };
}

function prepareCloudUpload(fileName: string, createdAt: string): CloudUploadTarget | undefined {
  const active = getActiveCloudStorageConfig();
  if (!active) {
    return undefined;
  }

  const objectKey = buildCloudObjectKey(active.config.keyPrefix, fileName, createdAt);
  return active.provider === "cos"
    ? { provider: "cos", config: active.config, objectKey }
    : { provider: "s3", config: active.config, objectKey };
}

/** Uploads the asset; cloud failures become a "failed" record so generation still succeeds locally. */
async function uploadAssetToCloud(
  target: CloudUploadTarget | undefined,
  bytes: Buffer,
  mimeType: string,
  signal?: AbortSignal
): Promise<AssetCloudStorageRecord | undefined> {
  if (!target) {
    return undefined;
  }

  throwIfAborted(signal);

  const adapter = createTargetAdapter(cloudStorageBase(target));
  if (!adapter) {
    return undefined;
  }

  try {
    const result = await adapter.putObject({ key: target.objectKey, bytes, mimeType, signal });
    return {
      ...cloudStorageBase(target),
      status: "uploaded",
      uploadedAt: new Date().toISOString(),
      etag: result.etag,
      requestId: result.requestId
    };
  } catch (error) {
    if (signal?.aborted) {
      // The caller cleans up; a cancelled upload must not be recorded as a plain cloud failure.
      throw error;
    }

    return {
      ...cloudStorageBase(target),
      status: "failed",
      error: storageErrorMessage(error)
    };
  } finally {
    adapter.destroy();
  }
}

function cloudStorageBase(target: CloudUploadTarget): CloudObjectLocation {
  return {
    provider: target.provider,
    bucket: target.config.bucket,
    region: target.config.region,
    objectKey: target.objectKey,
    endpoint: target.provider === "s3" ? target.config.endpoint : undefined,
    forcePathStyle: target.provider === "s3" ? target.config.forcePathStyle : undefined
  };
}

function createTargetAdapter(
  location: CloudObjectLocation,
  timeoutMs?: number
): CosAssetStorageAdapter | S3CompatibleAssetStorageAdapter | undefined {
  const active = getActiveCloudStorageConfig();
  if (!active || active.provider !== location.provider) {
    return undefined;
  }

  if (active.provider === "cos" && location.provider === "cos") {
    return new CosAssetStorageAdapter(active.config, { timeoutMs });
  }

  if (active.provider === "s3" && location.provider === "s3") {
    return new S3CompatibleAssetStorageAdapter(
      {
        ...active.config,
        bucket: location.bucket,
        region: location.region,
        endpoint: location.endpoint ?? active.config.endpoint,
        forcePathStyle: location.forcePathStyle ?? active.config.forcePathStyle
      },
      { timeoutMs }
    );
  }

  return undefined;
}

/**
 * Best-effort removal of a stored asset that no database row references, for example when a
 * generation is cancelled after the file was written. Failures are ignored because the caller
 * is already finishing a cancellation.
 */
async function discardUnrecordedAsset(input: { fileName: string; cloud?: CloudObjectLocation }): Promise<void> {
  try {
    await localAssetStorage.deleteObject({ filePath: resolve(runtimePaths.dataDir, `assets/${input.fileName}`) });
  } catch {
    // Ignore cleanup failures; an unreferenced file is harmless and can be removed manually.
  }

  const cloud = input.cloud;
  if (!cloud) {
    return;
  }

  // The cloud object is deleted even when the upload was interrupted, because COS uploads
  // cannot be aborted in flight and may still complete on the server.
  const adapter = createTargetAdapter(cloud, CLOUD_STORAGE_CLEANUP_TIMEOUT_MS);
  if (!adapter) {
    return;
  }

  const key = cloud.objectKey;
  try {
    if (adapter instanceof CosAssetStorageAdapter) {
      await adapter.deleteObject({ bucket: cloud.bucket, region: cloud.region, key });
    } else {
      await adapter.deleteObject({
        bucket: cloud.bucket,
        region: cloud.region,
        key,
        endpoint: cloud.endpoint ?? "",
        forcePathStyle: Boolean(cloud.forcePathStyle)
      });
    }
  } catch {
    // Ignore cleanup failures.
  } finally {
    adapter.destroy();
  }
}

async function readCloudAsset(location: StoredCloudAssetLocation | undefined): Promise<Buffer | undefined> {
  const active = getActiveCloudStorageConfig();
  if (!location || !active || location.provider !== active.provider) {
    return undefined;
  }

  const adapter =
    active.provider === "cos" && location.provider === "cos"
      ? new CosAssetStorageAdapter(active.config)
      : active.provider === "s3" && location.provider === "s3"
        ? new S3CompatibleAssetStorageAdapter({
            ...active.config,
            bucket: location.bucket,
            region: location.region,
            endpoint: location.endpoint,
            forcePathStyle: location.forcePathStyle
          })
        : undefined;
  if (!adapter) {
    return undefined;
  }

  try {
    return await adapter.getObject(location as CosAssetLocation & S3AssetLocation);
  } catch {
    return undefined;
  } finally {
    adapter.destroy();
  }
}

function toCloudAssetLocation(asset: typeof assets.$inferSelect): StoredCloudAssetLocation | undefined {
  if (
    (asset.cloudProvider !== "cos" && asset.cloudProvider !== "s3") ||
    asset.cloudStatus !== "uploaded" ||
    !asset.cloudBucket ||
    !asset.cloudRegion ||
    !asset.cloudObjectKey
  ) {
    return undefined;
  }

  if (asset.cloudProvider === "cos") {
    return {
      provider: "cos",
      bucket: asset.cloudBucket,
      region: asset.cloudRegion,
      key: asset.cloudObjectKey
    };
  }

  if (!asset.cloudEndpoint) {
    return undefined;
  }

  return {
    provider: "s3",
    bucket: asset.cloudBucket,
    region: asset.cloudRegion,
    key: asset.cloudObjectKey,
    endpoint: asset.cloudEndpoint,
    forcePathStyle: asset.cloudForcePathStyle === 1
  };
}

function toGeneratedAssetCloud(cloudStorage: AssetCloudStorageRecord | undefined): GeneratedAssetCloudInfo | undefined {
  if (!cloudStorage) {
    return undefined;
  }

  return {
    provider: cloudStorage.provider,
    status: cloudStorage.status,
    lastError: cloudStorage.error,
    uploadedAt: cloudStorage.uploadedAt
  };
}

/**
 * Runs one batch of outputs. When the batch is abandoned because the run was cancelled, assets
 * that were already stored are removed: the generation record ends as cancelled and never
 * references them.
 */
async function discardBatchOutputs(outputs: BatchOutputResult[]): Promise<void> {
  await Promise.all(
    outputs
      .filter((output) => output.status === "succeeded" && output.asset)
      .map((output) =>
        discardUnrecordedAsset({
          fileName: output.asset?.fileName ?? "",
          cloud: output.cloudStorage?.status === "uploaded" ? output.cloudStorage : undefined
        })
      )
  );
}

async function runOutputBatch(
  count: number,
  mapper: () => Promise<BatchOutputResult>,
  signal?: AbortSignal
): Promise<BatchOutputResult[]> {
  const storedOutputs: BatchOutputResult[] = [];

  try {
    return await mapWithConcurrency(
      Array.from({ length: count }, (_, index) => index),
      BATCH_CONCURRENCY,
      async () => {
        const result = await mapper();
        if (result.asset) {
          storedOutputs.push(result);
        }
        return result;
      }
    );
  } catch (error) {
    if (signal?.aborted) {
      await Promise.all(
        storedOutputs.map((output) =>
          discardUnrecordedAsset({
            fileName: output.asset?.fileName ?? "",
            cloud: output.cloudStorage?.status === "uploaded" ? output.cloudStorage : undefined
          })
        )
      );
    }

    throw error;
  }
}

async function mapWithConcurrency<T, TResult>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<TResult>
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;
  let firstError: unknown;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      try {
        results[currentIndex] = await mapper(items[currentIndex]);
      } catch (error) {
        // Keep draining the other workers so abort cleanup sees every output that was saved.
        firstError ??= error;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  if (firstError !== undefined) {
    throw firstError;
  }
  return results;
}

async function callProviderWithRetry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= TRANSIENT_PROVIDER_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      throwIfAborted(signal);
      return await operation();
    } catch (error) {
      if (signal?.aborted || !isTransientProviderError(error)) {
        throw error;
      }

      lastError = error;
      const delayMs = TRANSIENT_PROVIDER_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) {
        break;
      }

      await delay(delayMs, signal);
    }
  }

  throw lastError;
}

function isTransientProviderError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) {
    return false;
  }

  if (error.status === 429 || error.status === 503 || error.status === 504) {
    return true;
  }

  return (
    error.status === 502 &&
    /stream disconnected|connection|timeout|temporar|upstream/iu.test(error.message)
  );
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);

  await new Promise<void>((resolve, reject) => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const abort = (): void => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };

    timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", abort, { once: true });
  });
}

function errorToMessage(error: unknown): string {
  if (error instanceof ProviderError) {
    return sanitizeGenerationErrorMessage(error.message);
  }
  if (error instanceof Error && error.message) {
    return sanitizeGenerationErrorMessage(error.message);
  }
  return "图像生成失败，请重试。";
}

function sanitizeGenerationErrorMessage(message: string): string {
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "sk-[redacted]")
    .trim()
    .slice(0, 1200);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function isInsideDirectory(filePath: string, directory: string): boolean {
  const localPath = relative(directory, filePath);
  return Boolean(localPath) && !localPath.startsWith("..") && !isAbsolute(localPath);
}
