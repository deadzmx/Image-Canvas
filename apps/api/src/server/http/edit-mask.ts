import sharp from "sharp";
import type { ReferenceImageInput } from "../../domain/contracts.js";
import type { EditImageProviderInput } from "../../infrastructure/providers/image-provider.js";
import { errorResponse, type ErrorResponseBody, type ParseResult } from "./errors.js";

/** Longest side allowed for an edit mask, in pixels. Bounds the pixel data decoded for a masked edit. */
export const MAX_EDIT_MASK_DIMENSION = 8192;

/** Largest normalized mask PNG accepted for a masked edit. */
export const MAX_EDIT_MASK_BYTES = 4 * 1024 * 1024;

const PNG_DATA_URL_PREFIX = /^data:image\/png;base64,/iu;
const DATA_URL_PATTERN = /^data:([^;,]+);base64,(.+)$/u;
const MAX_REFERENCE_IMAGE_BYTES = 50 * 1024 * 1024;
const SUPPORTED_REFERENCE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);

type NormalizedEditMask =
  | {
      ok: true;
      maskDataUrl: string;
      referenceImage: ReferenceImageInput;
    }
  | {
      ok: false;
      error: ErrorResponseBody;
    };

/**
 * Validates the optional edit mask and normalizes the edit input for providers.
 *
 * The mask belongs to the first reference image, so both are rewritten as PNGs of the same size:
 * every pixel with alpha below 255 becomes fully transparent (the area to edit) and every other
 * pixel fully opaque. Inputs without a mask are returned unchanged.
 */
export async function resolveEditMask(
  input: EditImageProviderInput,
  signal?: AbortSignal
): Promise<ParseResult<EditImageProviderInput>> {
  if (input.maskDataUrl === undefined) {
    return {
      ok: true,
      value: input
    };
  }

  throwIfAborted(signal);
  const [referenceImage, ...otherReferenceImages] = input.referenceImages;
  if (!referenceImage) {
    return {
      ok: false,
      error: errorResponse("invalid_mask", "遮罩必须与参考图像一起提供。")
    };
  }

  const mask = await normalizeEditMask(input.maskDataUrl, referenceImage, signal);
  throwIfAborted(signal);
  if (!mask.ok) {
    return mask;
  }

  return {
    ok: true,
    value: {
      ...input,
      referenceImages: [mask.referenceImage, ...otherReferenceImages],
      referenceImage: mask.referenceImage,
      maskDataUrl: mask.maskDataUrl
    }
  };
}

export function isPngDataUrl(value: string): boolean {
  return PNG_DATA_URL_PREFIX.test(value);
}

async function normalizeEditMask(
  maskDataUrl: string,
  referenceImage: ReferenceImageInput,
  signal?: AbortSignal
): Promise<NormalizedEditMask> {
  throwIfAborted(signal);
  const maskBytes = decodeDataUrl(maskDataUrl, "image/png");
  if (!maskBytes) {
    return invalidMask("遮罩必须是 PNG 格式的图片。");
  }

  const maskSize = await readPngSize(maskBytes);
  if (!maskSize) {
    return invalidMask("遮罩无法读取，请重新绘制遮罩。");
  }

  if (maskSize.width > MAX_EDIT_MASK_DIMENSION || maskSize.height > MAX_EDIT_MASK_DIMENSION) {
    return invalidMask(`遮罩尺寸过大，宽度和高度不能超过 ${MAX_EDIT_MASK_DIMENSION}px。`);
  }

  // The provider requires the masked image in the same format and size as the mask.
  throwIfAborted(signal);
  const reference = await openReferenceImage(referenceImage);
  if (!reference) {
    return unreadableReference();
  }
  throwIfAborted(signal);

  if (reference.width !== maskSize.width || reference.height !== maskSize.height) {
    return invalidMask("遮罩尺寸与参考图不一致，请重新绘制遮罩。");
  }

  const alpha = await readMaskAlpha(maskBytes, maskSize);
  if (!alpha) {
    return invalidMask("遮罩无法读取，请重新绘制遮罩。");
  }

  if (!alpha.includes(0)) {
    return {
      ok: false,
      error: errorResponse("invalid_mask_empty", "请先涂抹需要编辑的区域。")
    };
  }

  // The provider rejects reference images above 50MB, which a re-encoded PNG of a very large photo can exceed.
  const referencePng = await reference.image.png().toBuffer().catch(() => undefined);
  if (!referencePng || referencePng.length > MAX_REFERENCE_IMAGE_BYTES) {
    return {
      ok: false,
      error: errorResponse("invalid_request", "第一张参考图像过大，无法使用遮罩编辑。")
    };
  }

  const maskPng = await sharp({
    create: { width: maskSize.width, height: maskSize.height, channels: 3, background: { r: 0, g: 0, b: 0 } }
  })
    .joinChannel(alpha, { raw: { width: maskSize.width, height: maskSize.height, channels: 1 } })
    .png()
    .toBuffer();

  // Large painted areas produce noisy alpha data that compresses poorly; bound what is stored.
  if (maskPng.length > MAX_EDIT_MASK_BYTES) {
    return {
      ok: false,
      error: errorResponse("invalid_mask_too_large", "遮罩文件过大，请缩小涂抹范围或降低图片尺寸。")
    };
  }

  return {
    ok: true,
    maskDataUrl: toPngDataUrl(maskPng),
    referenceImage: {
      dataUrl: toPngDataUrl(referencePng),
      fileName: pngFileName(referenceImage.fileName)
    }
  };
}

