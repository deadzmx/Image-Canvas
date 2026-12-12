import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Paintbrush, PenLine } from "lucide-react";
import {
  DefaultColorStyle,
  DefaultContextMenu,
  DefaultContextMenuContent,
  DefaultImageToolbar,
  DefaultSizeStyle,
  DefaultSnapIndicator,
  ImageShapeUtil,
  Tldraw,
  TldrawUiMenuItem,
  resizeBox,
  useEditor,
  useIsDarkMode,
  useTldrawUser,
  useValue,
  type Editor,
  type TLAsset,
  type TLEditorSnapshot,
  type TLImageShape,
  type TLResizeInfo,
  type TLShapeId,
  type TLStoreSnapshot,
  type TLComponents,
  type TldrawOptions,
  type TLUiContextMenuProps,
  type TLUiOverrides,
  type TLUserPreferences,
  type TLSnapIndicatorProps
} from "tldraw";
import {
  resolutionTierForSize,
  type ImageSize,
  type ResolutionTier
} from "@gpt-image-canvas/shared";
import { assetInlineUrl } from "../../shared/api/assets";
import { useI18n, type Locale } from "../../shared/i18n";
import type { ImageEditorKind } from "./CanvasEditTools";
import {
  assetMetadataCache,
  canvasAssetStore,
  fetchAssetMetadata,
  getImageSourceUrl,
  getLocalAssetId
} from "./canvasAssetRuntime";
import { GenerationPlaceholderShapeUtil } from "./GenerationPlaceholderShape";
import { AgentPlanNodeShapeUtil } from "../agent/AgentPlanNodeShape";

const CANVAS_DEFAULT_SNAP_MODE = true;
const TLDRAW_LICENSE_KEY = import.meta.env.VITE_TLDRAW_LICENSE_KEY?.trim() || undefined;
const TLDRAW_USER_ID = "gpt-image-canvas-local-user";
const RESOLUTION_BADGE_BASE_OFFSET = 7;
const RESOLUTION_BADGE_MIN_SCALE = 0.52;
const RESOLUTION_BADGE_SMALL_IMAGE_SIDE = 32;
const RESOLUTION_BADGE_FULL_SIZE_IMAGE_SIDE = 220;

type CanvasStageSnapshot = TLEditorSnapshot | TLStoreSnapshot;

export interface CanvasStageHelpers {
  applyMaskPaintStyles(editor: Editor): void;
}

export interface CanvasStageProps {
  snapshot: CanvasStageSnapshot | undefined;
  locale: Locale;
  onDarkModeChange: (isDarkMode: boolean) => void;
  onEditorMount: (editor: Editor) => (() => void) | void;
  onHelpersReady?: (helpers: CanvasStageHelpers) => void;
  onLocaleChange: (locale: Locale) => void;
  onOpenImageEditor: (localAssetId: string, kind: ImageEditorKind) => void;
}

class CanvasImageShapeUtil extends ImageShapeUtil {
  static override type = "image" as const;

  override isAspectRatioLocked(): boolean {
    return this.editor.inputs.shiftKey;
  }

  override onResize(shape: TLImageShape, info: TLResizeInfo<TLImageShape>) {
    const resized = resizeBox(shape, info);
    const { flipX, flipY } = info.initialShape.props;
    const { scaleX, scaleY, mode } = info;
    const nextShape = {
      ...resized,
      props: {
        ...resized.props,
        flipX: scaleX < 0 !== flipX,
        flipY: scaleY < 0 !== flipY
      }
    };

    const crop = shape.props.crop;
    if (!crop) {
      return nextShape;
    }

    // Mirrors tldraw's image util: flipping (or resizing past the edge) also mirrors the crop so
    // the visible part stays the same.
    const flipCropHorizontally =
      (mode === "scale_shape" && scaleX === -1) || (mode === "resize_bounds" && flipX !== nextShape.props.flipX);
    const flipCropVertically =
      (mode === "scale_shape" && scaleY === -1) || (mode === "resize_bounds" && flipY !== nextShape.props.flipY);

    return {
      ...nextShape,
      props: {
        ...nextShape.props,
        crop: {
          topLeft: {
            x: flipCropHorizontally ? 1 - crop.bottomRight.x : crop.topLeft.x,
            y: flipCropVertically ? 1 - crop.bottomRight.y : crop.topLeft.y
          },
          bottomRight: {
            x: flipCropHorizontally ? 1 - crop.topLeft.x : crop.bottomRight.x,
            y: flipCropVertically ? 1 - crop.topLeft.y : crop.bottomRight.y
          },
          isCircle: crop.isCircle
        }
      }
    };
  }
}

