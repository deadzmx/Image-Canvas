import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

/**
 * Shared geometry, image loading and canvas helpers for the mask editor and the
 * sketch board. Everything here is independent of React state; the viewport hook
 * at the bottom only wires the pure transform math to pointer and wheel events.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

const MASK_WORKING_MAX_EDGE = 1920;
const MASK_WORKING_DIMENSION_MULTIPLE = 16;
// Longest edge of the sketch document. Larger sources are scaled down to keep canvas memory bounded.
export const SKETCH_MAX_EDGE = 2048;
// Semi-transparent tint shown over the parts of the image that the mask keeps unchanged.
export const MASK_OVERLAY_COLOR = "rgba(37, 99, 235, 0.55)";

export type MaskCoverage = "empty" | "partial" | "full";

export interface MaskWorkingSize {
  width: number;
  height: number;
  /** Applied scale relative to the source image (1 when untouched). */
  scale: number;
  wasResized: boolean;
}

export interface PreparedMaskTarget {
  dataUrl: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  wasResized: boolean;
}

function floorToMultiple(value: number, multiple: number): number {
  // The epsilon absorbs floating point noise so an exact multiple does not round down a step.
  return Math.max(multiple, Math.floor(value / multiple + 1e-6) * multiple);
}

/**
 * Mask dimensions for a source image: longest edge at most 1920, both sides multiples of 16,
 * never upscaled. Images that already qualify are returned untouched; otherwise the image is
 * scaled down just enough to land on multiples of 16.
 */
export function calculateMaskWorkingSize(width: number, height: number): MaskWorkingSize {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const multiple = MASK_WORKING_DIMENSION_MULTIPLE;
  const longestEdge = Math.max(safeWidth, safeHeight);

  // Images that already fit are used as-is; forcing a multiple of 16 here would stretch
  // very small images (a 8px wide image would become 16px wide) for no benefit.
  if (longestEdge <= MASK_WORKING_MAX_EDGE) {
    return { width: safeWidth, height: safeHeight, scale: 1, wasResized: false };
  }

  // The largest scale that keeps both sides at or below their previous multiple of 16.
  const limitScale = Math.min(
    (Math.floor(safeWidth / multiple) * multiple) / safeWidth,
    (Math.floor(safeHeight / multiple) * multiple) / safeHeight
  );
  const maxEdgeScale = Math.min(1, MASK_WORKING_MAX_EDGE / longestEdge);
  const scale = Math.min(maxEdgeScale, limitScale);
  // A side below 16 has no smaller multiple to land on: keep the edge limit and raise that side to 16.
  const appliedScale = scale > 0 ? scale : maxEdgeScale;
  const nextWidth = floorToMultiple(safeWidth * appliedScale, multiple);
  const nextHeight = floorToMultiple(safeHeight * appliedScale, multiple);

  return { width: nextWidth, height: nextHeight, scale: appliedScale, wasResized: true };
}

/** Document size for markup: the source pixel size, capped at 2048 on the longest edge. */
export function calculateSketchDocumentSize(width: number, height: number): Size {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const scale = Math.min(1, SKETCH_MAX_EDGE / Math.max(safeWidth, safeHeight));
  return { width: Math.max(1, Math.round(safeWidth * scale)), height: Math.max(1, Math.round(safeHeight * scale)) };
}

function isSameOriginUrl(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    // Cross-origin sources need CORS so the exported canvas is not tainted.
    if (/^https?:/i.test(src) && !isSameOriginUrl(src)) {
      image.crossOrigin = "anonymous";
    }
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) {
        reject(new Error("Image has no decodable pixels"));
        return;
      }
      resolve(image);
    };
    image.onerror = () => reject(new Error("Image failed to load"));
    image.src = src;
  });
}

export function canvasToBlob(canvas: HTMLCanvasElement, type = "image/png", quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Canvas export returned no data"));
          return;
        }
        resolve(blob);
      },
      type,
      quality
    );
  });
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("Blob could not be read"));
    reader.readAsDataURL(blob);
  });
}

export function canvasToDataUrl(canvas: HTMLCanvasElement, type = "image/png"): string {
  return canvas.toDataURL(type);
}

/** empty: every pixel opaque (nothing painted); full: every pixel transparent; partial: a mix. */
export function classifyMaskAlpha(imageData: ImageData): MaskCoverage {
  const data = imageData.data;
  const total = data.length / 4;
  let edited = 0;
  let fullyTransparent = 0;

  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) edited += 1;
    if (data[i] === 0) fullyTransparent += 1;
  }

  if (edited === 0) return "empty";
  if (fullyTransparent === total) return "full";
  return "partial";
}

export async function readMaskCoverage(maskDataUrl: string): Promise<MaskCoverage> {
  const image = await loadImage(maskDataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas 2D is not available");
  }
  ctx.drawImage(image, 0, 0);
  return classifyMaskAlpha(ctx.getImageData(0, 0, canvas.width, canvas.height));
}