/** Returns the mask alpha channel with each pixel reduced to fully transparent or fully opaque. */
async function readMaskAlpha(maskBytes: Buffer, size: { width: number; height: number }): Promise<Buffer | undefined> {
  try {
    const { data } = await sharp(maskBytes)
      .toColourspace("srgb")
      .ensureAlpha()
      .extractChannel(3)
      .raw()
      .toBuffer({ resolveWithObject: true });

    for (let index = 0; index < data.length; index += 1) {
      data[index] = data[index] < 255 ? 0 : 255;
    }

    return data.length === size.width * size.height ? data : undefined;
  } catch {
    return undefined;
  }
}

async function readPngSize(bytes: Buffer): Promise<{ width: number; height: number } | undefined> {
  try {
    const metadata = await sharp(bytes).metadata();
    return metadata.format === "png" && metadata.width && metadata.height
      ? { width: metadata.width, height: metadata.height }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the reference header without decoding its pixels; the decoded image is kept for the re-encode. */
async function openReferenceImage(
  referenceImage: ReferenceImageInput
): Promise<{ image: sharp.Sharp; width: number; height: number } | undefined> {
  const referenceBytes = decodeReferenceDataUrl(referenceImage.dataUrl);
  if (!referenceBytes) {
    return undefined;
  }

  try {
    // EXIF orientation is applied before the mask comparison so browser-sized coordinates line up.
    const image = sharp(referenceBytes).rotate();
    const metadata = await image.metadata();
    const size = metadata.autoOrient ?? { width: metadata.width, height: metadata.height };
    return size.width && size.height ? { image, width: size.width, height: size.height } : undefined;
  } catch {
    return undefined;
  }
}

function decodeReferenceDataUrl(dataUrl: string): Buffer | undefined {
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match || !SUPPORTED_REFERENCE_MIME_TYPES.has(match[1].toLowerCase())) {
    return undefined;
  }

  return decodeBase64(match[2]);
}

function decodeDataUrl(dataUrl: string, mimeType: string): Buffer | undefined {
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match || match[1].toLowerCase() !== mimeType) {
    return undefined;
  }

  return decodeBase64(match[2]);
}

function decodeBase64(base64: string): Buffer | undefined {
  const bytes = Buffer.from(base64, "base64");
  return bytes.length > 0 && bytes.length <= MAX_REFERENCE_IMAGE_BYTES ? bytes : undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

function invalidMask(message: string): NormalizedEditMask {
  return {
    ok: false,
    error: errorResponse("invalid_mask", message)
  };
}

function unreadableReference(): NormalizedEditMask {
  return {
    ok: false,
    error: errorResponse("invalid_request", "无法读取第一张参考图像，请更换后重试。")
  };
}

function toPngDataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

function pngFileName(fileName: string | undefined): string | undefined {
  const trimmed = fileName?.trim();
  return trimmed ? `${trimmed.replace(/\.[^.]+$/u, "")}.png` : undefined;
}