const shapeUtils = [GenerationPlaceholderShapeUtil, AgentPlanNodeShapeUtil, CanvasImageShapeUtil];
const tldrawOptions = {
  debouncedZoomThreshold: 80
} satisfies Partial<TldrawOptions>;

/**
 * The default zoom shortcuts are Shift+0/1/2; the app uses Shift+1/2/3 so they sit on the number
 * row as 1-2-3. "Restore original" lives in the image context menu and has no shortcut.
 */
const tldrawOverrides: TLUiOverrides = {
  actions: (_editor, actions) => {
    const remap = (id: "zoom-to-100" | "zoom-to-fit" | "zoom-to-selection", kbd: string) => {
      const action = actions[id];
      return action ? { ...action, kbd } : undefined;
    };

    return {
      ...actions,
      "zoom-to-100": remap("zoom-to-100", "shift+1") ?? actions["zoom-to-100"],
      "zoom-to-fit": remap("zoom-to-fit", "shift+2") ?? actions["zoom-to-fit"],
      "zoom-to-selection": remap("zoom-to-selection", "shift+3") ?? actions["zoom-to-selection"]
    };
  },
  translations: {
    en: { "action.restore-image-original": "Restore original" },
    "zh-cn": { "action.restore-image-original": "恢复原始尺寸" }
  }
};

function tldrawLocaleForLocale(locale: Locale): NonNullable<TLUserPreferences["locale"]> {
  return locale === "zh-CN" ? "zh-cn" : "en";
}

function localeForTldrawLocale(locale: TLUserPreferences["locale"]): Locale | undefined {
  if (locale === "zh-cn") {
    return "zh-CN";
  }

  if (locale === "en") {
    return "en";
  }

  return undefined;
}

function applyMaskPaintStyles(editor: Editor): void {
  editor.setStyleForNextShapes(DefaultColorStyle, "blue", { history: "ignore" });
  editor.setStyleForNextShapes(DefaultSizeStyle, "m", { history: "ignore" });
}

function CanvasThemeSync({ onChange }: { onChange: (isDarkMode: boolean) => void }) {
  const isDarkMode = useIsDarkMode();

  useEffect(() => {
    onChange(isDarkMode);
  }, [isDarkMode, onChange]);

  return null;
}

/**
 * Tldraw can leave menu tooltips behind the open popover. Place the tooltip
 * directly below the hovered item, centred and clear of the viewport edge.
 */
