import type { Box, Editor, TLImageShape, TLShape, TLShapeId } from "tldraw";
import type { ReferenceImageInput } from "@gpt-image-canvas/shared";
import { AGENT_PLAN_NODE_TYPE } from "../agent/AgentPlanNodeModel";
import { blobToDataUrl, calculateMaskWorkingSize, loadImage, readMaskCoverage, type MaskCoverage } from "../edit/imageEditGeometry";
import { GENERATION_PLACEHOLDER_TYPE } from "./GenerationPlaceholderModel";

/**
 * Canvas-side mask and markup helpers. Shapes drawn while "paint on canvas" is active carry
 * `meta.generationMask`; this module finds them, converts them into the PNG mask expected by
 * /api/images/edit, and composes canvas markup onto its image. Everything here reads the editor
 * but never writes to it.
 */

export const GENERATION_MASK_META_KEY = "generationMask";
/** Shape id of the image a mask stroke was painted for; absent on strokes from older sessions. */
export const GENERATION_MASK_TARGET_META_KEY = "generationMaskTarget";
export const GENERATION_MARKUP_META_KEY = "generationMarkup";
/** Shape id of the image a markup shape was drawn for. */
export const GENERATION_MARKUP_TARGET_META_KEY = "generationMarkupTarget";

/** Longest edge allowed for a composed reference image. */
const COMPOSITE_MAX_EDGE = 2048;

/** Shapes that hold external content or app state and are never treated as markup. */
const NON_MARKUP_SHAPE_TYPES = new Set(["image", "video", "bookmark", "embed", GENERATION_PLACEHOLDER_TYPE, AGENT_PLAN_NODE_TYPE]);

export interface CanvasEditShapeIds {
  maskStrokes: string[];
  markup: string[];
}

export interface CanvasMaskExport {
  maskDataUrl: string;
  /** Reference image that matches the mask size. */
  referenceImage: ReferenceImageInput;
  coverage: MaskCoverage;
}

export interface CanvasMarkupComposite {
  dataUrl: string;
  width: number;
  height: number;
}

const EMPTY_SHAPE_IDS: CanvasEditShapeIds = { maskStrokes: [], markup: [] };

export function isGenerationMaskShape(shape: TLShape | undefined): boolean {
  return shape?.type === "draw" && shape.meta?.[GENERATION_MASK_META_KEY] === true;
}

export function isCanvasMarkupShape(shape: TLShape): boolean {
  if (NON_MARKUP_SHAPE_TYPES.has(shape.type) || shape.type === "group" || shape.type === "frame") {
    return false;
  }

  return !isGenerationMaskShape(shape);
}

/** True when the image is displayed rotated (its own rotation or an ancestor's). */
export function isRotatedImage(editor: Editor, imageShape: TLImageShape): boolean {
  const rotation = editor.getShapePageTransform(imageShape.id).rotation();
  return Math.abs(Math.atan2(Math.sin(rotation), Math.cos(rotation))) > 1e-4;
}

/**
 * Canvas paint and markup rely on the visible rectangle matching the file. Rotated images and
 * circular crops break that mapping, so those use the dialog editors instead.
 */
export function isCanvasEditUnsupported(editor: Editor, imageShape: TLImageShape): boolean {
  return isRotatedImage(editor, imageShape) || imageShape.props.crop?.isCircle === true;
}

/** The visible part of the image as fractions of the file, from the left, top, right and bottom edges. */
function visibleImageCrop(imageShape: TLImageShape): { left: number; top: number; right: number; bottom: number } {
  const crop = imageShape.props.crop;
  if (!crop) {
    return { left: 0, top: 0, right: 0, bottom: 0 };
  }

  return {
    left: Math.min(Math.max(crop.topLeft.x, 0), 1),
    top: Math.min(Math.max(crop.topLeft.y, 0), 1),
    right: 1 - Math.min(Math.max(crop.bottomRight.x, 0), 1),
    bottom: 1 - Math.min(Math.max(crop.bottomRight.y, 0), 1)
  };
}

/** Pixel size of the part of the image that is currently visible, i.e. the file size minus the crop. */
export function displayedImageSize(editor: Editor, imageShape: TLImageShape): { width: number; height: number } {
  const asset = imageShape.props.assetId ? editor.getAsset(imageShape.props.assetId) : undefined;
  const pixelWidth = asset?.type === "image" ? asset.props.w : imageShape.props.w;
  const pixelHeight = asset?.type === "image" ? asset.props.h : imageShape.props.h;
  const crop = visibleImageCrop(imageShape);
  return {
    width: Math.max(1, Math.round(pixelWidth * (1 - crop.left - crop.right))),
    height: Math.max(1, Math.round(pixelHeight * (1 - crop.top - crop.bottom)))
  };
}

