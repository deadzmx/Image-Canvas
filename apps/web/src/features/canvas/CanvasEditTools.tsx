import { Paintbrush, PenLine, X } from "lucide-react";
import { useI18n } from "../../shared/i18n";

export type ImageEditorKind = "mask" | "markup";

export type CanvasEditSource = "dialog" | "canvas" | null;

interface CanvasEditToolsProps {
  /** Canvas strokes cannot be aligned with a rotated image, so only the dialogs remain available. */
  isRotated: boolean;
  /** Dialog editors need the stored file of the image. */
  hasLocalAsset: boolean;
  maskSource: CanvasEditSource;
  markupSource: CanvasEditSource;
  canvasMaskStrokeCount: number;
  canvasMarkupShapeCount: number;
  isMaskIgnored: boolean;
  isMarkupIgnored: boolean;
  isCanvasMaskPainting: boolean;
  isCanvasMarkupAnnotating: boolean;
  onToggleCanvasMask: () => void;
  onToggleCanvasMarkup: () => void;
  onOpenEditor: (kind: ImageEditorKind) => void;
  /** Deletes the draft saved from a dialog editor. */
  onRemoveDraft: (kind: "mask" | "markup") => void;
  /** Deletes the strokes or marks on the canvas. */
  onRemoveCanvasShapes: (kind: "mask" | "markup") => void;
  onIgnoreMask: (ignored: boolean) => void;
  onIgnoreMarkup: (ignored: boolean) => void;
}

/** Mask and markup controls for a single selected reference image. */
export function CanvasEditTools({
  isRotated,
  hasLocalAsset,
  maskSource,
  markupSource,
  canvasMaskStrokeCount,
  canvasMarkupShapeCount,
  isMaskIgnored,
  isMarkupIgnored,
  isCanvasMaskPainting,
  isCanvasMarkupAnnotating,
  onToggleCanvasMask,
  onToggleCanvasMarkup,
  onOpenEditor,
  onRemoveDraft,
  onRemoveCanvasShapes,
  onIgnoreMask,
  onIgnoreMarkup
}: CanvasEditToolsProps) {
  const { t } = useI18n();
  const dialogButtonTitle = hasLocalAsset ? undefined : t("canvasEditDialogUnavailable");

  return (
    <div className="canvas-edit-tools" data-testid="canvas-edit-tools">
      <p className="canvas-edit-tools__title">{t("canvasEditToolsTitle")}</p>
      {isRotated ? (
        <p className="canvas-edit-tools__note" data-testid="canvas-edit-rotated-hint">
          {t("canvasEditRotatedHint")}
        </p>
      ) : null}
      {!hasLocalAsset ? <p className="canvas-edit-tools__note">{t("canvasEditDialogUnavailable")}</p> : null}

      <div className="canvas-edit-tools__buttons">
        <button
          className="secondary-action h-9 px-2 text-xs"
          data-testid="canvas-edit-open-mask"
          disabled={!hasLocalAsset}
          title={dialogButtonTitle}
          type="button"
          onClick={() => onOpenEditor("mask")}
        >
          <Paintbrush className="size-3.5" aria-hidden="true" />
          {t("canvasEditOpenMaskDialog")}
        </button>
        <button
          className="secondary-action h-9 px-2 text-xs"
          data-testid="canvas-edit-open-markup"
          disabled={!hasLocalAsset}
          title={dialogButtonTitle}
          type="button"
          onClick={() => onOpenEditor("markup")}
        >
          <PenLine className="size-3.5" aria-hidden="true" />
          {t("canvasEditOpenMarkupDialog")}
        </button>
        <button
          aria-pressed={isCanvasMaskPainting}
          className={isCanvasMaskPainting ? "segmented-control h-9 text-xs is-active" : "segmented-control h-9 text-xs"}
          data-testid="canvas-edit-toggle-mask"
          disabled={isRotated || isCanvasMarkupAnnotating || maskSource === "dialog"}
          title={
            isRotated
              ? t("canvasEditRotatedHint")
              : maskSource === "dialog"
                ? t("canvasEditDialogDraftActive")
                : t("canvasEditCanvasMaskHint")
          }
          type="button"
          onClick={onToggleCanvasMask}
        >
          {t("canvasEditCanvasMaskToggle")}
        </button>
        <button
          aria-pressed={isCanvasMarkupAnnotating}
          className={isCanvasMarkupAnnotating ? "segmented-control h-9 text-xs is-active" : "segmented-control h-9 text-xs"}
          data-testid="canvas-edit-toggle-markup"
          disabled={isRotated || isCanvasMaskPainting || markupSource === "dialog"}
          title={
            isRotated
              ? t("canvasEditRotatedHint")
              : markupSource === "dialog"
                ? t("canvasEditDialogDraftActive")
                : t("canvasEditCanvasMarkupHint")
          }
          type="button"
          onClick={onToggleCanvasMarkup}
        >
          {t("canvasEditCanvasMarkupToggle")}
        </button>
      </div>

      <p className="canvas-edit-tools__hint" data-testid="canvas-edit-mode-hint">
        {isCanvasMaskPainting || !isCanvasMarkupAnnotating ? t("canvasEditCanvasMaskHint") : t("canvasEditCanvasMarkupHint")}
      </p>

      <div className="canvas-edit-status">
        <CanvasEditStatusRow
          ignored={isMaskIgnored}
          kind="mask"
          onIgnore={onIgnoreMask}
          onRemoveCanvasShapes={() => onRemoveCanvasShapes("mask")}
          onRemoveDraft={() => onRemoveDraft("mask")}
          shapeCount={canvasMaskStrokeCount}
          source={maskSource}
          testId="canvas-edit-mask-status"
        />
        <CanvasEditStatusRow
          ignored={isMarkupIgnored}
          kind="markup"
          onIgnore={onIgnoreMarkup}
          onRemoveCanvasShapes={() => onRemoveCanvasShapes("markup")}
          onRemoveDraft={() => onRemoveDraft("markup")}
          shapeCount={canvasMarkupShapeCount}
          source={markupSource}
          testId="canvas-edit-markup-status"
        />
      </div>
      {maskSource && (markupSource || canvasMarkupShapeCount > 0) ? (
        <p className="canvas-edit-tools__note" data-testid="canvas-edit-mask-priority">
          {t("canvasEditMaskOverridesMarkup")}
        </p>
      ) : null}
    </div>
  );
}