function CanvasTooltipPositioner() {
  useEffect(() => {
    let timers: number[] = [];

    const adjust = (): void => {
      const popover = document.querySelector<HTMLElement>(".tlui-popover__content");
      const tooltip = document.querySelector<HTMLElement>(".tlui-tooltip");
      const wrapper = tooltip?.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
      const hovered = popover?.querySelector<HTMLElement>("button:hover");
      if (!popover || !tooltip || !wrapper || !hovered) return;

      wrapper.style.translate = "";
      const tooltipRect = tooltip.getBoundingClientRect();
      const hoveredRect = hovered.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const gap = 8;
      const targetX = Math.max(
        gap,
        Math.min(
          viewportWidth - tooltipRect.width - gap,
          hoveredRect.left + hoveredRect.width / 2 - tooltipRect.width / 2
        )
      );
      const belowY = hoveredRect.bottom + gap;
      const aboveY = hoveredRect.top - gap - tooltipRect.height;
      const targetY = belowY + tooltipRect.height <= viewportHeight - gap
        ? belowY
        : Math.max(gap, aboveY);

      wrapper.style.translate = `${targetX - tooltipRect.left}px ${targetY - tooltipRect.top}px`;
    };

    const schedule = (): void => {
      if (!document.querySelector(".tlui-popover__content")) return;
      for (const timer of timers) window.clearTimeout(timer);
      timers = [0, 250, 800, 1100].map((delay) => window.setTimeout(adjust, delay));
    };

    const handlePointerOver = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest(".tlui-popover__content")) {
        schedule();
      }
    };

    document.addEventListener("pointerover", handlePointerOver, true);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    schedule();

    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      document.removeEventListener("pointerover", handlePointerOver, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, []);

  return null;
}

interface CanvasResolutionBadgeTarget {
  localAssetId?: string;
  fallbackSize: ImageSize;
  badgeScale: number;
  screenX: number;
  screenY: number;
}

interface CanvasImageOpenTarget {
  url: string;
  screenX: number;
  screenY: number;
}

interface ClientPoint {
  x: number;
  y: number;
}

function CanvasResolutionBadgeOverlay() {
  const editor = useEditor();
  const pointerClientPoint = usePointerClientPoint(editor);
  const target = useValue("canvas resolution badge target", () => getCanvasResolutionBadgeTarget(editor, pointerClientPoint), [
    editor,
    pointerClientPoint?.x,
    pointerClientPoint?.y
  ]);
  const [loadedMetadata, setLoadedMetadata] = useState<{ assetId: string; size: ImageSize } | undefined>();

  const localAssetId = target?.localAssetId;
  const cachedMetadata = localAssetId ? assetMetadataCache.get(localAssetId) : undefined;
  const loadedSize = loadedMetadata && loadedMetadata.assetId === localAssetId ? loadedMetadata.size : undefined;
  const resolvedSize = localAssetId ? (cachedMetadata ?? loadedSize) : target?.fallbackSize;

  useEffect(() => {
    if (!localAssetId || assetMetadataCache.has(localAssetId)) {
      return;
    }

    let isActive = true;
    void fetchAssetMetadata(localAssetId).then((size) => {
      if (isActive && size) {
        setLoadedMetadata({ assetId: localAssetId, size });
      }
    });

    return () => {
      isActive = false;
    };
  }, [localAssetId]);

  if (!target || !resolvedSize) {
    return null;
  }

  const tier: ResolutionTier = resolutionTierForSize(resolvedSize);

  return (
    <span
      aria-hidden="true"
      className="canvas-resolution-badge"
      data-resolution-tier={tier}
      data-testid="canvas-resolution-badge"
      style={{
        transform: `translate3d(${Math.round(target.screenX + resolutionBadgeOffset(target.badgeScale))}px, ${Math.round(
          target.screenY + resolutionBadgeOffset(target.badgeScale)
        )}px, 0) scale(${target.badgeScale})`
      }}
    >
      {tier} {resolvedSize.width}×{resolvedSize.height}
    </span>
  );
}

function CanvasSnapIndicator({ className, ...props }: TLSnapIndicatorProps) {
  const snapIndicatorClassName = className ? `canvas-snap-indicator ${className}` : "canvas-snap-indicator";
  return <DefaultSnapIndicator {...props} className={snapIndicatorClassName} />;
}