function imagePageBounds(editor: Editor, imageShape: TLImageShape): Box | undefined {
  const bounds = editor.getShapePageBounds(imageShape.id);
  return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : undefined;
}

/** Draw strokes painted as a mask that belong to the image. Strokes still being drawn are skipped. */
export function collectCanvasMaskStrokes(editor: Editor, imageShape: TLImageShape): TLShape[] {
  const bounds = imagePageBounds(editor, imageShape);
  if (!bounds) {
    return [];
  }

  return editor.getCurrentPageShapes().filter((shape) => {
    if (!isGenerationMaskShape(shape) || shape.type === "draw" && shape.props.isComplete === false) {
      return false;
    }

    // New strokes record their target image, so overlapping images no longer share masks.
    // Older strokes have no target and keep the previous overlap-based behavior.
    const targetShapeId = shape.meta?.[GENERATION_MASK_TARGET_META_KEY];
    if (typeof targetShapeId === "string") {
      return targetShapeId === imageShape.id;
    }

    const strokeBounds = editor.getShapePageBounds(shape.id);
    return strokeBounds !== undefined && strokeBounds.collides(bounds);
  });
}

/** Non-container shapes overlapping the image that are neither the image nor mask strokes. */
export function collectCanvasMarkupShapes(editor: Editor, imageShape: TLImageShape): TLShape[] {
  const bounds = imagePageBounds(editor, imageShape);
  if (!bounds) {
    return [];
  }

  // Shapes below the image are hidden behind it on the canvas, so markup belonging to another
  // image underneath is not composed into this one.
  const sortedShapes = editor.getCurrentPageShapesSorted();
  const imageDepth = sortedShapes.findIndex((shape) => shape.id === imageShape.id);

  return sortedShapes.filter((shape, depth) => {
    if (depth < imageDepth || shape.id === imageShape.id || !isCanvasMarkupShape(shape)) {
      return false;
    }

    // Newer shapes record their target image, so overlapping images no longer share markup.
    const targetShapeId = shape.meta?.[GENERATION_MARKUP_TARGET_META_KEY];
    if (typeof targetShapeId === "string") {
      return targetShapeId === imageShape.id;
    }

    const shapeBounds = editor.getShapePageBounds(shape.id);
    return shapeBounds !== undefined && shapeBounds.collides(bounds);
  });
}

export function collectCanvasEditShapeIds(editor: Editor, imageShape: TLImageShape): CanvasEditShapeIds {
  const maskStrokes = collectCanvasMaskStrokes(editor, imageShape).map((shape) => shape.id);
  const markup = collectCanvasMarkupShapes(editor, imageShape).map((shape) => shape.id);
  return maskStrokes.length === 0 && markup.length === 0 ? EMPTY_SHAPE_IDS : { maskStrokes, markup };
}

export function areCanvasEditShapeIdsEqual(left: CanvasEditShapeIds, right: CanvasEditShapeIds): boolean {
  return left.maskStrokes.length === right.maskStrokes.length && left.markup.length === right.markup.length &&
    left.maskStrokes.every((id, index) => id === right.maskStrokes[index]) &&
    left.markup.every((id, index) => id === right.markup[index]);
}

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D is not available");
  }

  return ctx;
}

/**
 * Exports an image shape, optionally with shapes on top of it, to a PNG data URL. The export
 * always covers the page bounds of the image, so the result lines up with what the user sees.
 */
