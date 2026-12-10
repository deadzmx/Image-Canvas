import type { TLAsset, TLAssetContext, TLAssetStore, TLImageShape } from "tldraw";
import type { GeneratedAsset, ImageSize } from "@gpt-image-canvas/shared";
import { assetPreviewUrl } from "../../shared/api/assets";
import { blobToDataUrl } from "../edit/imageEditGeometry";

export const ASSET_PREVIEW_WIDTHS = [256, 512, 1024, 2048] as const;
export type AssetPreviewWidth = (typeof ASSET_PREVIEW_WIDTHS)[number];
export const GENERATED_ASSET_INITIAL_PREVIEW_WIDTH: AssetPreviewWidth = 2048;

export const initialCanvasPreviewWidths = new Map<string, AssetPreviewWidth>();
export const assetMetadataCache = new Map<string, ImageSize>();
const assetMetadataRequests = new Map<string, Promise<ImageSize | undefined>>();

export const canvasAssetStore: TLAssetStore = {
  async upload(_asset, file) {
    const uploaded = await uploadCanvasAsset(file);
    return {
      src: uploaded.url
    };
  },
  resolve(asset, context) {
    return resolveCanvasAssetUrl(asset, context);
  }
};

async function uploadCanvasAsset(file: File): Promise<GeneratedAsset> {
  const response = await fetch("/api/assets", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      dataUrl: await blobToDataUrl(file),
      fileName: file.name
    })
  });

  const body = (await response.json().catch(() => undefined)) as
    | { asset?: GeneratedAsset; error?: { message?: string } }
    | undefined;
  if (!response.ok || !body?.asset) {
    throw new Error(body?.error?.message ?? "Asset upload failed.");
  }

  rememberAssetMetadata(body.asset.id, {
    width: body.asset.width,
    height: body.asset.height
  });
  return body.asset;
}

export function getImageSourceUrl(shape: TLImageShape, asset: TLAsset | undefined): string | undefined {
  const assetSrc = asset?.type === "image" && typeof asset.props.src === "string" ? asset.props.src : undefined;
  return assetSrc || shape.props.url || undefined;
}

export function getLocalAssetId(asset: TLAsset | undefined, sourceUrl?: string): string | undefined {
  const localAssetId = asset?.meta && typeof asset.meta.localAssetId === "string" ? asset.meta.localAssetId : undefined;
  if (localAssetId) {
    return localAssetId;
  }

  if (!sourceUrl) {
    return undefined;
  }

  try {
    const url = new URL(sourceUrl, window.location.origin);
    if (url.origin === window.location.origin) {
      const match = /^\/api\/assets\/([^/?#]+)(?:\/(?:download|preview))?$/u.exec(url.pathname);
      return match?.[1];
    }
  } catch {
    return undefined;
  }

  return undefined;
}

export function resolveCanvasAssetUrl(asset: TLAsset, context: TLAssetContext): string | null {
  if (asset.type !== "image") {
    return "src" in asset.props && typeof asset.props.src === "string" ? asset.props.src : null;
  }

  const sourceUrl = asset.props.src;
  if (!sourceUrl || context.shouldResolveToOriginal) {
    return sourceUrl || null;
  }

  const localAssetId = getLocalAssetId(asset, sourceUrl);
  if (!localAssetId) {
    return sourceUrl;
  }

  const previewWidth = Math.max(
    previewWidthForAssetContext(asset, context),
    initialCanvasPreviewWidths.get(localAssetId) ?? ASSET_PREVIEW_WIDTHS[0]
  );
  return assetPreviewUrl(localAssetId, previewWidth);
}

export function previewWidthForAssetContext(
  asset: Extract<TLAsset, { type: "image" }>,
  context: TLAssetContext
): AssetPreviewWidth {
  const dpr = Number.isFinite(context.dpr) && context.dpr > 0 ? context.dpr : window.devicePixelRatio || 1;
  const requestedWidth = Math.max(1, Math.ceil(asset.props.w * context.screenScale * dpr));
  return (
    ASSET_PREVIEW_WIDTHS.find((widthValue) => widthValue >= requestedWidth) ??
    ASSET_PREVIEW_WIDTHS[ASSET_PREVIEW_WIDTHS.length - 1]
  );
}

export function rememberAssetMetadata(assetId: string, size: ImageSize): void {
  if (Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0) {
    assetMetadataCache.set(assetId, {
      width: Math.round(size.width),
      height: Math.round(size.height)
    });
  }
}

export async function fetchAssetMetadata(assetId: string): Promise<ImageSize | undefined> {
  const cached = assetMetadataCache.get(assetId);
  if (cached) {
    return cached;
  }

  const existingRequest = assetMetadataRequests.get(assetId);
  if (existingRequest) {
    return existingRequest;
  }

  const request = (async () => {
    try {
      const response = await fetch(`/api/assets/${encodeURIComponent(assetId)}/metadata`);
      if (!response.ok) {
        return undefined;
      }

      const body = (await response.json()) as { id?: unknown; width?: unknown; height?: unknown };
      if (
        body.id !== assetId ||
        typeof body.width !== "number" ||
        typeof body.height !== "number" ||
        !Number.isFinite(body.width) ||
        !Number.isFinite(body.height) ||
        body.width <= 0 ||
        body.height <= 0
      ) {
        return undefined;
      }

      rememberAssetMetadata(assetId, {
        width: body.width,
        height: body.height
      });
      return assetMetadataCache.get(assetId);
    } catch {
      return undefined;
    } finally {
      assetMetadataRequests.delete(assetId);
    }
  })();

  assetMetadataRequests.set(assetId, request);
  return request;
}
