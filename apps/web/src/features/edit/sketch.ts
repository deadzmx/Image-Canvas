/**
 * Data model and pure drawing / hit-testing helpers for the sketch board.
 * All element coordinates are document pixels (the exported image size).
 */

import type { Point, Size } from "./imageEditGeometry";

export type SketchTool = "select" | "hand" | "pen" | "line" | "arrow" | "rect" | "ellipse" | "text" | "eraser";
export type SketchShapeKind = "line" | "arrow" | "rect" | "ellipse";
export type SketchHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export type SketchEndpoint = "start" | "end";

export interface SketchBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An eraser pass. Erase passes hang off the elements they touched and move with them. */
export interface SketchEraseStroke {
  width: number;
  points: Point[];
}

interface SketchStrokeBase {
  id: string;
  color: string;
  width: number;
  erase?: SketchEraseStroke[];
}

/** A previously saved markup layer, kept as a flat image that can only be erased or cleared. */
export interface SketchBaseElement {
  id: string;
  type: "base";
  erase?: SketchEraseStroke[];
}

export interface SketchPathElement extends SketchStrokeBase {
  type: "path";
  points: Point[];
}

export interface SketchShapeElement extends SketchStrokeBase {
  type: "shape";
  shape: SketchShapeKind;
  start: Point;
  end: Point;
}

export interface SketchTextElement extends SketchStrokeBase {
  type: "text";
  x: number;
  y: number;
  text: string;
  fontSize: number;
}

export type SketchElement = SketchBaseElement | SketchPathElement | SketchShapeElement | SketchTextElement;
export type SketchEditableElement = SketchPathElement | SketchShapeElement | SketchTextElement;

export const SKETCH_SHAPE_KINDS: readonly SketchShapeKind[] = ["line", "arrow", "rect", "ellipse"];
export const SKETCH_HANDLES: readonly SketchHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
export const SKETCH_FONT_FAMILY = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
export const SKETCH_LINE_HEIGHT = 1.3;
export const SKETCH_MIN_STROKE = 2;
export const SKETCH_MAX_STROKE = 40;
export const SKETCH_DEFAULT_STROKE = 8;
export const SKETCH_BASE_ELEMENT_ID = "sketch-base";
/** Minimum on-screen distance in CSS pixels that still counts as hitting a stroke. */
export const SKETCH_HIT_TOLERANCE_CSS_PX = 6;

export function createSketchId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Text size follows the line width slider so one control drives both. */
export function getSketchFontSize(strokeWidth: number): number {
  return Math.round(20 + strokeWidth * 4);
}

export function getSketchEraserWidth(strokeWidth: number): number {
  return Math.max(16, strokeWidth * 2);
}

