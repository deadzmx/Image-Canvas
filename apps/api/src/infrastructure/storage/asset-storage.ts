import { randomUUID } from "node:crypto";
import { rm, readFile, writeFile } from "node:fs/promises";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import COS from "cos-nodejs-sdk-v5";

export interface AssetStorageAdapter<TPutInput, TLocation> {
  putObject(input: TPutInput): Promise<AssetStoragePutResult>;
  getObject(location: TLocation): Promise<Buffer>;
  deleteObject(location: TLocation): Promise<void>;
  /** Releases sockets held by the adapter. Call it when the adapter is no longer needed. */
  destroy(): void;
}

export interface AssetStorageAdapterOptions {
  /** Upper bound for one storage request, including reading the response body. */
  timeoutMs?: number;
}

// Cloud SDKs do not time out by default, so a stalled peer would hang the request forever.
export const CLOUD_STORAGE_REQUEST_TIMEOUT_MS = 120_000;
// Shorter bound for the settings-dialog test upload and for best-effort cleanup deletes.
export const CLOUD_STORAGE_CLEANUP_TIMEOUT_MS = 30_000;
const CLOUD_STORAGE_CONNECTION_TIMEOUT_MS = 10_000;

export class AssetStorageTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Cloud storage request timed out after ${timeoutMs} ms.`);
    this.name = "AssetStorageTimeoutError";
  }
}

export interface AssetStoragePutResult {
  etag?: string;
  requestId?: string;
}

export interface LocalAssetPutInput {
  filePath: string;
  bytes: Buffer;
}

export interface LocalAssetLocation {
  filePath: string;
}

export interface CosStorageAdapterConfig {
  secretId: string;
  secretKey: string;
  bucket: string;
  region: string;
  keyPrefix: string;
}

export interface CosAssetPutInput {
  key: string;
  bytes: Buffer;
  mimeType: string;
  /** Cancels the upload; the adapter rejects with an AbortError once it fires. */
  signal?: AbortSignal;
}

export interface CosAssetLocation {
  bucket: string;
  region: string;
  key: string;
}

export interface S3StorageAdapterConfig {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
  keyPrefix: string;
  endpoint: string;
  forcePathStyle: boolean;
}

export interface S3AssetPutInput {
  key: string;
  bytes: Buffer;
  mimeType: string;
  /** Cancels the upload; the adapter rejects with an AbortError once it fires. */
  signal?: AbortSignal;
}

export interface S3AssetLocation {
  bucket: string;
  region: string;
  key: string;
  endpoint: string;
  forcePathStyle: boolean;
}

export class LocalAssetStorageAdapter implements AssetStorageAdapter<LocalAssetPutInput, LocalAssetLocation> {
  async putObject(input: LocalAssetPutInput): Promise<AssetStoragePutResult> {
    await writeFile(input.filePath, input.bytes);
    return {};
  }

  async getObject(location: LocalAssetLocation): Promise<Buffer> {
    return readFile(location.filePath);
  }

  async deleteObject(location: LocalAssetLocation): Promise<void> {
    await rm(location.filePath, { force: true });
  }

  destroy(): void {}
}

export class CosAssetStorageAdapter implements AssetStorageAdapter<CosAssetPutInput, CosAssetLocation> {
  private readonly client: COS;

  private readonly timeoutMs: number;

  constructor(private readonly config: CosStorageAdapterConfig, options: AssetStorageAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CLOUD_STORAGE_REQUEST_TIMEOUT_MS;
    // Timeout is in milliseconds and is passed to the underlying request as its header timeout.
    // KeepAlive is off because adapters are short lived; the overall deadline below is enforced separately.
    this.client = new COS({
      SecretId: config.secretId,
      SecretKey: config.secretKey,
      Protocol: "https:",
      Timeout: this.timeoutMs,
      KeepAlive: false
    });
  }

  async putObject(input: CosAssetPutInput): Promise<AssetStoragePutResult> {
    const result = await this.withTimeout(
      () =>
        this.client.putObject({
          Bucket: this.config.bucket,
          Region: this.config.region,
          Key: input.key,
          Body: input.bytes,
          ContentLength: input.bytes.length,
          ContentType: input.mimeType
        }),
      input.signal
    );

    return {
      etag: result.ETag,
      requestId: result.RequestId
    };
  }

  async getObject(location: CosAssetLocation): Promise<Buffer> {
    const result = await this.withTimeout(() =>
      this.client.getObject({
        Bucket: location.bucket,
        Region: location.region,
        Key: location.key
      })
    );

    return Buffer.isBuffer(result.Body) ? result.Body : Buffer.from(result.Body);
  }

  async deleteObject(location: CosAssetLocation): Promise<void> {
    await this.withTimeout(() =>
      this.client.deleteObject({
        Bucket: location.bucket,
        Region: location.region,
        Key: location.key
      })
    );
  }

  destroy(): void {
    // KeepAlive is disabled, so sockets close with each response and there is nothing to release.
  }

  private withTimeout<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withStorageTimeout(this.timeoutMs, operation, signal);
  }

  async testConfig(): Promise<void> {
    const key = buildCosObjectKey(this.config.keyPrefix, `.storage-test-${randomUUID()}.txt`, new Date().toISOString());
    await this.putObject({
      key,
      bytes: Buffer.from("gpt-image-canvas storage test\n", "utf8"),
      mimeType: "text/plain; charset=utf-8"
    });
    await this.deleteObject({
      bucket: this.config.bucket,
      region: this.config.region,
      key
    });
  }
}

export class S3CompatibleAssetStorageAdapter implements AssetStorageAdapter<S3AssetPutInput, S3AssetLocation> {
  private readonly client: S3Client;
  private readonly timeoutMs: number;

  constructor(private readonly config: S3StorageAdapterConfig, options: AssetStorageAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CLOUD_STORAGE_REQUEST_TIMEOUT_MS;
    // The SDK has no default timeouts. These bound connection setup and the wait for response
    // headers; `withTimeout` bounds the whole operation, including reading the response body.
    this.client = new S3Client({
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      },
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      region: config.region || "auto",
      requestHandler: {
        connectionTimeout: Math.min(CLOUD_STORAGE_CONNECTION_TIMEOUT_MS, this.timeoutMs),
        requestTimeout: this.timeoutMs,
        // The handler only warns when its requestTimeout fires; `withTimeout` reports the failure instead.
        logger: silentLogger
      }
    });
  }

  async putObject(input: S3AssetPutInput): Promise<AssetStoragePutResult> {
    const result = await this.withTimeout(
      () =>
        this.client.send(
          new PutObjectCommand({
            Bucket: this.config.bucket,
            Key: input.key,
            Body: input.bytes,
            ContentLength: input.bytes.length,
            ContentType: input.mimeType
          }),
          input.signal ? { abortSignal: input.signal } : undefined
        ),
      input.signal
    );

    return {
      etag: result.ETag,
      requestId: result.$metadata.requestId
    };
  }

  async getObject(location: S3AssetLocation): Promise<Buffer> {
    return this.withTimeout(async () => {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: location.bucket,
          Key: location.key
        })
      );

      return bodyToBuffer(result.Body);
    });
  }

  async deleteObject(location: S3AssetLocation): Promise<void> {
    await this.withTimeout(() =>
      this.client.send(
        new DeleteObjectCommand({
          Bucket: location.bucket,
          Key: location.key
        })
      )
    );
  }

  async testConfig(): Promise<void> {
    const key = buildCloudObjectKey(this.config.keyPrefix, `.storage-test-${randomUUID()}.txt`, new Date().toISOString());
    await this.putObject({
      key,
      bytes: Buffer.from("gpt-image-canvas storage test\n", "utf8"),
      mimeType: "text/plain; charset=utf-8"
    });
    await this.deleteObject({
      bucket: this.config.bucket,
      endpoint: this.config.endpoint,
      forcePathStyle: this.config.forcePathStyle,
      region: this.config.region,
      key
    });
  }

  destroy(): void {
    // Releases the keep-alive sockets owned by this client's HTTP handler.
    this.client.destroy();
  }

  private withTimeout<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withStorageTimeout(this.timeoutMs, operation, signal, () => this.destroy());
  }
}

/**
 * Races a storage operation against a deadline and an optional abort signal. `onTimeout` should
 * tear down the underlying connection so a stalled peer cannot keep the socket open after the
 * caller has given up.
 */
async function withStorageTimeout<T>(
  timeoutMs: number,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  onTimeout?: () => void
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener = (): void => undefined;
  const interrupt = new Promise<never>((_resolve, reject) => {
    const abort = (): void => reject(abortError());
    timeoutId = setTimeout(() => {
      onTimeout?.();
      reject(new AssetStorageTimeoutError(timeoutMs));
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        abort();
        return;
      }

      signal.addEventListener("abort", abort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", abort);
    }
  });

  try {
    return await Promise.race([operation(), interrupt]);
  } finally {
    clearTimeout(timeoutId);
    removeAbortListener();
  }
}

const silentLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined
};

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

export function buildCosObjectKey(keyPrefix: string, fileName: string, createdAt: string): string {
  return buildCloudObjectKey(keyPrefix, fileName, createdAt);
}

export function buildCloudObjectKey(keyPrefix: string, fileName: string, createdAt: string): string {
  const date = new Date(createdAt);
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const year = String(safeDate.getUTCFullYear()).padStart(4, "0");
  const month = String(safeDate.getUTCMonth() + 1).padStart(2, "0");
  const normalizedPrefix = normalizeKeyPrefix(keyPrefix);
  return [normalizedPrefix, year, month, fileName].filter(Boolean).join("/");
}

export function normalizeKeyPrefix(value: string | undefined): string {
  const normalized = (value ?? "gpt-image-canvas/assets")
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "")
    .replace(/\/{2,}/gu, "/");

  return normalized || "gpt-image-canvas/assets";
}

export function storageErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }

  return "Cloud storage request failed.";
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }

  if (Buffer.isBuffer(body)) {
    return body;
  }

  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }

  if (
    typeof body === "object" &&
    body !== null &&
    "transformToByteArray" in body &&
    typeof body.transformToByteArray === "function"
  ) {
    return Buffer.from(await body.transformToByteArray());
  }

  if (isAsyncIterable(body)) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  return Buffer.from(String(body));
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array | Buffer | string> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}