async function exportImageRegion(
  editor: Editor,
  shapeIds: TLShapeId[],
  bounds: Box,
  width: number,
  height: number
): Promise<string> {
  const { blob } = await editor.toImage(shapeIds, {
    bounds,
    // Using the smaller ratio prevents a very narrow or flat shape from producing an enormous
    // intermediate bitmap; the result is normalized to the requested size below.
    scale: Math.min(width / bounds.width, height / bounds.height),
    background: false,
    padding: 0,
    pixelRatio: 1
  });
  const dataUrl = await blobToDataUrl(blob);
  // The SVG rasterizer rounds the export size, so the result is normalized to the exact size.
  const image = await loadImage(dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvasContext(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

/**
 * Draws the visible (cropped) part of the asset the way tldraw displays it: stretched over the
 * image shape's bounds. An image whose pixels have a different aspect ratio than its shape stays
 * aligned with the canvas, so markup drawn on the canvas lands in the right place.
 */
async function drawDisplayedImage(
  imageShape: TLImageShape,
  imageUrl: string,
  width: number,
  height: number
): Promise<HTMLCanvasElement> {
  const referenceImage = await loadImage(imageUrl);
  const crop = visibleImageCrop(imageShape);
  const sourceX = crop.left * referenceImage.naturalWidth;
  const sourceY = crop.top * referenceImage.naturalHeight;
  const sourceWidth = referenceImage.naturalWidth * (1 - crop.left - crop.right);
  const sourceHeight = referenceImage.naturalHeight * (1 - crop.top - crop.bottom);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvasContext(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // tldraw mirrors flipped images with a CSS transform; the export has to match.
  const flipX = imageShape.props.flipX === true;
  const flipY = imageShape.props.flipY === true;
  ctx.save();
  ctx.translate(flipX ? width : 0, flipY ? height : 0);
  ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
  ctx.drawImage(referenceImage, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
  ctx.restore();
  return canvas;
}

/**
 * Turns canvas strokes into a mask and a reference image of the same size.
 * The mask is white everywhere except where the strokes are, which become transparent.
 */
export async function exportCanvasMask(
  editor: Editor,
  imageShape: TLImageShape,
  strokes: TLShape[],
  imageUrl: string,
  fileName: string
): Promise<CanvasMaskExport> {
  const bounds = imagePageBounds(editor, imageShape);
  if (!bounds || strokes.length === 0) {
    throw new Error("Mask strokes are missing");
  }

  const displayed = displayedImageSize(editor, imageShape);
  const workingSize = calculateMaskWorkingSize(displayed.width, displayed.height);
  const { width, height } = workingSize;

  const [strokeDataUrl, referenceCanvas] = await Promise.all([
    exportImageRegion(
      editor,
      strokes.map((shape) => shape.id),
      bounds,
      width,
      height
    ),
    drawDisplayedImage(imageShape, imageUrl, width, height)
  ]);
  const strokeImage = await loadImage(strokeDataUrl);

  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = width;
  maskCanvas.height = height;
  const maskCtx = canvasContext(maskCanvas);
  maskCtx.fillStyle = "#ffffff";
  maskCtx.fillRect(0, 0, width, height);
  maskCtx.globalCompositeOperation = "destination-out";
  maskCtx.drawImage(strokeImage, 0, 0, width, height);
  const maskDataUrl = maskCanvas.toDataURL("image/png");

  return {
    maskDataUrl,
    referenceImage: {
      dataUrl: referenceCanvas.toDataURL("image/png"),
      fileName
    },
    coverage: await readMaskCoverage(maskDataUrl)
  };
}

/**
 * Composes the image with the markup shapes on top of it into a single reference image.
 * The image is drawn by this module (not by the tldraw exporter) so it fills the same area as on
 * the canvas; only the markup shapes go through `toImage`.
 */
export async function exportCanvasMarkupComposite(
  editor: Editor,
  imageShape: TLImageShape,
  markupShapes: TLShape[],
  imageUrl: string
): Promise<CanvasMarkupComposite> {
  const bounds = imagePageBounds(editor, imageShape);
  if (!bounds || markupShapes.length === 0) {
    throw new Error("Markup shapes are missing");
  }

  // Match the pixel size of the displayed image so small canvas images keep their detail.
  const displayed = displayedImageSize(editor, imageShape);
  const longestEdge = Math.min(Math.max(displayed.width, displayed.height), COMPOSITE_MAX_EDGE);
  const scale = longestEdge / Math.max(bounds.width, bounds.height);
  const width = Math.max(1, Math.round(bounds.width * scale));
  const height = Math.max(1, Math.round(bounds.height * scale));

  const [markupDataUrl, compositeCanvas] = await Promise.all([
    exportImageRegion(
      editor,
      markupShapes.map((shape) => shape.id),
      bounds,
      width,
      height
    ),
    drawDisplayedImage(imageShape, imageUrl, width, height)
  ]);
  const markupImage = await loadImage(markupDataUrl);
  canvasContext(compositeCanvas).drawImage(markupImage, 0, 0, width, height);

  return {
    dataUrl: compositeCanvas.toDataURL("image/png"),
    width,
    height
  };
}
