import { AlertTriangle, ArrowUpRight, Circle, Eraser, Hand, Loader2, Maximize, Minus, MousePointer2, Paintbrush, Redo2, Square, Trash2, Type, Undo2, X } from "lucide-react";
import { createPortal } from "react-dom";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from "react";
import { useI18n } from "../../shared/i18n";
import {
  canvasToDataUrl,
  calculateSketchDocumentSize,
  loadImage,
  toCssTransform,
  useEditorViewport,
  type Point,
  type Size
} from "./imageEditGeometry";
import {
  createSketchId,
  densifyPoints,
  drawSketchSelection,
  findTopElementAt,
  getSketchEraserWidth,
  getSketchFontSize,
  getHandlePoint,
  getSketchHandleAt,
  getSketchSelectionBox,
  getTransformBounds,
  hitTestElement,
  isLineShape,
  isSketchElementVisible,
  measureTextElement,
  moveElement,
  renderSketchInk,
  resizeBounds,
  snapToAngle,
  SKETCH_BASE_ELEMENT_ID,
  SKETCH_DEFAULT_STROKE,
  SKETCH_FONT_FAMILY,
  SKETCH_HANDLE_CURSORS,
  SKETCH_HIT_TOLERANCE_CSS_PX,
  SKETCH_LINE_HEIGHT,
  SKETCH_MAX_STROKE,
  SKETCH_MIN_SHAPE_CSS_PX,
  SKETCH_MIN_STROKE,
  transformElement,
  type SketchEditableElement,
  type SketchElement,
  type SketchBounds,
  type SketchEraseStroke,
  type SketchEndpoint,
  type SketchHandle,
  type SketchPathElement,
  type SketchShapeElement,
  type SketchShapeKind,
  type SketchTextElement,
  type SketchTool
} from "./sketch";

export interface SketchBoardSaveResult {
  /** Transparent PNG containing only the markup, in document pixels. */
  markupDataUrl: string;
  /** The source image with the markup drawn on top, same size as the markup. */
  composedImageDataUrl: string;
  width: number;
  height: number;
}

export interface SketchBoardDialogProps {
  open: boolean;
  /** Source image; a same-origin URL such as /api/assets/:id or a data URL. */
  imageUrl: string;
  /** Previously saved markup layer. It loads as a flat base layer that can be erased or cleared but not moved. */
  initialMarkupDataUrl?: string | null;
  onSave: (result: SketchBoardSaveResult) => Promise<void> | void;
  /** Shows the "remove markup" action when a saved markup layer is present. */
  onRemove?: () => void;
  onClose: () => void;
}

type SketchStatus = "loading" | "ready" | "error";

type SketchGesture =
  | { kind: "draw"; pointerId: number; element: SketchPathElement }
  | { kind: "shape"; pointerId: number; element: SketchShapeElement }
  | { kind: "erase"; pointerId: number; stroke: SketchEraseStroke }
  | { kind: "move"; pointerId: number; before: SketchElement[]; changed: boolean; start: Point; targetId: string }
  | { kind: "endpoint"; pointerId: number; before: SketchElement[]; changed: boolean; target: SketchShapeElement; handle: SketchEndpoint }
  | {
      kind: "resize";
      pointerId: number;
      before: SketchElement[];
      changed: boolean;
      target: SketchEditableElement;
      handle: SketchHandle;
      from: SketchBounds;
      offset: Point;
    };

interface EditingText {
  element: SketchTextElement;
  value: string;
}

interface EditorNotice {
  tone: "error" | "info";
  text: string;
}

interface SketchColor {
  value: string;
  labelKey:
    | "editColorRed"
    | "editColorOrange"
    | "editColorYellow"
    | "editColorGreen"
    | "editColorBlue"
    | "editColorPurple"
    | "editColorBlack"
    | "editColorWhite";
}

const SKETCH_COLORS: readonly SketchColor[] = [
  { value: "#dc2626", labelKey: "editColorRed" },
  { value: "#ea580c", labelKey: "editColorOrange" },
  { value: "#eab308", labelKey: "editColorYellow" },
  { value: "#16a34a", labelKey: "editColorGreen" },
  { value: "#2563eb", labelKey: "editColorBlue" },
  { value: "#7c3aed", labelKey: "editColorPurple" },
  { value: "#15110d", labelKey: "editColorBlack" },
  { value: "#fffdf8", labelKey: "editColorWhite" }
];