function CanvasImageOpenOverlay() {
  const editor = useEditor();
  const { t } = useI18n();
  const target = useValue("selected canvas image open target", () => getSelectedImageOpenTarget(editor), [editor]);

  if (!target) {
    return null;
  }

  return (
    <button
      aria-label={t("canvasOpenOriginalImage")}
      className="canvas-image-open-button"
      data-testid="canvas-image-open-button"
      style={{
        transform: `translate3d(${Math.round(target.screenX)}px, ${Math.round(target.screenY)}px, 0)`
      }}
      title={t("canvasOpenOriginalImage")}
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        window.open(target.url, "_blank", "noopener,noreferrer");
      }}
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <ExternalLink className="size-4" aria-hidden="true" />
    </button>
  );
}

/** Lets the image toolbar open the mask and markup editors for the selected image. */
const CanvasImageToolbarActionsContext = createContext<((localAssetId: string, kind: ImageEditorKind) => void) | null>(null);

/**
 * Wraps tldraw's image toolbar and portals two extra buttons into it. The default toolbar keeps
 * render as-is, so replace, crop, download and alt-text stay available.
 */
function CanvasImageToolbar() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [toolbarElement, setToolbarElement] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const findToolbar = (): void => {
      // The outer element is `.tlui-image__toolbar`; its only child is the horizontal button row.
      // Buttons must be portaled into the row, not into the outer container.
      const element =
        host.querySelector<HTMLElement>(".tlui-image__toolbar .tlui-toolbar") ??
        host.querySelector<HTMLElement>(".tlui-image__toolbar");
      setToolbarElement((current) => (current === element ? current : element));
    };
    findToolbar();
    const observer = new MutationObserver(findToolbar);
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={hostRef} className="canvas-image-toolbar-host">
      <DefaultImageToolbar />
      {toolbarElement ? createPortal(<CanvasImageToolbarButtons />, toolbarElement) : null}
    </div>
  );
}