function CanvasEditStatusRow({
  ignored,
  kind,
  onIgnore,
  onRemoveCanvasShapes,
  onRemoveDraft,
  shapeCount,
  source,
  testId
}: {
  ignored: boolean;
  kind: "mask" | "markup";
  onIgnore: (ignored: boolean) => void;
  onRemoveCanvasShapes: () => void;
  onRemoveDraft: () => void;
  /** Number of shapes on the canvas, including ignored ones. */
  shapeCount: number;
  source: CanvasEditSource;
  testId: string;
}) {
  const { t } = useI18n();
  const sourceText =
    source === "dialog"
      ? t("canvasEditSourceDialog")
      : shapeCount > 0
        ? t(kind === "mask" ? "canvasEditSourceCanvasMask" : "canvasEditSourceCanvasMarkup", { count: shapeCount })
        : t("canvasEditSourceNone");
  const removeLabel = t(kind === "mask" ? "canvasEditRemoveCanvasMask" : "canvasEditRemoveCanvasMarkup", { count: shapeCount });

  return (
    <div className="canvas-edit-status__row" data-source={source ?? "none"} data-testid={testId}>
      <span className="canvas-edit-status__label">{t(kind === "mask" ? "canvasEditMaskSourceLabel" : "canvasEditMarkupSourceLabel")}</span>
      <span className="canvas-edit-status__value">
        {sourceText}
        {ignored && shapeCount > 0 ? <span className="canvas-edit-status__flag">{t("canvasEditIgnoredThisTime")}</span> : null}
      </span>
      {source === "dialog" ? (
        <button
          className="canvas-edit-status__action canvas-edit-status__action--text"
          data-testid={`${testId}-remove-draft`}
          title={t("canvasEditRemove")}
          type="button"
          onClick={onRemoveDraft}
        >
          {t("canvasEditRemove")}
        </button>
      ) : null}
      {shapeCount > 0 ? (
        <>
          <button className="canvas-edit-status__action" data-testid={`${testId}-remove-canvas`} title={removeLabel} type="button" onClick={onRemoveCanvasShapes}>
            <X className="size-3.5" aria-hidden="true" />
          </button>
          {/* A dialog draft takes priority over canvas shapes, so "ignore" would be misleading. */}
          {source !== "dialog" ? (
            <button
              aria-pressed={ignored}
              className="canvas-edit-status__action canvas-edit-status__action--text"
              data-testid={`${testId}-ignore`}
              type="button"
              onClick={() => onIgnore(!ignored)}
            >
              {ignored ? t("canvasEditIncludeAgain") : t("canvasEditIgnoreOnce")}
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