export function getRawBounds(points: readonly Point[]): SketchBounds {
  if (!points.length) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Converts a shape into polylines shared by drawing and hit testing. */
export function getShapePolylines(element: SketchShapeElement): Point[][] {
  const { start, end } = element;
  if (element.shape === "line") {
    return [[start, end]];
  }
  if (element.shape === "arrow") {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    const head = Math.min(length * 0.45, Math.max(24, element.width * 4));
    const wing = (offset: number): Point => ({ x: end.x - head * Math.cos(angle + offset), y: end.y - head * Math.sin(angle + offset) });
    return [[start, end], [wing(-Math.PI / 6), end, wing(Math.PI / 6)]];
  }

  const bounds = getRawBounds([start, end]);
  const at = (u: number, v: number): Point => ({ x: bounds.x + bounds.width * u, y: bounds.y + bounds.height * v });
  if (element.shape === "rect") {
    return [[at(0, 0), at(1, 0), at(1, 1), at(0, 1), at(0, 0)]];
  }

  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const points: Point[] = [];
  for (let index = 0; index <= 72; index += 1) {
    const theta = (index / 72) * Math.PI * 2;
    points.push({ x: centerX + (bounds.width / 2) * Math.cos(theta), y: centerY + (bounds.height / 2) * Math.sin(theta) });
  }
  return [points];
}

export function measureTextElement(ctx: CanvasRenderingContext2D, element: SketchTextElement): Size {
  ctx.save();
  ctx.font = `${element.fontSize}px ${SKETCH_FONT_FAMILY}`;
  const lines = element.text.split("\n");
  const width = Math.max(element.fontSize, ...lines.map((line) => ctx.measureText(line).width));
  ctx.restore();
  return { width, height: Math.max(1, lines.length) * element.fontSize * SKETCH_LINE_HEIGHT };
}

export function getElementBounds(element: SketchElement, ctx: CanvasRenderingContext2D): SketchBounds {
  if (element.type === "base") {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (element.type === "text") {
    return { x: element.x, y: element.y, ...measureTextElement(ctx, element) };
  }
  const points = element.type === "path" ? element.points : getShapePolylines(element).flat();
  const raw = getRawBounds(points);
  const pad = element.width / 2;
  return { x: raw.x - pad, y: raw.y - pad, width: raw.width + pad * 2, height: raw.height + pad * 2 };
}

export function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

export function distanceToPolyline(point: Point, points: readonly Point[]): number {
  if (points.length === 0) {
    return Infinity;
  }
  if (points.length === 1) {
    return Math.hypot(point.x - points[0].x, point.y - points[0].y);
  }
  let min = Infinity;
  for (let index = 1; index < points.length; index += 1) {
    min = Math.min(min, distanceToSegment(point, points[index - 1], points[index]));
  }
  return min;
}

function boundsContain(bounds: SketchBounds, point: Point, pad: number): boolean {
  return (
    point.x >= bounds.x - pad &&
    point.x <= bounds.x + bounds.width + pad &&
    point.y >= bounds.y - pad &&
    point.y <= bounds.y + bounds.height + pad
  );
}

export interface SketchHitOptions {
  /** Extra reach in document pixels. */
  tolerance: number;
  /** Select also hits the inside of closed shapes; erase only touches outlines so a wide eraser cannot delete a large rectangle from its middle. */
  mode: "select" | "erase";
  ctx: CanvasRenderingContext2D;
}

export function hitTestElement(element: SketchElement, point: Point, options: SketchHitOptions): boolean {
  const { tolerance, mode, ctx } = options;
  if (element.type === "base") {
    return mode === "erase";
  }
  if (element.type === "text") {
    return boundsContain(getElementBounds(element, ctx), point, tolerance);
  }

  const reach = element.width / 2 + tolerance;
  if (element.type === "path") {
    return distanceToPolyline(point, element.points) <= reach;
  }

  const polylines = getShapePolylines(element);
  if (polylines.some((line) => distanceToPolyline(point, line) <= reach)) {
    return true;
  }
  return mode === "select" && (element.shape === "rect" || element.shape === "ellipse") && boundsContain(getElementBounds(element, ctx), point, 0);
}

export function findTopElementAt(
  elements: readonly SketchElement[],
  point: Point,
  options: SketchHitOptions
): SketchEditableElement | null {
  for (let index = elements.length - 1; index >= 0; index -= 1) {
    const element = elements[index];
    if (element.type !== "base" && hitTestElement(element, point, options)) {
      return element;
    }
  }
  return null;
}

export function getHandlePoint(bounds: SketchBounds, handle: SketchHandle): Point {
  const u = handle.includes("w") ? 0 : handle.includes("e") ? 1 : 0.5;
  const v = handle.includes("n") ? 0 : handle.includes("s") ? 1 : 0.5;
  return { x: bounds.x + bounds.width * u, y: bounds.y + bounds.height * v };
}

/**
 * New bounds for dragging `handle` to `point`; the opposite side stays fixed and the box cannot
 * flip. Pass `aspect` to lock the width / height ratio.
 */
export function resizeBounds(bounds: SketchBounds, handle: SketchHandle, point: Point, minSize = 8, aspect?: number): SketchBounds {
  let left = bounds.x;
  let top = bounds.y;
  let right = bounds.x + bounds.width;
  let bottom = bounds.y + bounds.height;
  if (handle.includes("w")) left = Math.min(point.x, right - minSize);
  if (handle.includes("e")) right = Math.max(point.x, left + minSize);
  if (handle.includes("n")) top = Math.min(point.y, bottom - minSize);
  if (handle.includes("s")) bottom = Math.max(point.y, top + minSize);
  if (!aspect || !Number.isFinite(aspect)) {
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  const isCorner = handle.length === 2;
  const horizontal = handle === "e" || handle === "w";
  let width = right - left;
  let height = bottom - top;
  if (isCorner ? width / height > aspect : horizontal) {
    height = width / aspect;
  } else {
    width = height * aspect;
  }
  return {
    x: handle.includes("w") ? right - width : left,
    y: handle.includes("n") ? bottom - height : top,
    width,
    height
  };
}

/** Shift constraint for lines: snaps `point` to a multiple of 45 degrees around `origin`. */
export function snapToAngle(origin: Point, point: Point): Point {
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(point.y - origin.y, point.x - origin.x) / step) * step;
  const length = Math.hypot(point.x - origin.x, point.y - origin.y);
  return { x: origin.x + length * Math.cos(angle), y: origin.y + length * Math.sin(angle) };
}

export function isLineShape(element: SketchElement): element is SketchShapeElement {
  return element.type === "shape" && (element.shape === "line" || element.shape === "arrow");
}

/** Inserts points along each segment so a fast eraser swipe still covers the pixels it passed. */
export function densifyPoints(points: readonly Point[], spacing: number): Point[] {
  const result: Point[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    if (result.length && spacing > 0) {
      const previous = result[result.length - 1];
      const distance = Math.hypot(current.x - previous.x, current.y - previous.y);
      const steps = Math.ceil(distance / spacing) - 1;
      for (let step = 1; step <= steps; step += 1) {
        const ratio = step / (steps + 1);
        result.push({ x: previous.x + (current.x - previous.x) * ratio, y: previous.y + (current.y - previous.y) * ratio });
      }
    }
    result.push({ x: current.x, y: current.y });
  }
  return result;
}

function mapErase(element: SketchEditableElement, map: (point: Point) => Point, widthScale = 1): SketchEraseStroke[] | undefined {
  return element.erase?.map((stroke) => ({ width: stroke.width * widthScale, points: stroke.points.map(map) }));
}

export function moveElement(element: SketchEditableElement, dx: number, dy: number): SketchEditableElement {
  const map = (point: Point): Point => ({ x: point.x + dx, y: point.y + dy });
  const erase = mapErase(element, map);
  if (element.type === "text") {
    return { ...element, erase, x: element.x + dx, y: element.y + dy };
  }
  if (element.type === "path") {
    return { ...element, erase, points: element.points.map(map) };
  }
  return { ...element, erase, start: map(element.start), end: map(element.end) };
}

/** Linearly maps an element from `from` bounds to `to` bounds; a flat axis only translates. */
export function transformElement(
  element: SketchEditableElement,
  from: SketchBounds,
  to: SketchBounds,
  handle: SketchHandle
): SketchEditableElement {
  if (element.type === "text") {
    // Text scales uniformly and keeps the corner opposite the dragged handle fixed.
    const horizontal = handle === "e" || handle === "w";
    const raw = horizontal ? to.width / Math.max(1, from.width) : to.height / Math.max(1, from.height);
    const scale = Math.min(
      getSketchFontSize(SKETCH_MAX_STROKE) / element.fontSize,
      Math.max(getSketchFontSize(SKETCH_MIN_STROKE) / element.fontSize, raw)
    );
    const x = handle.includes("w") ? from.x + from.width * (1 - scale) : from.x;
    const y = handle.includes("n") ? from.y + from.height * (1 - scale) : from.y;
    const mapText = (point: Point): Point => ({ x: x + (point.x - from.x) * scale, y: y + (point.y - from.y) * scale });
    return { ...element, erase: mapErase(element, mapText, scale), x, y, fontSize: element.fontSize * scale };
  }

  const map = (point: Point): Point => ({
    x: from.width < 1 ? point.x + to.x - from.x : to.x + ((point.x - from.x) / from.width) * to.width,
    y: from.height < 1 ? point.y + to.y - from.y : to.y + ((point.y - from.y) / from.height) * to.height
  });
  const erase = mapErase(element, map);
  if (element.type === "path") {
    return { ...element, erase, points: element.points.map(map) };
  }
  return { ...element, erase, start: map(element.start), end: map(element.end) };
}

/** Geometry bounds without the stroke padding; resizing starts from these so strokes do not drift. */
export function getTransformBounds(element: SketchEditableElement, ctx: CanvasRenderingContext2D): SketchBounds {
  const bounds = getElementBounds(element, ctx);
  if (element.type === "text") {
    return bounds;
  }
  const pad = element.width / 2;
  return { x: bounds.x + pad, y: bounds.y + pad, width: bounds.width - pad * 2, height: bounds.height - pad * 2 };
}

function traceSmoothPath(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 2) {
    ctx.lineTo(points[1].x, points[1].y);
    return;
  }
  // Quadratic curves through segment midpoints keep freehand strokes smooth without corner rounding.
  for (let index = 1; index < points.length - 1; index += 1) {
    const mid = { x: (points[index].x + points[index + 1].x) / 2, y: (points[index].y + points[index + 1].y) / 2 };
    ctx.quadraticCurveTo(points[index].x, points[index].y, mid.x, mid.y);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
}

export interface SketchDrawOptions {
  /** Image source of the saved markup layer (the "base" element). */
  baseSource?: CanvasImageSource | null;
  docSize?: Size;
}

export function drawSketchElement(ctx: CanvasRenderingContext2D, element: SketchElement, options: SketchDrawOptions = {}): void {
  if (element.type === "base") {
    if (options.baseSource && options.docSize) {
      ctx.drawImage(options.baseSource, 0, 0, options.docSize.width, options.docSize.height);
    }
    return;
  }

  ctx.save();
  ctx.strokeStyle = element.color;
  ctx.fillStyle = element.color;
  ctx.lineWidth = element.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (element.type === "text") {
    ctx.font = `${element.fontSize}px ${SKETCH_FONT_FAMILY}`;
    ctx.textBaseline = "top";
    element.text.split("\n").forEach((line, index) => {
      ctx.fillText(line, element.x, element.y + index * element.fontSize * SKETCH_LINE_HEIGHT);
    });
  } else if (element.type === "path") {
    if (element.points.length === 1) {
      ctx.beginPath();
      ctx.arc(element.points[0].x, element.points[0].y, element.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (element.points.length > 1) {
      traceSmoothPath(ctx, element.points);
      ctx.stroke();
    }
  } else {
    for (const line of getShapePolylines(element)) {
      ctx.beginPath();
      ctx.moveTo(line[0].x, line[0].y);
      for (const point of line.slice(1)) {
        ctx.lineTo(point.x, point.y);
      }
      ctx.stroke();
    }
  }
  ctx.restore();
}

/** Removes the pixels under an eraser pass from whatever is already on the canvas. */
export function drawEraseStroke(ctx: CanvasRenderingContext2D, stroke: SketchEraseStroke): void {
  if (!stroke.points.length) return;
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = stroke.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.arc(stroke.points[0].x, stroke.points[0].y, stroke.width / 2, 0, Math.PI * 2);
  ctx.fill();
  if (stroke.points.length > 1) {
    ctx.beginPath();
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let index = 1; index < stroke.points.length; index += 1) {
      ctx.lineTo(stroke.points[index].x, stroke.points[index].y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export interface SketchRenderOptions extends SketchDrawOptions {
  scratch?: HTMLCanvasElement;
}

function renderErasedElement(
  ctx: CanvasRenderingContext2D,
  element: SketchElement,
  scratch: HTMLCanvasElement,
  options: SketchDrawOptions
): void {
  const scratchCtx = scratch.getContext("2d");
  if (!scratchCtx) return;
  const bounds = getElementBounds(element, scratchCtx);
  const x = Math.floor(bounds.x) - 2;
  const y = Math.floor(bounds.y) - 2;
  // Resizing a canvas also clears it.
  scratch.width = Math.max(1, Math.ceil(bounds.width) + 4);
  scratch.height = Math.max(1, Math.ceil(bounds.height) + 4);
  scratchCtx.setTransform(1, 0, 0, 1, -x, -y);
  drawSketchElement(scratchCtx, element, options);
  for (const stroke of element.erase ?? []) {
    drawEraseStroke(scratchCtx, stroke);
  }
  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(scratch, x, y);
}

/**
 * Draws an element with its eraser passes applied. Elements with eraser passes go through a
 * scratch canvas first so the erase cannot cut into neighbouring elements.
 */
export function drawSketchElementWithErase(ctx: CanvasRenderingContext2D, element: SketchElement, options: SketchRenderOptions = {}): void {
  if (!element.erase?.length) {
    drawSketchElement(ctx, element, options);
    return;
  }

  if (element.type === "base") {
    // The base is always rendered first, so erasing it directly cannot affect other elements.
    drawSketchElement(ctx, element, options);
    for (const stroke of element.erase) {
      drawEraseStroke(ctx, stroke);
    }
    return;
  }

  if (!options.scratch) {
    drawSketchElement(ctx, element, options);
    return;
  }
  renderErasedElement(ctx, element, options.scratch, options);
}

/** Paints the transparent markup layer: every element in order plus an optional live eraser preview. */
export function renderSketchInk(
  canvas: HTMLCanvasElement,
  elements: readonly SketchElement[],
  docSize: Size,
  options: SketchRenderOptions & { liveErase?: SketchEraseStroke | null } = {}
): void {
  if (canvas.width !== docSize.width || canvas.height !== docSize.height) {
    canvas.width = docSize.width;
    canvas.height = docSize.height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, docSize.width, docSize.height);
  for (const element of elements) {
    drawSketchElementWithErase(ctx, element, options);
  }
  if (options.liveErase) {
    drawEraseStroke(ctx, options.liveErase);
  }
}

/** True when the element still has visible pixels after its eraser passes. */
export function isSketchElementVisible(element: SketchElement, options: SketchRenderOptions): boolean {
  if (!element.erase?.length) {
    return true;
  }
  // A dedicated canvas is created per call: its context must be the first one requested so the read-back hint applies.
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx) return true;
  const canvas = ctx.canvas;
  const docSize = options.docSize ?? { width: 1, height: 1 };
  const geometryBounds = element.type === "base" ? { x: 0, y: 0, ...docSize } : getElementBounds(element, ctx);
  canvas.width = Math.max(1, Math.ceil(geometryBounds.width) + 4);
  canvas.height = Math.max(1, Math.ceil(geometryBounds.height) + 4);
  const offsetX = Math.floor(geometryBounds.x) - 2;
  const offsetY = Math.floor(geometryBounds.y) - 2;
  ctx.setTransform(1, 0, 0, 1, -offsetX, -offsetY);
  drawSketchElement(ctx, element, options);
  for (const stroke of element.erase) {
    drawEraseStroke(ctx, stroke);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] > 8) return true;
  }
  return false;
}

/** Selection outline padding and handle size in CSS pixels, converted to document pixels by the caller. */
export const SKETCH_SELECTION_PAD_CSS_PX = 6;
export const SKETCH_HANDLE_SIZE_CSS_PX = 9;
export const SKETCH_HANDLE_HIT_CSS_PX = 11;
export const SKETCH_MIN_SHAPE_CSS_PX = 4;

/** Bounds of the dashed selection box drawn around an element. */
export function getSketchSelectionBox(element: SketchEditableElement, ctx: CanvasRenderingContext2D, viewScale: number): SketchBounds {
  const bounds = getElementBounds(element, ctx);
  const pad = SKETCH_SELECTION_PAD_CSS_PX / viewScale;
  return { x: bounds.x - pad, y: bounds.y - pad, width: bounds.width + pad * 2, height: bounds.height + pad * 2 };
}

/** Which resize handle (or line endpoint) sits under a document point. */
export function getSketchHandleAt(
  element: SketchEditableElement,
  point: Point,
  ctx: CanvasRenderingContext2D,
  viewScale: number
): SketchHandle | SketchEndpoint | null {
  const reach = SKETCH_HANDLE_HIT_CSS_PX / viewScale;
  const near = (target: Point): boolean => Math.abs(target.x - point.x) <= reach && Math.abs(target.y - point.y) <= reach;
  if (isLineShape(element)) {
    return near(element.end) ? "end" : near(element.start) ? "start" : null;
  }
  const box = getSketchSelectionBox(element, ctx, viewScale);
  return SKETCH_HANDLES.find((handle) => near(getHandlePoint(box, handle))) ?? null;
}

export const SKETCH_HANDLE_CURSORS: Record<SketchHandle, string> = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize"
};

/** Draws the dashed selection box and its resize handles in document coordinates. */
export function drawSketchSelection(
  ctx: CanvasRenderingContext2D,
  element: SketchEditableElement,
  viewScale: number,
  measureCtx: CanvasRenderingContext2D
): void {
  if (viewScale <= 0) return;
  const unit = 1 / viewScale;

  ctx.save();
  ctx.strokeStyle = "#0f766e";
  ctx.fillStyle = "#fffdf8";
  ctx.lineWidth = 1.5 * unit;

  if (isLineShape(element)) {
    // Lines and arrows expose their two endpoints instead of a box.
    const radius = 5 * unit;
    for (const endpoint of [element.start, element.end]) {
      ctx.beginPath();
      ctx.arc(endpoint.x, endpoint.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  const box = getSketchSelectionBox(element, measureCtx, viewScale);
  ctx.setLineDash([6 * unit, 4 * unit]);
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.setLineDash([]);

  const size = SKETCH_HANDLE_SIZE_CSS_PX * unit;
  for (const handle of SKETCH_HANDLES) {
    const point = getHandlePoint(box, handle);
    ctx.fillRect(point.x - size / 2, point.y - size / 2, size, size);
    ctx.strokeRect(point.x - size / 2, point.y - size / 2, size, size);
  }
  ctx.restore();
}
