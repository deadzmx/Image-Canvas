import { AlertTriangle, Eraser, Hand, Info, Loader2, Maximize, Paintbrush, Redo2, Trash2, Undo2, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useI18n } from "../../shared/i18n";
import {
  canvasToDataUrl,
  classifyMaskAlpha,
  fillMaskKeepAll,
  loadImage,
  paintMaskStroke,
  prepareMaskTargetDataUrl,
  renderMaskOverlay,
  toCssTransform,
  useEditorViewport,
  type MaskStroke,
  type Point,
  type Size
} from "./imageEditGeometry";

export interface MaskEditorSaveResult {
  /** Working image (PNG data URL) that must be sent to the edit endpoint together with the mask. */
  targetImageDataUrl: string;
  /** PNG data URL: opaque white keeps an area, transparent marks it for editing. */
  maskDataUrl: string;
  width: number;
  height: number;
}

export interface MaskEditorDialogProps {
  open: boolean;
  /** Source image; a same-origin URL such as /api/assets/:id or a data URL. */
  imageUrl: string;
  /** Previously saved mask, loaded so the user can continue editing. */
  initialMaskDataUrl?: string | null;
  onSave: (result: MaskEditorSaveResult) => Promise<void> | void;
  /** Shows the "remove mask" action when a saved mask is present. */
  onRemove?: () => void;
  onClose: () => void;
}

type MaskTool = "brush" | "eraser" | "hand";
type MaskStatus = "loading" | "ready" | "error";
type MaskOperation = { kind: "stroke" } & MaskStroke | { kind: "clear" };

interface ActiveMaskStroke {
  pointerId: number;
  tool: "brush" | "eraser";
  size: number;
  points: Point[];
}

interface EditorNotice {
  tone: "error" | "info";
  text: string;
}

const BRUSH_MIN_SIZE = 8;
const BRUSH_MAX_SIZE = 220;
const BRUSH_DEFAULT_SIZE = 64;
const BRUSH_KEYBOARD_STEP = 4;

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MaskEditorDialog(props: MaskEditorDialogProps) {
  if (!props.open) {
    return null;
  }

  return <MaskEditor {...props} />;
}