const MAX_HISTORY = 40;

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("input, textarea, select, button, a[href], [role='menuitem'], [contenteditable='true']") !== null
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toEditableElement(element: SketchElement | undefined): SketchEditableElement | null {
  return element && element.type !== "base" ? element : null;
}

export function SketchBoardDialog(props: SketchBoardDialogProps) {
  if (!props.open) {
    return null;
  }

  return <SketchBoardEditor {...props} />;
}

function SketchBoardEditor({ imageUrl, initialMarkupDataUrl, onSave, onRemove, onClose }: SketchBoardDialogProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const sceneCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const gestureRef = useRef<SketchGesture | null>(null);
  const undoStackRef = useRef<SketchElement[][]>([]);
  const redoStackRef = useRef<SketchElement[][]>([]);
  const editingRef = useRef<EditingText | null>(null);
  const composingRef = useRef(false);
  const translateRef = useRef(t);
  translateRef.current = t;
  // Offscreen layers: the transparent markup, a scratch layer for single-element erasing, and a text measuring context.
  const [inkCanvas] = useState(() => document.createElement("canvas"));
  const [scratchCanvas] = useState(() => document.createElement("canvas"));
  const [measureCanvas] = useState(() => document.createElement("canvas"));
  const measureCtx = measureCanvas.getContext("2d");

  // Stale async draft loads must not rebuild an editor the user already started.
  const initialMarkupRef = useRef(initialMarkupDataUrl);
  const [status, setStatus] = useState<SketchStatus>("loading");
  const [docSize, setDocSize] = useState<Size | null>(null);
  const [baseImage, setBaseImage] = useState<HTMLImageElement | null>(null);
  const [markupBase, setMarkupBase] = useState<HTMLImageElement | null>(null);
  const [elements, setElements] = useState<SketchElement[]>([]);
  const [draft, setDraft] = useState<SketchEditableElement | null>(null);
  const [liveErase, setLiveErase] = useState<SketchEraseStroke | null>(null);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const [tool, setTool] = useState<SketchTool>("pen");
  const [color, setColor] = useState<string>(SKETCH_COLORS[0].value);
  const [strokeWidth, setStrokeWidth] = useState(SKETCH_DEFAULT_STROKE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<EditingText | null>(null);
  const [hoverPoint, setHoverPoint] = useState<Point | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [notice, setNotice] = useState<EditorNotice | null>(null);

  // Elements are read by gesture handlers between renders, so the ref mirrors the latest state.
  const elementsRef = useRef<SketchElement[]>(elements);
  elementsRef.current = elements;
  editingRef.current = editingText;

  const isReady = status === "ready" && docSize !== null && measureCtx !== null;
  const isBusy = isSaving || isRemoving;
  const viewport = useEditorViewport({ frameRef, viewRef, active: isReady, panTool: tool === "hand" });
  const viewScale = docSize && viewport.frameWidth > 0 ? (viewport.frameWidth / docSize.width) * viewport.transform.scale : 0;
  // The text box lives inside the paper, whose CSS width is the frame width while the canvas
  // document is `docSize` pixels. Positions and font sizes must use this ratio, not raw document
  // pixels, or the editor shows up in the wrong place at the wrong size.
  const docToCss = docSize && viewport.frameWidth > 0 ? viewport.frameWidth / docSize.width : 1;
  const selectedElement = toEditableElement(elements.find((element) => element.id === selectedId));

  function applyElements(next: SketchElement[]): void {
    elementsRef.current = next;
    setElements(next);
  }

  function syncHistory(): void {
    setHistory({ undo: undoStackRef.current.length, redo: redoStackRef.current.length });
  }

  /** Records the state before a change; call right before the elements change. */
  function pushHistory(before: SketchElement[]): void {
    undoStackRef.current.push(before);
    if (undoStackRef.current.length > MAX_HISTORY) {
      undoStackRef.current.shift();
    }
    redoStackRef.current = [];
    syncHistory();
  }

  function commit(next: SketchElement[]): void {
    // Any new markup makes an earlier "nothing to save" message obsolete.
    setNotice(null);
    pushHistory(elementsRef.current);
    applyElements(next);
  }

  function handleUndo(): void {
    if (!isReady || isBusy || editingRef.current) {
      return;
    }
    const previous = undoStackRef.current.pop();
    if (!previous) {
      return;
    }
    redoStackRef.current.push(elementsRef.current);
    applyElements(previous);
    setSelectedId(null);
    syncHistory();
  }

  function handleRedo(): void {
    if (!isReady || isBusy || editingRef.current) {
      return;
    }
    const next = redoStackRef.current.pop();
    if (!next) {
      return;
    }
    undoStackRef.current.push(elementsRef.current);
    applyElements(next);
    setSelectedId(null);
    syncHistory();
  }

  function handleClear(): void {
    if (!isReady || isBusy || elementsRef.current.length === 0) {
      return;
    }
    commit([]);
    setSelectedId(null);
  }

  function handleDeleteSelected(): boolean {
    const target = selectedElement;
    if (!target || isBusy || editingRef.current) {
      return false;
    }
    commit(elementsRef.current.filter((element) => element.id !== target.id));
    setSelectedId(null);
    return true;
  }

  function closeDialog(): void {
    if (!isBusy) {
      onClose();
    }
  }

  function selectTool(next: SketchTool): void {
    commitText();
    setTool(next);
    if (next !== "select") {
      setSelectedId(null);
    }
  }

  function updateEditing(updater: (editing: EditingText) => EditingText): void {
    const editing = editingRef.current;
    if (!editing) {
      return;
    }
    const next = updater(editing);
    editingRef.current = next;
    setEditingText(next);
  }

  function startEditing(element: SketchTextElement, value: string): void {
    const editing: EditingText = { element, value };
    editingRef.current = editing;
    setSelectedId(element.id);
    setEditingText(editing);
  }

  /** Stores the text being edited as a regular element; empty text removes the element. */
  function commitText(): boolean {
    const editing = editingRef.current;
    if (!editing) {
      return false;
    }
    editingRef.current = null;
    setEditingText(null);

    const text = editing.value.replace(/\s+$/, "");
    const existing = elementsRef.current.find((element) => element.id === editing.element.id);
    if (!text.trim()) {
      if (existing) {
        commit(elementsRef.current.filter((element) => element.id !== editing.element.id));
      }
      return true;
    }

    const next: SketchTextElement = { ...editing.element, text };
    if (!existing) {
      commit([...elementsRef.current, next]);
      return true;
    }
    const isUnchanged =
      existing.type === "text" &&
      existing.text === text &&
      existing.color === next.color &&
      existing.fontSize === next.fontSize &&
      existing.width === next.width;
    if (!isUnchanged) {
      commit(elementsRef.current.map((element) => (element.id === next.id ? next : element)));
    }
    return true;
  }

  function applyColor(next: string): void {
    setColor(next);
    const editing = editingRef.current;
    if (editing) {
      updateEditing((current) => ({ element: { ...current.element, color: next }, value: current.value }));
      return;
    }
    const target = selectedElement;
    if (target && target.color !== next) {
      commit(elementsRef.current.map((element) => (element.id === target.id ? { ...element, color: next } : element)));
    }
  }

  function applyStrokeWidth(next: number): void {
    setStrokeWidth(next);
    const editing = editingRef.current;
    if (editing) {
      updateEditing((current) => ({ element: { ...current.element, width: next, fontSize: getSketchFontSize(next) }, value: current.value }));
      return;
    }
    const target = selectedElement;
    if (target && target.width !== next) {
      commit(
        elementsRef.current.map((element) =>
          element.id === target.id
            ? element.type === "text"
              ? { ...element, width: next, fontSize: getSketchFontSize(next) }
              : { ...element, width: next }
            : element
        )
      );
    }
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

  /** Rolls back an unfinished gesture, for example when a second finger starts a pinch. */
  function cancelGesture(): void {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    setDraft(null);
    setLiveErase(null);
    if (gesture && "before" in gesture) {
      applyElements(gesture.before);
    }
  }

  /** Attaches an eraser pass to every element it touched; fully erased elements are dropped. */
  function applyErase(stroke: SketchEraseStroke): void {
    if (!docSize || !measureCtx) {
      return;
    }
    const hitOptions = { tolerance: stroke.width / 2, mode: "erase" as const, ctx: measureCtx };
    const renderOptions = { baseSource: markupBase, docSize, scratch: scratchCanvas };
    let changed = false;
    const next: SketchElement[] = [];

    for (const element of elementsRef.current) {
      const touched = stroke.points.some((point) => hitTestElement(element, point, hitOptions));
      if (!touched) {
        next.push(element);
        continue;
      }
      changed = true;
      const erased: SketchElement = { ...element, erase: [...(element.erase ?? []), stroke] };
      if (isSketchElementVisible(erased, renderOptions)) {
        next.push(erased);
      }
    }

    if (changed) {
      commit(next);
    }
  }

  // Loads the source image and the saved markup layer in parallel.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const [image, savedMarkup] = await Promise.all([
          loadImage(imageUrl),
          initialMarkupRef.current ? loadImage(initialMarkupRef.current).catch(() => null) : Promise.resolve(null)
        ]);
        if (cancelled) {
          return;
        }
        if (!measureCtx) {
          throw new Error("Canvas 2D is not available");
        }

        const initialElements: SketchElement[] = savedMarkup ? [{ id: SKETCH_BASE_ELEMENT_ID, type: "base" }] : [];
        applyElements(initialElements);
        undoStackRef.current = [];
        redoStackRef.current = [];
        setBaseImage(image);
        setMarkupBase(savedMarkup);
        setDocSize(calculateSketchDocumentSize(image.naturalWidth, image.naturalHeight));
        setStatus("ready");
        setHistory({ undo: 0, redo: 0 });
      } catch {
        if (!cancelled) {
          setStatus("error");
        }
      }
    })();

    return () => {
      cancelled = true;
      gestureRef.current = null;
    };
  }, [imageUrl]);

  // The visible scene: source image, saved markup layer and every element.
  useEffect(() => {
    const canvas = sceneCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!docSize || !canvas || !ctx) {
      return;
    }
    if (canvas.width !== docSize.width || canvas.height !== docSize.height) {
      canvas.width = docSize.width;
      canvas.height = docSize.height;
    }

    // The text being edited is shown by the textarea instead of the canvas.
    const visible = elements.filter((element) => element.id !== editingText?.element.id);
    renderSketchInk(inkCanvas, draft ? [...visible, draft] : visible, docSize, {
      baseSource: markupBase,
      docSize,
      scratch: scratchCanvas,
      liveErase
    });
    ctx.clearRect(0, 0, docSize.width, docSize.height);
    if (baseImage) {
      ctx.drawImage(baseImage, 0, 0, docSize.width, docSize.height);
    }
    ctx.drawImage(inkCanvas, 0, 0);
  }, [baseImage, docSize, draft, editingText, elements, inkCanvas, liveErase, markupBase, scratchCanvas]);

  // The selection outline lives on its own layer so panning and zooming do not redraw the markup.
  useEffect(() => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!docSize || !canvas || !ctx || !measureCtx) {
      return;
    }
    if (canvas.width !== docSize.width || canvas.height !== docSize.height) {
      canvas.width = docSize.width;
      canvas.height = docSize.height;
    } else {
      ctx.clearRect(0, 0, docSize.width, docSize.height);
    }
    if (selectedElement && !editingText) {
      drawSketchSelection(ctx, selectedElement, viewScale, measureCtx);
    }
  }, [docSize, editingText, measureCtx, selectedElement, viewScale]);

  // The textarea is rendered on demand, so it has to be focused after it mounts.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!editingText || !textarea) {
      return;
    }
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [editingText?.element.id]);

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
  const keyActionsRef = useRef({ undo: handleUndo, redo: handleRedo, close: closeDialog, commitText, deleteSelected: handleDeleteSelected });
  keyActionsRef.current = { undo: handleUndo, redo: handleRedo, close: closeDialog, commitText, deleteSelected: handleDeleteSelected };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const actions = keyActionsRef.current;
      if (event.key === "Escape") {
        event.preventDefault();
        // Escape finishes the text being typed first; a second press closes the dialog.
        if (actions.commitText()) {
          return;
        }
        actions.close();
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }

      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          actions.redo();
        } else {
          actions.undo();
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === "y") {
        event.preventDefault();
        actions.redo();
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && actions.deleteSelected()) {
        event.preventDefault();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (status !== "ready" || !docSize || !measureCtx || isBusy || (event.pointerType !== "touch" && event.button !== 0)) {
      return;
    }
    if (editingRef.current) {
      // The first click outside the text box only commits it.
      commitText();
      return;
    }

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const gesture = viewport.pointerDown(event);
    if (gesture !== null) {
      if (gesture === "pinch") {
        cancelGesture();
      }
      return;
    }
    if (viewport.isPinching() || gestureRef.current || tool === "hand") {
      return;
    }

    const point = toDocumentPoint(event);
    if (!point) {
      return;
    }
    const pointerId = event.pointerId;
    const hitOptions = { tolerance: SKETCH_HIT_TOLERANCE_CSS_PX / Math.max(viewScale, 0.0001), mode: "select" as const, ctx: measureCtx };
    const current = elementsRef.current;

    if (tool === "text") {
      if (point.x < 0 || point.y < 0 || point.x > docSize.width || point.y > docSize.height) {
        return;
      }
      const hit = findTopElementAt(
        current.filter((element) => element.type === "text"),
        point,
        hitOptions
      );
      if (hit?.type === "text") {
        startEditing(hit, hit.text);
        return;
      }
      const fontSize = getSketchFontSize(strokeWidth);
      startEditing(
        {
          id: createSketchId(),
          type: "text",
          color,
          width: strokeWidth,
          x: point.x,
          // Center the first line on the click instead of hanging below it.
          y: point.y - (fontSize * SKETCH_LINE_HEIGHT) / 2,
          text: "",
          fontSize
        },
        ""
      );
      return;
    }

    if (tool === "pen") {
      const element: SketchPathElement = { id: createSketchId(), type: "path", color, width: strokeWidth, points: [point] };
      gestureRef.current = { kind: "draw", pointerId, element };
      setDraft(element);
      return;
    }

    if (tool === "line" || tool === "arrow" || tool === "rect" || tool === "ellipse") {
      const element: SketchShapeElement = { id: createSketchId(), type: "shape", shape: tool as SketchShapeKind, color, width: strokeWidth, start: point, end: point };
      gestureRef.current = { kind: "shape", pointerId, element };
      setDraft(element);
      return;
    }

    if (tool === "eraser") {
      const stroke: SketchEraseStroke = { width: getSketchEraserWidth(strokeWidth), points: [point] };
      gestureRef.current = { kind: "erase", pointerId, stroke };
      setLiveErase(stroke);
      return;
    }

    // Select tool: resize handle, then element under the pointer.
    if (selectedElement) {
      const handle = getSketchHandleAt(selectedElement, point, measureCtx, Math.max(viewScale, 0.0001));
      if (handle === "start" || handle === "end") {
        if (isLineShape(selectedElement)) {
          gestureRef.current = { kind: "endpoint", pointerId, before: current, changed: false, target: selectedElement, handle };
        }
        return;
      }
      if (handle) {
        const from = getTransformBounds(selectedElement, measureCtx);
        const box = getSketchSelectionBox(selectedElement, measureCtx, Math.max(viewScale, 0.0001));
        // Handles sit on the padded selection box; keep that padding while dragging.
        const boxPoint = getHandlePoint(box, handle);
        const fromPoint = getHandlePoint(from, handle);
        const offset = { x: boxPoint.x - fromPoint.x, y: boxPoint.y - fromPoint.y };
        gestureRef.current = { kind: "resize", pointerId, before: current, changed: false, target: selectedElement, handle, from, offset };
        return;
      }
    }

    const hit = findTopElementAt(current, point, hitOptions);
    setSelectedId(hit?.id ?? null);
    if (hit) {
      setColor(hit.color);
      setStrokeWidth(hit.width);
      gestureRef.current = { kind: "move", pointerId, before: current, changed: false, start: point, targetId: hit.id };
    }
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

    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      return;
    }

    if (gesture.kind === "draw") {
      const points = gesture.element.points;
      const last = points[points.length - 1];
      if (Math.hypot(point.x - last.x, point.y - last.y) < 1) {
        return;
      }
      gesture.element = { ...gesture.element, points: [...points, point] };
      setDraft(gesture.element);
      return;
    }

    if (gesture.kind === "erase") {
      // Sample the swipe densely so a fast movement still erases what it passed over.
      gesture.stroke = {
        ...gesture.stroke,
        points: densifyPoints([...gesture.stroke.points, point], gesture.stroke.width / 3)
      };
      setLiveErase(gesture.stroke);
      return;
    }

    if (gesture.kind === "shape") {
      const { start, shape } = gesture.element;
      const dx = point.x - start.x;
      const dy = point.y - start.y;
      let end: Point = point;
      if (event.shiftKey) {
        if (shape === "line" || shape === "arrow") {
          end = snapToAngle(start, point);
        } else {
          const side = Math.max(Math.abs(dx), Math.abs(dy));
          end = { x: start.x + Math.sign(dx || 1) * side, y: start.y + Math.sign(dy || 1) * side };
        }
      }
      gesture.element = { ...gesture.element, end };
      setDraft(gesture.element);
      return;
    }

    gesture.changed = true;
    if (gesture.kind === "move") {
      const dx = point.x - gesture.start.x;
      const dy = point.y - gesture.start.y;
      applyElements(gesture.before.map((element) => (element.id === gesture.targetId && element.type !== "base" ? moveElement(element, dx, dy) : element)));
      return;
    }

    if (gesture.kind === "endpoint") {
      const anchor = gesture.handle === "start" ? gesture.target.end : gesture.target.start;
      const next = event.shiftKey ? snapToAngle(anchor, point) : point;
      const updated = gesture.handle === "start" ? { ...gesture.target, start: next } : { ...gesture.target, end: next };
      applyElements(gesture.before.map((element) => (element.id === gesture.target.id ? updated : element)));
      return;
    }

    // Shift keeps the aspect ratio: closed shapes become square, freehand paths keep their own ratio.
    const target = gesture.target;
    const aspect = !event.shiftKey || target.type === "text" ? undefined : target.type === "shape" ? 1 : gesture.from.width / gesture.from.height;
    const to = resizeBounds(
      gesture.from,
      gesture.handle,
      { x: point.x - gesture.offset.x, y: point.y - gesture.offset.y },
      Math.max(8, SKETCH_MIN_SHAPE_CSS_PX / Math.max(viewScale, 0.0001)),
      aspect
    );
    applyElements(gesture.before.map((element) => (element.id === target.id ? transformElement(target, gesture.from, to, gesture.handle) : element)));
  }

  function handlePointerEnd(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    viewport.pointerUp(event);

    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      return;
    }
    gestureRef.current = null;

    if (gesture.kind === "draw") {
      setDraft(null);
      commit([...elementsRef.current, gesture.element]);
      return;
    }
    if (gesture.kind === "shape") {
      setDraft(null);
      const { start, end } = gesture.element;
      // Shapes smaller than a few screen pixels are treated as accidental clicks.
      if (Math.hypot(end.x - start.x, end.y - start.y) < SKETCH_MIN_SHAPE_CSS_PX / Math.max(viewScale, 0.0001)) {
        return;
      }
      commit([...elementsRef.current, gesture.element]);
      setTool("select");
      setSelectedId(gesture.element.id);
      return;
    }
    if (gesture.kind === "erase") {
      setLiveErase(null);
      applyErase(gesture.stroke);
      return;
    }
    if (gesture.changed) {
      pushHistory(gesture.before);
    }
  }

  function handleDoubleClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (!docSize || !measureCtx || tool !== "select" || isBusy || editingRef.current) {
      return;
    }
    const point = toDocumentPoint(event);
    if (!point) {
      return;
    }
    const hit = findTopElementAt(elementsRef.current, point, {
      tolerance: SKETCH_HIT_TOLERANCE_CSS_PX / Math.max(viewScale, 0.0001),
      mode: "select",
      ctx: measureCtx
    });
    if (hit?.type === "text") {
      startEditing(hit, hit.text);
    }
  }

  async function handleConfirm(): Promise<void> {
    const size = docSize;
    if (status !== "ready" || !size || isBusy) {
      return;
    }
    if (
      !elementsRef.current.some(
        (element) => element.type !== "base" || (element.erase?.length ?? 0) > 0
      )
    ) {
      setNotice({ tone: "error", text: t("editSketchEmpty") });
      return;
    }

    setNotice(null);
    setIsSaving(true);
    try {
      renderSketchInk(inkCanvas, elementsRef.current, size, { baseSource: markupBase, docSize: size, scratch: scratchCanvas });
      const markupDataUrl = canvasToDataUrl(inkCanvas, "image/png");

      const composed = document.createElement("canvas");
      composed.width = size.width;
      composed.height = size.height;
      const composedCtx = composed.getContext("2d");
      if (!composedCtx) {
        throw new Error("Canvas 2D is not available");
      }
      if (baseImage) {
        composedCtx.drawImage(baseImage, 0, 0, size.width, size.height);
      }
      composedCtx.drawImage(inkCanvas, 0, 0);

      await onSave({ markupDataUrl, composedImageDataUrl: canvasToDataUrl(composed, "image/png"), width: size.width, height: size.height });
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

  const aspectRatio = docSize ? docSize.width / docSize.height : 1;
  const eraserWidth = getSketchEraserWidth(strokeWidth);
  const ringWidth = tool === "eraser" ? eraserWidth : strokeWidth;
  const showsBrushCursor =
    (tool === "pen" || tool === "eraser") && !viewport.isPanReady && !viewport.isPanning && hoverPoint !== null && viewScale > 0;

  let viewCursor = "crosshair";
  if (viewport.isPanning) {
    viewCursor = "grabbing";
  } else if (viewport.isPanReady) {
    viewCursor = "grab";
  } else if (tool === "select" || tool === "text") {
    viewCursor = tool === "text" ? "text" : "default";
    if (tool === "select" && hoverPoint && measureCtx && viewScale > 0) {
      const handle = selectedElement ? getSketchHandleAt(selectedElement, hoverPoint, measureCtx, viewScale) : null;
      if (handle === "start" || handle === "end") {
        viewCursor = "crosshair";
      } else if (handle) {
        viewCursor = SKETCH_HANDLE_CURSORS[handle];
      } else if (findTopElementAt(elements, hoverPoint, { tolerance: SKETCH_HIT_TOLERANCE_CSS_PX / viewScale, mode: "select", ctx: measureCtx })) {
        viewCursor = "move";
      }
    }
  } else if (showsBrushCursor) {
    viewCursor = "none";
  }

  const zoomPercent = Math.round(viewport.transform.scale * 100);
  const canUndo = isReady && !isBusy && history.undo > 0;
  const canRedo = isReady && !isBusy && history.redo > 0;
  const editingLines = editingText ? editingText.value.split("\n").length : 1;
  const textEditorWidth = editingText && measureCtx ? Math.max(240, measureTextElement(measureCtx, editingText.element).width + 32) : 240;

  const dialog = (
    <div className="edit-dialog-backdrop app-modal-backdrop" data-testid="sketch-board-dialog" role="presentation">
      <div
        ref={dialogRef}
        aria-labelledby="sketch-board-title"
        aria-modal="true"
        className="edit-dialog app-modal-surface"
        role="dialog"
        tabIndex={-1}
      >
        <header className="edit-dialog__header">
          <div className="edit-dialog__title-group">
            <p>{t("editImageToolEyebrow")}</p>
            <h2 id="sketch-board-title">{t("editSketchTitle")}</h2>
          </div>

          <div aria-label={t("editToolsLabel")} className="edit-dialog__tools" role="toolbar">
            <EditorToolButton active={tool === "select"} disabled={!isReady || isBusy} label={t("editToolSelect")} onClick={() => selectTool("select")}>
              <MousePointer2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "hand"} disabled={!isReady || isBusy} label={t("editToolHand")} onClick={() => selectTool("hand")}>
              <Hand className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "pen"} disabled={!isReady || isBusy} label={t("editToolBrush")} onClick={() => selectTool("pen")}>
              <Paintbrush className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "line"} disabled={!isReady || isBusy} label={t("editToolLine")} onClick={() => selectTool("line")}>
              <Minus className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "arrow"} disabled={!isReady || isBusy} label={t("editToolArrow")} onClick={() => selectTool("arrow")}>
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "rect"} disabled={!isReady || isBusy} label={t("editToolRect")} onClick={() => selectTool("rect")}>
              <Square className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "ellipse"} disabled={!isReady || isBusy} label={t("editToolEllipse")} onClick={() => selectTool("ellipse")}>
              <Circle className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "text"} disabled={!isReady || isBusy} label={t("editToolText")} onClick={() => selectTool("text")}>
              <Type className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton active={tool === "eraser"} disabled={!isReady || isBusy} label={t("editToolEraser")} onClick={() => selectTool("eraser")}>
              <Eraser className="size-4" aria-hidden="true" />
            </EditorToolButton>

            <span aria-hidden="true" className="edit-dialog__tool-divider" />

            <EditorToolButton disabled={!canUndo} label={t("editUndo")} onClick={handleUndo}>
              <Undo2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton disabled={!canRedo} label={t("editRedo")} onClick={handleRedo}>
              <Redo2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton disabled={!isReady || isBusy || !selectedElement} label={t("editDeleteSelected")} onClick={handleDeleteSelected}>
              <X className="size-4" aria-hidden="true" />
            </EditorToolButton>
            <EditorToolButton
              disabled={!isReady || isBusy || elements.length === 0}
              label={t("editClearMarkup")}
              onClick={handleClear}
            >
              <Trash2 className="size-4" aria-hidden="true" />
            </EditorToolButton>
          </div>

          <button
            aria-label={t("editClose")}
            className="edit-dialog__close"
            data-testid="sketch-board-close"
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
            onDoubleClick={handleDoubleClick}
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
                <canvas className="edit-dialog__canvas" ref={sceneCanvasRef} />
                <canvas className="edit-dialog__canvas edit-dialog__canvas--overlay" ref={overlayCanvasRef} />
                {editingText ? (
                  <textarea
                    ref={textareaRef}
                    aria-label={t("editToolText")}
                    className="edit-dialog__text-input"
                    data-testid="sketch-text-input"
                    placeholder={t("editTextPlaceholder")}
                    rows={editingLines + (editingText.value.endsWith("\n") ? 1 : 0)}
                    spellCheck={false}
                    style={
                      {
                        left: editingText.element.x * docToCss,
                        top: editingText.element.y * docToCss,
                        width: textEditorWidth * docToCss,
                        color: editingText.element.color,
                        fontSize: editingText.element.fontSize * docToCss,
                        lineHeight: SKETCH_LINE_HEIGHT,
                        fontFamily: SKETCH_FONT_FAMILY
                      } as CSSProperties
                    }
                    value={editingText.value}
                    onBlur={commitText}
                    onChange={(event) => updateEditing((current) => ({ ...current, value: event.target.value }))}
                    onCompositionStart={() => { composingRef.current = true; }}
                    onCompositionEnd={() => { composingRef.current = false; }}
                    onWheel={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      // An Enter that confirms an IME candidate must never commit the text. Safari reports
                      // it with keyCode 229 while `isComposing` is already false, so both are checked.
                      if (event.nativeEvent.isComposing || composingRef.current || event.nativeEvent.keyCode === 229) {
                        return;
                      }
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        commitText();
                      } else if (event.key === "Escape") {
                        // Commit here and stop the event so the window-level Escape handler does not also close the dialog.
                        event.preventDefault();
                        event.stopPropagation();
                        commitText();
                      }
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  />
                ) : null}
              </div>
              {showsBrushCursor ? (
                <div
                  aria-hidden="true"
                  className="edit-dialog__brush-cursor"
                  style={{
                    left: (hoverPoint?.x ?? 0) * viewScale + viewport.transform.x,
                    top: (hoverPoint?.y ?? 0) * viewScale + viewport.transform.y,
                    width: Math.max(4, ringWidth * viewScale),
                    height: Math.max(4, ringWidth * viewScale)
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
              <div aria-label={t("editColorLabel")} className="edit-dialog__swatches" role="radiogroup">
                {SKETCH_COLORS.map((swatch) => (
                  <button
                    aria-checked={color === swatch.value}
                    aria-label={t(swatch.labelKey)}
                    className="edit-dialog__swatch"
                    data-active={color === swatch.value}
                    disabled={isBusy}
                    key={swatch.value}
                    role="radio"
                    style={{ "--swatch-color": swatch.value } as CSSProperties}
                    title={t(swatch.labelKey)}
                    type="button"
                    onClick={() => applyColor(swatch.value)}
                  />
                ))}
              </div>

              <label className="edit-dialog__slider">
                <span>{t("editLineWidth")}</span>
                <input
                  aria-label={t("editLineWidth")}
                  className="edit-dialog__range"
                  disabled={isBusy}
                  max={SKETCH_MAX_STROKE}
                  min={SKETCH_MIN_STROKE}
                  type="range"
                  value={strokeWidth}
                  onChange={(event) => applyStrokeWidth(Number(event.target.value))}
                />
                <span className="edit-dialog__slider-value">{strokeWidth}</span>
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
              <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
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
              <p className="edit-dialog__hint">{t("editSketchHint")}</p>
              <div className="edit-dialog__footer-actions">
                {initialMarkupDataUrl && onRemove ? (
                  <button
                    className="secondary-action h-10"
                    data-testid="sketch-board-remove"
                    disabled={isBusy}
                    type="button"
                    onClick={() => void handleRemove()}
                  >
                    {t("editMarkupRemove")}
                  </button>
                ) : null}
                <button
                  className="primary-action h-10"
                  data-testid="sketch-board-confirm"
                  disabled={!isReady || isBusy}
                  type="button"
                  onClick={() => void handleConfirm()}
                >
                  {isSaving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                  {isSaving ? t("editSaving") : t("editConfirm")}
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