function CanvasImageToolbarButtons() {
  const editor = useEditor();
  const { t } = useI18n();
  const onOpenEditor = useContext(CanvasImageToolbarActionsContext);
  const localAssetId = useValue(
    "image toolbar edit target",
    () => {
      const shape = editor.getOnlySelectedShape();
      if (!shape || shape.type !== "image") {
        return undefined;
      }

      const asset = shape.props.assetId ? editor.getAsset(shape.props.assetId) : undefined;
      return getLocalAssetId(asset, getImageSourceUrl(shape as TLImageShape, asset));
    },
    [editor]
  );

  if (!onOpenEditor || !localAssetId) {
    return null;
  }

  return (
    <div className="canvas-image-toolbar-actions" data-testid="canvas-image-toolbar-actions">
      <div aria-hidden="true" className="canvas-image-toolbar-divider" />
      <button
        aria-label={t("canvasEditOpenMaskDialog")}
        className="tlui-button tlui-button__tool"
        data-testid="canvas-image-toolbar-mask"
        title={t("canvasEditOpenMaskDialog")}
        type="button"
        onClick={() => onOpenEditor(localAssetId, "mask")}
      >
        <Paintbrush className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={t("canvasEditOpenMarkupDialog")}
        className="tlui-button tlui-button__tool"
        data-testid="canvas-image-toolbar-markup"
        title={t("canvasEditOpenMarkupDialog")}
        type="button"
        onClick={() => onOpenEditor(localAssetId, "markup")}
      >
        <PenLine className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

function imageHasAnnotationChildren(editor: Editor, imageShapeId: TLShapeId): boolean {
  return editor.getCurrentPageShapes().some((shape) => shape.parentId === imageShapeId);
}

/** Restores a stretched or cropped image to its natural aspect at the default canvas size. */
function restoreImageShapeOriginal(editor: Editor): void {
  const shape = editor.getOnlySelectedShape();
  if (!shape || shape.type !== "image") {
    return;
  }

  const asset = shape.props.assetId ? editor.getAsset(shape.props.assetId) : undefined;
  if (asset?.type !== "image") {
    return;
  }

  const naturalWidth = asset.props.w;
  const naturalHeight = asset.props.h;
  if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth <= 0 || naturalHeight <= 0) {
    return;
  }

  // Matches how new images are placed on the canvas, so restoring does not jump to a huge size.
  const scale = Math.min(1, 340 / naturalWidth, 300 / naturalHeight);
  editor.markHistoryStoppingPoint("restore-image-original");
  editor.updateShape({
    id: shape.id,
    type: "image",
    rotation: 0,
    props: {
      w: Math.round(naturalWidth * scale),
      h: Math.round(naturalHeight * scale),
      crop: null,
      flipX: false,
      flipY: false
    }
  });
}

/** Adds "restore original" to the image context menu while keeping all default items. */
function CanvasContextMenu({ children, disabled }: TLUiContextMenuProps) {
  return (
    <DefaultContextMenu disabled={disabled}>
      {children ?? (
        <>
          <DefaultContextMenuContent />
          <RestoreImageMenuGroup />
        </>
      )}
    </DefaultContextMenu>
  );
}

function RestoreImageMenuGroup() {
  const editor = useEditor();
  const hasSelectedImage = useValue(
    "context menu selected image",
    () => {
      const shape = editor.getOnlySelectedShape();
      if (!shape || shape.type !== "image" || shape.isLocked) {
        return false;
      }

      const asset = shape.props.assetId ? editor.getAsset(shape.props.assetId) : undefined;
      return Boolean(
        !imageHasAnnotationChildren(editor, shape.id) &&
          asset?.type === "image" &&
          Number.isFinite(asset.props.w) &&
          Number.isFinite(asset.props.h) &&
          asset.props.w > 0 &&
          asset.props.h > 0
      );
    },
    [editor]
  );

  if (!hasSelectedImage) {
    return null;
  }

  return (
    <div className="tlui-menu__group">
      <TldrawUiMenuItem
        icon="reset-zoom"
        id="restore-image-original"
        label="action.restore-image-original"
        readonlyOk
        onSelect={() => restoreImageShapeOriginal(editor)}
      />
    </div>
  );
}

function usePointerClientPoint(editor: Editor): ClientPoint | undefined {  const [point, setPoint] = useState<ClientPoint | undefined>();
  const frameRef = useRef<number | undefined>();
  const latestPointRef = useRef<ClientPoint | undefined>();

  useEffect(() => {
    const ownerWindow = editor.getContainer().ownerDocument.defaultView ?? window;

    const updatePoint = (nextPoint: ClientPoint | undefined) => {
      latestPointRef.current = nextPoint;
      if (frameRef.current !== undefined) {
        return;
      }

      frameRef.current = ownerWindow.requestAnimationFrame(() => {
        frameRef.current = undefined;
        setPoint(latestPointRef.current);
      });
    };

    const handlePointerMove = (event: PointerEvent) => {
      updatePoint({
        x: event.clientX,
        y: event.clientY
      });
    };
    const handlePointerLeave = () => updatePoint(undefined);

    ownerWindow.addEventListener("pointermove", handlePointerMove, { passive: true });
    ownerWindow.addEventListener("pointerleave", handlePointerLeave);
    ownerWindow.addEventListener("blur", handlePointerLeave);

    return () => {
      ownerWindow.removeEventListener("pointermove", handlePointerMove);
      ownerWindow.removeEventListener("pointerleave", handlePointerLeave);
      ownerWindow.removeEventListener("blur", handlePointerLeave);
      if (frameRef.current !== undefined) {
        ownerWindow.cancelAnimationFrame(frameRef.current);
      }
    };
  }, [editor]);

  return point;
}

function getCanvasResolutionBadgeTarget(editor: Editor, pointerClientPoint: ClientPoint | undefined): CanvasResolutionBadgeTarget | undefined {
  const imageShape = getImageShapeUnderPointer(editor, pointerClientPoint);
  if (!imageShape) {
    return undefined;
  }

  const bounds = editor.getShapePageBounds(imageShape);
  if (!bounds) {
    return undefined;
  }

  const asset = imageShape.props.assetId ? editor.getAsset(imageShape.props.assetId) : undefined;
  const sourceUrl = getImageSourceUrl(imageShape, asset);
  const localAssetId = getLocalAssetId(asset, sourceUrl);
  const topLeft = editor.pageToScreen({ x: bounds.x, y: bounds.y });
  const bottomRight = editor.pageToScreen({ x: bounds.x + bounds.w, y: bounds.y + bounds.h });
  const containerRect = editor.getContainer().getBoundingClientRect();
  const screenWidth = Math.abs(bottomRight.x - topLeft.x);
  const screenHeight = Math.abs(bottomRight.y - topLeft.y);

  return {
    localAssetId,
    fallbackSize: fallbackImageSize(imageShape, asset),
    badgeScale: resolutionBadgeScale(screenWidth, screenHeight, containerRect.width),
    screenX: topLeft.x - containerRect.left,
    screenY: topLeft.y - containerRect.top
  };
}

function getSelectedImageOpenTarget(editor: Editor): CanvasImageOpenTarget | undefined {
  const selectedShapes = editor.getSelectedShapes();
  if (selectedShapes.length !== 1 || selectedShapes[0]?.type !== "image") {
    return undefined;
  }

  const imageShape = selectedShapes[0] as TLImageShape;
  const bounds = editor.getShapePageBounds(imageShape);
  if (!bounds) {
    return undefined;
  }

  const asset = imageShape.props.assetId ? editor.getAsset(imageShape.props.assetId) : undefined;
  const sourceUrl = getImageSourceUrl(imageShape, asset);
  const localAssetId = getLocalAssetId(asset, sourceUrl);
  const url = localAssetId
    ? assetInlineUrl(localAssetId)
    : typeof imageShape.props.url === "string" && imageShape.props.url.trim()
      ? imageShape.props.url
      : sourceUrl;
  if (!url) {
    return undefined;
  }

  const topRight = editor.pageToScreen({ x: bounds.x + bounds.w, y: bounds.y });
  const containerRect = editor.getContainer().getBoundingClientRect();

  return {
    url,
    screenX: topRight.x - containerRect.left + 8,
    screenY: topRight.y - containerRect.top - 8
  };
}

function resolutionBadgeScale(screenWidth: number, screenHeight: number, canvasWidth: number): number {
  const imageShortSide = Math.max(0, Math.min(screenWidth, screenHeight));
  const imageScale =
    imageShortSide >= RESOLUTION_BADGE_FULL_SIZE_IMAGE_SIDE
      ? 1
      : RESOLUTION_BADGE_MIN_SCALE +
        ((Math.max(imageShortSide, RESOLUTION_BADGE_SMALL_IMAGE_SIDE) - RESOLUTION_BADGE_SMALL_IMAGE_SIDE) /
          (RESOLUTION_BADGE_FULL_SIZE_IMAGE_SIDE - RESOLUTION_BADGE_SMALL_IMAGE_SIDE)) *
          (1 - RESOLUTION_BADGE_MIN_SCALE);
  const canvasScale = canvasWidth < 520 ? 0.78 : canvasWidth < 760 ? 0.88 : 1;

  return Math.max(RESOLUTION_BADGE_MIN_SCALE, Math.min(1, imageScale, canvasScale));
}

function resolutionBadgeOffset(scale: number): number {
  return Math.max(4, RESOLUTION_BADGE_BASE_OFFSET * scale);
}

function getImageShapeUnderPointer(editor: Editor, pointerClientPoint: ClientPoint | undefined): TLImageShape | undefined {
  if (!pointerClientPoint || !isPointerOverCanvas(editor, pointerClientPoint)) {
    return undefined;
  }

  const shapeAtPoint = editor.getShapeAtPoint(editor.screenToPage(pointerClientPoint), {
    hitInside: true,
    renderingOnly: true,
    filter: (shape) => shape.type === "image"
  });

  return shapeAtPoint?.type === "image" ? (shapeAtPoint as TLImageShape) : undefined;
}

function isPointerOverCanvas(editor: Editor, pointerClientPoint: ClientPoint): boolean {
  const target = editor.getContainer().ownerDocument.elementFromPoint(pointerClientPoint.x, pointerClientPoint.y);
  return Boolean(target?.closest(".tl-canvas"));
}

function fallbackImageSize(imageShape: TLImageShape, asset: TLAsset | undefined): ImageSize {
  if (asset?.type === "image" && isUsableImageSize(asset.props)) {
    return {
      width: asset.props.w,
      height: asset.props.h
    };
  }

  return {
    width: imageShape.props.w,
    height: imageShape.props.h
  };
}

function isUsableImageSize(size: { width?: unknown; height?: unknown; w?: unknown; h?: unknown }): boolean {
  const width = typeof size.width === "number" ? size.width : size.w;
  const height = typeof size.height === "number" ? size.height : size.h;
  return typeof width === "number" && typeof height === "number" && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}



function CanvasStage({
  snapshot,
  locale,
  onDarkModeChange,
  onEditorMount,
  onHelpersReady,
  onLocaleChange,
  onOpenImageEditor
}: CanvasStageProps) {
  const tldrawLocale = tldrawLocaleForLocale(locale);
  const [userPreferences, setUserPreferences] = useState<TLUserPreferences>(() => ({
    id: TLDRAW_USER_ID,
    isSnapMode: CANVAS_DEFAULT_SNAP_MODE,
    locale: tldrawLocale
  }));

  useEffect(() => {
    setUserPreferences((current) =>
      current.locale === tldrawLocale ? current : { ...current, locale: tldrawLocale }
    );
  }, [tldrawLocale]);

  const syncUserPreferences = useMemo(
    () => (preferences: TLUserPreferences) => {
      setUserPreferences({
        ...preferences,
        id: TLDRAW_USER_ID,
        isSnapMode: preferences.isSnapMode ?? CANVAS_DEFAULT_SNAP_MODE,
        locale: preferences.locale ?? tldrawLocale
      });

      const nextLocale = localeForTldrawLocale(preferences.locale);
      if (nextLocale && nextLocale !== locale) {
        onLocaleChange(nextLocale);
      }
    },
    [locale, onLocaleChange, tldrawLocale]
  );

  const user = useTldrawUser({
    userPreferences,
    setUserPreferences: syncUserPreferences
  });

  const components = useMemo(
    () =>
      ({
        InFrontOfTheCanvas: () => (
          <>
            <CanvasThemeSync onChange={onDarkModeChange} />
            <CanvasTooltipPositioner />
            <CanvasResolutionBadgeOverlay />
            <CanvasImageOpenOverlay />
          </>
        ),
        SnapIndicator: CanvasSnapIndicator,
        ImageToolbar: CanvasImageToolbar,
        ContextMenu: CanvasContextMenu,
        StylePanel: null
      }) satisfies TLComponents,
    [onDarkModeChange]
  );

  useEffect(() => {
    onHelpersReady?.({ applyMaskPaintStyles });
  }, [onHelpersReady]);

  return (
    <CanvasImageToolbarActionsContext.Provider value={onOpenImageEditor}>
      <Tldraw
        assets={canvasAssetStore}
        components={components}
        licenseKey={TLDRAW_LICENSE_KEY}
        options={tldrawOptions}
        overrides={tldrawOverrides}
        snapshot={snapshot}
        shapeUtils={shapeUtils}
        user={user}
        onMount={onEditorMount}
      />
    </CanvasImageToolbarActionsContext.Provider>
  );
}

export { CanvasStage };