function MaskEditor({ imageUrl, initialMaskDataUrl, onSave, onRemove, onClose }: MaskEditorDialogProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const imageCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // The mask itself is an offscreen canvas: opaque white keeps an area, transparent marks it for editing.
  const [maskCanvas] = useState(() => document.createElement("canvas"));
  // History stores strokes rather than pixel snapshots; undo replays the remaining strokes.
  const undoStackRef = useRef<MaskOperation[]>([]);
  const redoStackRef = useRef<MaskOperation[]>([]);
  const baseMaskRef = useRef<HTMLImageElement | null>(null);
  const activeStrokeRef = useRef<ActiveMaskStroke | null>(null);
  const overlayFrameRef = useRef<number | null>(null);
  const translateRef = useRef(t);
  translateRef.current = t;

  // The draft can finish loading from IndexedDB after this dialog is already open. Keep the
  // initial value stable so a late prop update does not wipe in-progress strokes.
  const initialMaskRef = useRef(initialMaskDataUrl);
  const [status, setStatus] = useState<MaskStatus>("loading");
  const [docSize, setDocSize] = useState<Size | null>(null);
  const [targetDataUrl, setTargetDataUrl] = useState<string | null>(null);
  const [tool, setTool] = useState<MaskTool>("brush");
  const [brushSize, setBrushSize] = useState(BRUSH_DEFAULT_SIZE);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const [hoverPoint, setHoverPoint] = useState<Point | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [notice, setNotice] = useState<EditorNotice | null>(null);

  const isReady = status === "ready" && docSize !== null && targetDataUrl !== null;
  const isBusy = isSaving || isRemoving;
  const viewport = useEditorViewport({ frameRef, viewRef, active: isReady, panTool: tool === "hand" });

  function getMaskContext(): CanvasRenderingContext2D | null {
    return maskCanvas.getContext("2d", { willReadFrequently: true });
  }

  function applyOperation(operation: MaskOperation, size: Size): void {
    const ctx = getMaskContext();
    if (!ctx) {
      return;
    }
    if (operation.kind === "clear") {
      fillMaskKeepAll(ctx, size.width, size.height);
    } else {
      paintMaskStroke(ctx, operation);
    }
  }

  /** Rebuilds the mask from the saved mask plus every undo entry. */
  function rebuildMask(size: Size): void {
    const ctx = getMaskContext();
    if (!ctx) {
      return;
    }

    const baseMask = baseMaskRef.current;
    if (baseMask) {
      ctx.save();
      ctx.globalCompositeOperation = "source-over";
      ctx.clearRect(0, 0, size.width, size.height);
      ctx.drawImage(baseMask, 0, 0, size.width, size.height);
      ctx.restore();
    } else {
      fillMaskKeepAll(ctx, size.width, size.height);
    }

    for (const operation of undoStackRef.current) {
      applyOperation(operation, size);
    }
  }

  function renderOverlay(size: Size): void {
    const ctx = overlayCanvasRef.current?.getContext("2d");
    if (!ctx) {
      return;
    }
    renderMaskOverlay(ctx, maskCanvas, size.width, size.height);
  }

  // Strokes arrive faster than the screen refreshes, so the tint is redrawn once per frame.
  function scheduleOverlay(): void {
    if (overlayFrameRef.current !== null || !docSize) {
      return;
    }
    const size = docSize;
    overlayFrameRef.current = window.requestAnimationFrame(() => {
      overlayFrameRef.current = null;
      renderOverlay(size);
    });
  }

  function syncHistory(): void {
    setHistory({ undo: undoStackRef.current.length, redo: redoStackRef.current.length });
  }

  function cancelActiveStroke(): void {
    if (!activeStrokeRef.current || !docSize) {
      return;
    }
    activeStrokeRef.current = null;
    rebuildMask(docSize);
    scheduleOverlay();
  }

  function toDocumentPoint(event: { clientX: number; clientY: number }): Point | null {
    const paper = paperRef.current;
    const size = docSize;
    if (!paper || !size) {
      return null;
    }
    const rect = paper.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * size.width,
      y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * size.height
    };
  }

  function handleUndo(): void {
    if (!docSize || isBusy) {
      return;
    }
    const operation = undoStackRef.current.pop();
    if (!operation) {
      return;
    }
    rebuildMask(docSize);
    renderOverlay(docSize);
    redoStackRef.current.push(operation);
    syncHistory();
  }

  function handleRedo(): void {
    if (!docSize || isBusy) {
      return;
    }
    const operation = redoStackRef.current.pop();
    if (!operation) {
      return;
    }
    applyOperation(operation, docSize);
    renderOverlay(docSize);
    undoStackRef.current.push(operation);
    syncHistory();
  }

  function handleClear(): void {
    if (!docSize || isBusy) {
      return;
    }
    undoStackRef.current.push({ kind: "clear" });
    redoStackRef.current = [];
    applyOperation({ kind: "clear" }, docSize);
    renderOverlay(docSize);
    syncHistory();
  }

  function closeDialog(): void {
    if (!isBusy) {
      onClose();
    }
  }

  async function handleSave(): Promise<void> {
    const size = docSize;
    if (status !== "ready" || !size || !targetDataUrl || isBusy) {
      return;
    }
    setNotice(null);

    try {
      const ctx = getMaskContext();
      if (!ctx) {
        throw new Error("Canvas 2D is not available");
      }
      if (classifyMaskAlpha(ctx.getImageData(0, 0, size.width, size.height)) === "empty") {
        setNotice({ tone: "error", text: t("editMaskEmpty") });
        return;
      }

      setIsSaving(true);
      const result: MaskEditorSaveResult = {
        targetImageDataUrl: targetDataUrl,
        maskDataUrl: canvasToDataUrl(maskCanvas, "image/png"),
        width: size.width,
        height: size.height
      };
      await onSave(result);
      onClose();
    } catch (error) {
      setNotice({ tone: "error", text: t("editSaveFailed", { reason: describeError(error) }) });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleRemove(): Promise<void> {
    if (!onRemove || isBusy) {
      return;
    }
    setIsRemoving(true);
    setNotice(null);
    try {
      await onRemove();
      onClose();
    } catch (error) {
      setNotice({ tone: "error", text: t("editSaveFailed", { reason: describeError(error) }) });
    } finally {
      setIsRemoving(false);
    }
  }

  // Loads the working image and the saved mask. The cancellation flag keeps a stale load from
  // touching state after the dialog closes or the source changes.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const prepared = await prepareMaskTargetDataUrl(imageUrl);
        const [image, savedMask] = await Promise.all([
          loadImage(prepared.dataUrl),
          initialMaskRef.current ? loadImage(initialMaskRef.current).catch(() => null) : Promise.resolve(null)
        ]);
        if (cancelled) {
          return;
        }

        const size = { width: prepared.width, height: prepared.height };
        const imageCanvas = imageCanvasRef.current;
        const overlayCanvas = overlayCanvasRef.current;
        const imageCtx = imageCanvas?.getContext("2d");
        if (!imageCanvas || !overlayCanvas || !imageCtx || !getMaskContext()) {
          throw new Error("Canvas 2D is not available");
        }

        for (const canvas of [imageCanvas, overlayCanvas, maskCanvas]) {
          canvas.width = size.width;
          canvas.height = size.height;
        }
        imageCtx.drawImage(image, 0, 0);

        // A saved mask that does not match the working image size cannot be combined with it.
        baseMaskRef.current =
          savedMask && savedMask.naturalWidth === size.width && savedMask.naturalHeight === size.height ? savedMask : null;
        undoStackRef.current = [];
        redoStackRef.current = [];
        rebuildMask(size);
        renderOverlay(size);

        setDocSize(size);
        setTargetDataUrl(prepared.dataUrl);
        setStatus("ready");
        setHistory({ undo: 0, redo: 0 });
        if (prepared.wasResized) {
          setNotice({
            tone: "info",
            text: translateRef.current("editMaskResized", {
              from: `${prepared.originalWidth}×${prepared.originalHeight}`,
              to: `${prepared.width}×${prepared.height}`
            })
          });
        }
      } catch {
        if (!cancelled) {
          setStatus("error");
        }
      }
    })();

    return () => {
      cancelled = true;
      if (overlayFrameRef.current !== null) {
        window.cancelAnimationFrame(overlayFrameRef.current);
        overlayFrameRef.current = null;
      }
      activeStrokeRef.current = null;
    };
  }, [imageUrl, maskCanvas]);

  // Move focus into the dialog and give it back to the trigger when the dialog closes.
  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => {
      const previous = previousFocusRef.current;
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, []);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  // Keyboard commands read the latest handlers through a ref so the listener is registered once.
  const keyActionsRef = useRef({ undo: handleUndo, redo: handleRedo, close: closeDialog });
  keyActionsRef.current = { undo: handleUndo, redo: handleRedo, close: closeDialog };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        keyActionsRef.current.close();
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }

      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          keyActionsRef.current.redo();
        } else {
          keyActionsRef.current.undo();
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === "y") {
        event.preventDefault();
        keyActionsRef.current.redo();
        return;
      }
      if (event.key === "[" || event.key === "]") {
        event.preventDefault();
        const step = event.key === "]" ? BRUSH_KEYBOARD_STEP : -BRUSH_KEYBOARD_STEP;
        setBrushSize((current) => Math.min(BRUSH_MAX_SIZE, Math.max(BRUSH_MIN_SIZE, current + step)));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (status !== "ready" || !docSize || isBusy || (event.pointerType !== "touch" && event.button !== 0)) {
      return;
    }

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const gesture = viewport.pointerDown(event);
    if (gesture !== null) {
      setHoverPoint(null);
      // A second finger starts a pinch, so the stroke drawn so far is rolled back.
      if (gesture === "pinch") {
        cancelActiveStroke();
      }
      return;
    }
    if (viewport.isPinching() || activeStrokeRef.current) {
      return;
    }

    const point = toDocumentPoint(event);
    const ctx = getMaskContext();
    if (!point || !ctx) {
      return;
    }

    const stroke: ActiveMaskStroke = { pointerId: event.pointerId, tool: tool === "eraser" ? "eraser" : "brush", size: brushSize, points: [point] };
    activeStrokeRef.current = stroke;
    // A new stroke makes an earlier "nothing painted" message obsolete.
    setNotice(null);
    paintMaskStroke(ctx, stroke);
    scheduleOverlay();
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!docSize) {
      return;
    }
    if (viewport.pointerMove(event)) {
      event.preventDefault();
      return;
    }

    const point = toDocumentPoint(event);
    if (!point) {
      return;
    }
    if (event.pointerType !== "touch") {
      setHoverPoint(point);
    }

    const stroke = activeStrokeRef.current;
    if (!stroke || stroke.pointerId !== event.pointerId || isBusy) {
      return;
    }

    event.preventDefault();
    const ctx = getMaskContext();
    if (!ctx) {
      return;
    }
    paintMaskStroke(ctx, { tool: stroke.tool, size: stroke.size, points: [stroke.points[stroke.points.length - 1], point] });
    stroke.points.push(point);
    scheduleOverlay();
  }

  function handlePointerEnd(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    viewport.pointerUp(event);

    const stroke = activeStrokeRef.current;
    if (!stroke || stroke.pointerId !== event.pointerId) {
      return;
    }
    activeStrokeRef.current = null;
    undoStackRef.current.push({ kind: "stroke", tool: stroke.tool, size: stroke.size, points: stroke.points });
    redoStackRef.current = [];
    syncHistory();
  }

  const viewScale = docSize && viewport.frameWidth > 0 ? (viewport.frameWidth / docSize.width) * viewport.transform.scale : 0;
  const showsBrushCursor =
    (tool === "brush" || tool === "eraser") && !viewport.isPanReady && !viewport.isPanning && hoverPoint !== null && viewScale > 0;
  const brushCursorSize = Math.max(4, brushSize * viewScale);
  const viewCursor = viewport.isPanning ? "grabbing" : viewport.isPanReady ? "grab" : showsBrushCursor ? "none" : "crosshair";
  const zoomPercent = Math.round(viewport.transform.scale * 100);
  const canUndo = isReady && !isBusy && history.undo > 0;
  const canRedo = isReady && !isBusy && history.redo > 0;
  const aspectRatio = docSize ? docSize.width / docSize.height : 1;

  const dialog = (
    <div className="edit-dialog-backdrop app-modal-backdrop" data-testid="mask-editor-dialog" role="presentation">
      <div
        ref={dialogRef}
        aria-labelledby="mask-editor-title"
        aria-modal="true"
        className="edit-dialog app-modal-surface"
        role="dialog"
        tabIndex={-1}
      >
        <header className="edit-dialog__header">
          <div className="edit-dialog__title-group">
            <p>{t("editImageToolEyebrow")}</p>
            <h2 id="mask-editor-title">{t("editMaskEditorTitle")}</h2>
          </div>

          <div aria-label={t("editToolsLabel")} className="edit-dialog__tools" role="toolbar">
            <EditorToolButton
              active={tool === "brush"}
              disabled={!isReady || isBusy}
              label={t("editToolBrush")}
              onClick={() => setTool("brush")}
            >
              <Paintbrush className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton
              active={tool === "eraser"}
              disabled={!isReady || isBusy}
              label={t("editToolEraser")}
              onClick={() => setTool("eraser")}
            >
              <Eraser className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton
              active={tool === "hand"}
              disabled={!isReady || isBusy}
              label={t("editToolHand")}
              onClick={() => setTool("hand")}
            >
              <Hand className="size-4" aria-hidden="true" />
            </EditorToolButton>

            <span aria-hidden="true" className="edit-dialog__tool-divider" />

            <EditorToolButton disabled={!canUndo} label={t("editUndo")} onClick={handleUndo}>
              <Undo2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton disabled={!canRedo} label={t("editRedo")} onClick={handleRedo}>
              <Redo2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton
              disabled={!isReady || isBusy || (history.undo === 0 && !baseMaskRef.current)}
              label={t("editClearMask")}
              onClick={handleClear}
            >
              <Trash2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
          </div>

          <button
            aria-label={t("editClose")}
            className="edit-dialog__close"
            data-testid="mask-editor-close"
            disabled={isSaving}
            title={t("editClose")}
            type="button"
            onClick={closeDialog}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="edit-dialog__stage">
          <div
            ref={viewRef}
            className="edit-dialog__view"
            style={{ cursor: viewCursor }}
            onLostPointerCapture={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            onPointerDown={handlePointerDown}
            onPointerLeave={() => setHoverPoint(null)}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
          >
            <div
              ref={frameRef}
              className="edit-dialog__frame"
              style={{
                aspectRatio: docSize ? `${docSize.width} / ${docSize.height}` : "1 / 1",
                visibility: isReady ? "visible" : "hidden",
                width: `min(100%, calc(${aspectRatio.toFixed(5)} * 100cqh))`
              }}
            >
              <div
                ref={paperRef}
                className="edit-dialog__paper"
                style={{ transform: toCssTransform(viewport.transform), imageRendering: viewScale >= 3 ? "pixelated" : "auto" }}
              >
                <canvas className="edit-dialog__canvas" ref={imageCanvasRef} />
                <canvas className="edit-dialog__canvas" ref={overlayCanvasRef} />
              </div>
              {showsBrushCursor ? (
                <div
                  aria-hidden="true"
                  className="edit-dialog__brush-cursor"
                  style={{
                    left: (hoverPoint?.x ?? 0) * viewScale + viewport.transform.x,
                    top: (hoverPoint?.y ?? 0) * viewScale + viewport.transform.y,
                    width: brushCursorSize,
                    height: brushCursorSize
                  }}
                />
              ) : null}
            </div>
          </div>

          {status === "loading" ? (
            <div className="edit-dialog__status" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              <span>{t("editLoadingImage")}</span>
            </div>
          ) : null}
          {status === "error" ? (
            <div className="edit-dialog__status" role="alert">
              <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
              <span>{t("editImageLoadFailed")}</span>
            </div>
          ) : null}

          {isReady ? (
            <div className="edit-dialog__floating">
              <label className="edit-dialog__slider">
                <span>{t("editBrushSize")}</span>
                <input
                  aria-label={t("editBrushSize")}
                  className="edit-dialog__range"
                  disabled={isBusy}
                  max={BRUSH_MAX_SIZE}
                  min={BRUSH_MIN_SIZE}
                  type="range"
                  value={brushSize}
                  onChange={(event) => setBrushSize(Number(event.target.value))}
                />
                <span className="edit-dialog__slider-value">{brushSize}</span>
              </label>
            </div>
          ) : null}

          {isReady && viewport.isZoomed ? (
            <button
              aria-label={t("editResetView")}
              className="edit-dialog__reset-view"
              title={`${t("editResetView")} · ${zoomPercent}%`}
              type="button"
              onClick={viewport.reset}
            >
              <Maximize className="size-4" aria-hidden="true" />
              <span>{zoomPercent}%</span>
            </button>
          ) : null}
        </div>

        <footer className="edit-dialog__footer">
          {notice ? (
            <div className="edit-dialog__message" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
              {notice.tone === "error" ? (
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <Info className="size-4 shrink-0" aria-hidden="true" />
              )}
              <p>{notice.text}</p>
            </div>
          ) : null}

          {status === "error" ? (
            <div className="edit-dialog__footer-actions">
              <button className="secondary-action h-10" type="button" onClick={onClose}>
                {t("editClose")}
              </button>
            </div>
          ) : (
            <>
              <p className="edit-dialog__hint">{t("editMaskEditorHint")}</p>
              <div className="edit-dialog__footer-actions">
                {initialMaskDataUrl && onRemove ? (
                  <button
                    className="secondary-action h-10"
                    data-testid="mask-editor-remove"
                    disabled={isBusy}
                    type="button"
                    onClick={() => void handleRemove()}
                  >
                    {t("editMaskRemove")}
                  </button>
                ) : null}
                <button
                  className="primary-action h-10"
                  data-testid="mask-editor-save"
                  disabled={!isReady || isBusy}
                  type="button"
                  onClick={() => void handleSave()}
                >
                  {isSaving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                  {isSaving ? t("editSaving") : t("editSave")}
                </button>
              </div>
            </>
          )}
        </footer>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
}

function EditorToolButton({
  active,
  children,
  disabled,
  label,
  onClick
}: {
  active?: boolean;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      aria-label={label}
      aria-pressed={active}
      className="edit-tool-button"
      data-active={active === true}
      disabled={disabled}
      title={label}
      type="button"
      onClick={onClick}
    >
      {children}
    </button>
  );
}