async function fetchSourceBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  if (!response.ok) {
    throw new Error(`Image request failed with status ${response.status}`);
  }
  return response.blob();
}

/**
 * Turns a source (same-origin http(s) URL or data URL) into the PNG data URL that is sent to the
 * edit endpoint together with a mask of the same size.
 */
export async function prepareMaskTargetDataUrl(src: string): Promise<PreparedMaskTarget> {
  const image = await loadImage(src);
  const size = calculateMaskWorkingSize(image.naturalWidth, image.naturalHeight);
  const original = { originalWidth: image.naturalWidth, originalHeight: image.naturalHeight };

  if (!size.wasResized) {
    if (src.startsWith("data:")) {
      return { ...size, ...original, dataUrl: src };
    }
    const blob = await fetchSourceBlob(src);
    if (blob.type === "image/png") {
      return { ...size, ...original, dataUrl: await blobToDataUrl(blob) };
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D is not available");
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, size.width, size.height);

  return { ...size, ...original, dataUrl: await blobToDataUrl(await canvasToBlob(canvas, "image/png")) };
}

export interface MaskStroke {
  tool: "brush" | "eraser";
  size: number;
  points: Point[];
}

/** Fills the mask with opaque white, which means "keep this area unchanged". */
export function fillMaskKeepAll(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

/**
 * Paints a round stroke onto a mask canvas. The brush erases alpha (marks the area for editing)
 * and the eraser restores it.
 */
export function paintMaskStroke(ctx: CanvasRenderingContext2D, stroke: MaskStroke): void {
  if (!stroke.points.length) return;
  const radius = stroke.size / 2;

  ctx.save();
  ctx.globalCompositeOperation = stroke.tool === "brush" ? "destination-out" : "source-over";
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#ffffff";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = stroke.size;
  ctx.beginPath();
  ctx.arc(stroke.points[0].x, stroke.points[0].y, radius, 0, Math.PI * 2);
  ctx.fill();
  if (stroke.points.length > 1) {
    ctx.beginPath();
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let i = 1; i < stroke.points.length; i += 1) {
      ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/** Draws the keep-unchanged tint: a solid tint clipped to the opaque pixels of the mask. */
export function renderMaskOverlay(ctx: CanvasRenderingContext2D, mask: CanvasImageSource, width: number, height: number): void {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = MASK_OVERLAY_COLOR;
  ctx.fillRect(0, 0, width, height);
  // destination-out removes the tint where the mask is opaque (kept unchanged) and leaves it over
  // the painted (transparent) areas, so only the areas marked for editing are tinted.
  ctx.globalCompositeOperation = "destination-out";
  ctx.drawImage(mask, 0, 0);
  ctx.restore();
}

export interface ViewTransform {
  scale: number;
  x: number;
  y: number;
}

/** Visible area in frame layout coordinates (the frame is the unscaled layout box of the document). */
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const EDITOR_MIN_SCALE = 0.2;
export const EDITOR_MAX_SCALE = 8;
export const IDENTITY_TRANSFORM: ViewTransform = { scale: 1, x: 0, y: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Keeps the document inside the viewport: a document larger than the viewport never shows blank
 * edges, a smaller one may move but not leave the viewport.
 */
export function clampViewTransform(transform: ViewTransform, frameSize: Size, bounds: ViewBounds): ViewTransform {
  const scale = clamp(transform.scale, EDITOR_MIN_SCALE, EDITOR_MAX_SCALE);
  if (frameSize.width <= 0 || frameSize.height <= 0) {
    return { scale, x: transform.x, y: transform.y };
  }

  const clampAxis = (value: number, frameExtent: number, start: number, visible: number): number => {
    const scaled = frameExtent * scale;
    return scaled > visible ? clamp(value, start + visible - scaled, start) : clamp(value, start, start + visible - scaled);
  };

  return {
    scale,
    x: clampAxis(transform.x, frameSize.width, bounds.x, bounds.width),
    y: clampAxis(transform.y, frameSize.height, bounds.y, bounds.height)
  };
}

/** Zooms by `factor` while keeping the frame-local `point` fixed on screen. */
export function zoomAtPointBy(transform: ViewTransform, point: Point, factor: number, frameSize: Size, bounds: ViewBounds): ViewTransform {
  const localPoint = {
    x: (point.x - transform.x) / transform.scale,
    y: (point.y - transform.y) / transform.scale
  };
  const scale = clamp(transform.scale * factor, EDITOR_MIN_SCALE, EDITOR_MAX_SCALE);

  return clampViewTransform(
    {
      scale,
      x: point.x - localPoint.x * scale,
      y: point.y - localPoint.y * scale
    },
    frameSize,
    bounds
  );
}

export interface PinchTransformInput {
  startTransform: ViewTransform;
  startCentroid: Point;
  nextCentroid: Point;
  startDistance: number;
  nextDistance: number;
  frameSize: Size;
  bounds: ViewBounds;
}

/** Two-finger gesture: scales by the distance ratio and follows the moving centroid. */
export function getPinchTransform(input: PinchTransformInput): ViewTransform {
  const { startTransform } = input;
  const localPoint = {
    x: (input.startCentroid.x - startTransform.x) / startTransform.scale,
    y: (input.startCentroid.y - startTransform.y) / startTransform.scale
  };
  const distanceRatio = input.startDistance > 0 ? input.nextDistance / input.startDistance : 1;
  const scale = clamp(startTransform.scale * distanceRatio, EDITOR_MIN_SCALE, EDITOR_MAX_SCALE);

  return clampViewTransform(
    {
      scale,
      x: input.nextCentroid.x - localPoint.x * scale,
      y: input.nextCentroid.y - localPoint.y * scale
    },
    input.frameSize,
    input.bounds
  );
}

export function isViewZoomed(transform: ViewTransform): boolean {
  return Math.abs(transform.scale - 1) > 0.001 || Math.abs(transform.x) > 0.5 || Math.abs(transform.y) > 0.5;
}

/** Converts a CSS transform matrix string for a document paper layer. */
export function toCssTransform(transform: ViewTransform): string {
  return `matrix(${transform.scale}, 0, 0, ${transform.scale}, ${transform.x}, ${transform.y})`;
}

interface PanGesture {
  pointerId: number;
  startPoint: Point;
  startTransform: ViewTransform;
}

interface PinchGesture {
  startTransform: ViewTransform;
  startCentroid: Point;
  startDistance: number;
}

interface EditorViewportOptions {
  frameRef: RefObject<HTMLElement | null>;
  viewRef: RefObject<HTMLElement | null>;
  /** While false, no listeners are attached and gestures are ignored. */
  active: boolean;
  /** The active tool itself pans (hand tool). */
  panTool: boolean;
}

const WHEEL_ZOOM_SENSITIVITY = 0.0022;

function isEditableTarget(target: EventTarget | null): boolean {
  // Buttons and links keep Space activation; menu items keep their own keyboard handling.
  return (
    target instanceof Element &&
    target.closest("input, textarea, select, button, a[href], [role='menuitem'], [contenteditable='true']") !== null
  );
}

/**
 * Zoom and pan for the editors. The frame is the unscaled layout box of the document and is
 * transformed with `transform`; the view is the visible area that receives pointer and wheel
 * events. Pan with the hand tool, Space + drag or Alt + drag; zoom with the wheel (centered on
 * the pointer) or a two-finger pinch.
 */
export function useEditorViewport({ frameRef, viewRef, active, panTool }: EditorViewportOptions) {
  const [transform, setTransform] = useState<ViewTransform>(IDENTITY_TRANSFORM);
  const [frameWidth, setFrameWidth] = useState(0);
  const [isPanning, setIsPanning] = useState(false);
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [isAltPressed, setIsAltPressed] = useState(false);
  const transformRef = useRef<ViewTransform>(IDENTITY_TRANSFORM);
  const pointersRef = useRef(new Map<number, Point>());
  const pinchRef = useRef<PinchGesture | null>(null);
  const panRef = useRef<PanGesture | null>(null);

  const getFrameSize = useCallback((): Size => {
    const frame = frameRef.current;
    return frame ? { width: frame.clientWidth, height: frame.clientHeight } : { width: 0, height: 0 };
  }, [frameRef]);

  const getBounds = useCallback((): ViewBounds => {
    const frame = frameRef.current;
    const view = viewRef.current;
    if (!frame || !view) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    const frameRect = frame.getBoundingClientRect();
    const viewRect = view.getBoundingClientRect();
    return {
      x: viewRect.left - frameRect.left,
      y: viewRect.top - frameRect.top,
      width: viewRect.width,
      height: viewRect.height
    };
  }, [frameRef, viewRef]);

  const getFramePoint = useCallback(
    (point: Point): Point => {
      const rect = frameRef.current?.getBoundingClientRect();
      return rect ? { x: point.x - rect.left, y: point.y - rect.top } : point;
    },
    [frameRef]
  );

  const commit = useCallback(
    (next: ViewTransform) => {
      const clamped = clampViewTransform(next, getFrameSize(), getBounds());
      transformRef.current = clamped;
      setTransform(clamped);
    },
    [getBounds, getFrameSize]
  );

  useEffect(() => {
    if (!active) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.altKey) {
        setIsAltPressed(true);
      }
      if (event.code === "Space" && !isEditableTarget(event.target)) {
        event.preventDefault();
        setIsSpacePressed(true);
      }
    };
    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.code === "Space") {
        setIsSpacePressed(false);
      }
      if (event.key === "Alt") {
        setIsAltPressed(false);
      }
    };
    const handleBlur = (): void => {
      setIsSpacePressed(false);
      setIsAltPressed(false);
      // The pointer release may happen outside the window; drop any half-finished gesture.
      panRef.current = null;
      pinchRef.current = null;
      pointersRef.current.clear();
      setIsPanning(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, [active]);

  useEffect(() => {
    const frame = frameRef.current;
    const view = viewRef.current;
    if (!active || !frame || !view) {
      return;
    }

    // React registers wheel listeners as passive, so a native listener is needed to block page zoom and scrolling.
    const handleWheel = (event: WheelEvent): void => {
      // Scrolling inside a text field must not zoom the document.
      if (isEditableTarget(event.target)) {
        return;
      }

      event.preventDefault();
      const deltaY = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
      const factor = Math.exp(-deltaY * WHEEL_ZOOM_SENSITIVITY);
      const point = getFramePoint({ x: event.clientX, y: event.clientY });
      commit(zoomAtPointBy(transformRef.current, point, factor, getFrameSize(), getBounds()));
    };

    const observer = new ResizeObserver(() => {
      setFrameWidth(frame.clientWidth);
      commit(transformRef.current);
    });
    setFrameWidth(frame.clientWidth);
    view.addEventListener("wheel", handleWheel, { passive: false });
    observer.observe(frame);
    observer.observe(view);

    return () => {
      view.removeEventListener("wheel", handleWheel);
      observer.disconnect();
    };
  }, [active, commit, frameRef, getBounds, getFramePoint, getFrameSize, viewRef]);

  const releasePan = (): void => {
    if (panRef.current) {
      panRef.current = null;
      setIsPanning(false);
    }
  };

  /** Returns the gesture the viewport took over, or null when the pointer is free for the tool. */
  const pointerDown = (event: ReactPointerEvent<HTMLElement>): "pan" | "pinch" | null => {
    const wantsPan = panTool || event.altKey || isAltPressed || isSpacePressed;
    if (wantsPan) {
      const point = { x: event.clientX, y: event.clientY };
      if (event.pointerType === "touch") {
        pointersRef.current.set(event.pointerId, point);
      }
      panRef.current = { pointerId: event.pointerId, startPoint: point, startTransform: transformRef.current };
      setIsPanning(true);
      return "pan";
    }

    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size < 2) {
      return null;
    }

    const [first, second] = Array.from(pointersRef.current.values());
    releasePan();
    pinchRef.current = {
      startTransform: transformRef.current,
      startCentroid: getFramePoint({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }),
      startDistance: Math.hypot(first.x - second.x, first.y - second.y)
    };
    return "pinch";
  };

  /** Returns true when the move belonged to a viewport gesture. */
  const pointerMove = (event: ReactPointerEvent<HTMLElement>): boolean => {
    const point = { x: event.clientX, y: event.clientY };
    const pan = panRef.current;
    if (pan?.pointerId === event.pointerId) {
      if (pointersRef.current.has(event.pointerId)) {
        pointersRef.current.set(event.pointerId, point);
      }
      commit({
        scale: pan.startTransform.scale,
        x: pan.startTransform.x + point.x - pan.startPoint.x,
        y: pan.startTransform.y + point.y - pan.startPoint.y
      });
      return true;
    }

    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, point);
    }
    const pinch = pinchRef.current;
    if (!pinch || pointersRef.current.size < 2) {
      return false;
    }

    const [first, second] = Array.from(pointersRef.current.values());
    commit(
      getPinchTransform({
        startTransform: pinch.startTransform,
        startCentroid: pinch.startCentroid,
        nextCentroid: getFramePoint({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }),
        startDistance: pinch.startDistance,
        nextDistance: Math.hypot(first.x - second.x, first.y - second.y),
        frameSize: getFrameSize(),
        bounds: getBounds()
      })
    );
    return true;
  };

  const pointerUp = (event: ReactPointerEvent<HTMLElement>): void => {
    pointersRef.current.delete(event.pointerId);
    // A finger left after a pinch does not draw until every pointer is released.
    if (pointersRef.current.size === 0) {
      pinchRef.current = null;
    }
    if (panRef.current?.pointerId === event.pointerId) {
      releasePan();
    }
  };

  const isPanReady = panTool || isSpacePressed || isAltPressed;

  return {
    transform,
    frameWidth,
    isPanning,
    isPanReady,
    isZoomed: isViewZoomed(transform),
    commit,
    reset: (): void => commit(IDENTITY_TRANSFORM),
    pointerDown,
    pointerMove,
    pointerUp,
    /** True while a pinch happened and not every pointer has been released yet. */
    isPinching: (): boolean => pinchRef.current !== null
  };
}
