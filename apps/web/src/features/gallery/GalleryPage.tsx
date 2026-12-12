import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  Check,
  FolderPlus,
  ImageIcon,
  ListChecks,
  Loader2,
  Maximize2,
  Palette,
  RotateCcw,
  Ruler,
  Search,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Undo2,
  X,
  XCircle
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  SIZE_PRESETS,
  STYLE_PRESETS,
  type GalleryBatchDeleteRequest,
  type GalleryBatchMetaRequest,
  type GalleryCollection,
  type GalleryCollectionCreateRequest,
  type GalleryCollectionItemsRequest,
  type GalleryCollectionListResponse,
  type GalleryExportRequest,
  type GalleryImageItem,
  type GalleryResponse,
  type GalleryRestoreRequest,
  type GalleryTag,
  type GalleryTagListResponse,
  type UpdateGalleryItemMetaRequest
} from "@gpt-image-canvas/shared";
import { localizedApiErrorMessage, useI18n, type Locale, type Translate } from "../../shared/i18n";
import { assetDownloadUrl, assetPreviewUrl } from "../../shared/api/assets";

interface GalleryPageProps {
  onDeleted: (outputId: string) => void;
  onReuse: (item: GalleryImageItem) => void;
  /** True when a canvas shape still uses this asset; permanent deletion should warn. */
  isAssetInUse?: (assetId: string) => boolean;
}

interface GalleryActionHandlers {
  onCopy: (item: GalleryImageItem) => void;
  onDelete: (item: GalleryImageItem) => void;
  onDownload: (item: GalleryImageItem) => void;
  onReuse: (item: GalleryImageItem) => void;
  onToggleFavorite: (item: GalleryImageItem) => void;
}

interface GallerySelectionHandlers {
  exportMode: boolean;
  onToggleSelected: (item: GalleryImageItem) => void;
  selectedOutputIds: Set<string>;
}

// Load failures are stored as lazy text so they follow language changes; the
// gallery itself is not refetched when the locale changes.
type GalleryErrorMessage = string | (() => string);

class GalleryRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly serverMessage: string | undefined
  ) {
    super(serverMessage ?? `Gallery request failed with status ${status}.`);
  }
}

interface GalleryUndoState {
  items: GalleryImageItem[];
  message: string;
}

interface GalleryBatchGroup {
  batchId: string;
  prompt: string;
  createdAt: string;
  items: GalleryImageItem[];
}

const MERGE_BATCHES_STORAGE_KEY = "gpt-image-canvas.gallery.merge-batches";

function readMergeBatchesPreference(): boolean {
  try {
    return window.localStorage.getItem(MERGE_BATCHES_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

interface GalleryUrlState {
  query: string;
  favoritesOnly: boolean;
  activeTag: string;
  activeCollectionId: string;
  sortOrder: "newest" | "oldest";
  viewMode: "library" | "trash";
}

function readGalleryUrlState(): GalleryUrlState {
  if (typeof window === "undefined") {
    return { query: "", favoritesOnly: false, activeTag: "", activeCollectionId: "", sortOrder: "newest", viewMode: "library" };
  }

  const params = new URLSearchParams(window.location.search);
  return {
    query: params.get("q") ?? "",
    favoritesOnly: params.get("favorite") === "1",
    activeTag: params.get("tag") ?? "",
    activeCollectionId: params.get("collection") ?? "",
    sortOrder: params.get("sort") === "oldest" ? "oldest" : "newest",
    viewMode: params.get("view") === "trash" ? "trash" : "library"
  };
}

function writeGalleryUrlState(state: GalleryUrlState): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  const setOrDelete = (key: string, value: string | null): void => {
    if (value) params.set(key, value);
    else params.delete(key);
  };

  setOrDelete("q", state.query.trim() || null);
  setOrDelete("favorite", state.favoritesOnly ? "1" : null);
  setOrDelete("tag", state.activeTag || null);
  setOrDelete("collection", state.activeCollectionId || null);
  setOrDelete("sort", state.sortOrder === "oldest" ? "oldest" : null);
  setOrDelete("view", state.viewMode === "trash" ? "trash" : null);

  const query = params.toString();
  const next = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    window.history.replaceState(window.history.state, "", next);
  }
}

export function GalleryPage({ onDeleted, onReuse, isAssetInUse }: GalleryPageProps) {
  const { formatDateTime, locale, t } = useI18n();
  const [initialUrlState] = useState(readGalleryUrlState);
  const [items, setItems] = useState<GalleryImageItem[]>([]);
  const [query, setQuery] = useState(initialUrlState.query);
  const [debouncedQuery, setDebouncedQuery] = useState(initialUrlState.query);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [favoritesOnly, setFavoritesOnly] = useState(initialUrlState.favoritesOnly);
  const [activeTag, setActiveTag] = useState(initialUrlState.activeTag);
  const [activeCollectionId, setActiveCollectionId] = useState(initialUrlState.activeCollectionId);
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">(initialUrlState.sortOrder);
  const [viewMode, setViewMode] = useState<"library" | "trash">(initialUrlState.viewMode);
  const [mergeBatches, setMergeBatches] = useState<boolean>(readMergeBatchesPreference);
  const [collections, setCollections] = useState<GalleryCollection[]>([]);
  const [tags, setTags] = useState<GalleryTag[]>([]);
  const [isCollectionsDialogOpen, setIsCollectionsDialogOpen] = useState(false);
  const [isBatchOrganizeDialogOpen, setIsBatchOrganizeDialogOpen] = useState(false);
  const [metaSavingOutputId, setMetaSavingOutputId] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<GalleryUndoState | null>(null);
  const [error, setError] = useState<GalleryErrorMessage | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [selectedItem, setSelectedItem] = useState<GalleryImageItem | null>(null);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<GalleryImageItem | null>(null);
  const [deletingOutputId, setDeletingOutputId] = useState<string | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [isDeletingSelected, setIsDeletingSelected] = useState(false);
  const [isConfirmingEmptyTrash, setIsConfirmingEmptyTrash] = useState(false);
  const [isEmptyingTrash, setIsEmptyingTrash] = useState(false);
  const [selectedBatch, setSelectedBatch] = useState<GalleryBatchGroup | null>(null);
  const [deletingBatchId, setDeletingBatchId] = useState<string | null>(null);
  const [copiedOutputId, setCopiedOutputId] = useState<string | null>(null);
  const [exportMode, setExportMode] = useState(false);
  const [selectedExportOutputIds, setSelectedExportOutputIds] = useState<string[]>([]);
  const [isExporting, setIsExporting] = useState(false);
  const statusTimerRef = useRef<number | undefined>();
  const copiedTimerRef = useRef<number | undefined>();
  const undoTimerRef = useRef<number | undefined>();
  const galleryAbortRef = useRef<AbortController | null>(null);
  const galleryRequestRef = useRef(0);
  // The translator changes with the locale. The loader reads it through a ref so
  // switching language re-renders the copy without refetching the gallery.
  const localeRef = useRef(locale);
  const translateRef = useRef(t);
  // Assign during render so the lazy error renderer sees the new locale immediately.
  localeRef.current = locale;
  translateRef.current = t;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 300);
    return () => {
      window.clearTimeout(timer);
    };
  }, [query]);

  useEffect(() => {
    writeGalleryUrlState({ query, favoritesOnly, activeTag, activeCollectionId, sortOrder, viewMode });
  }, [activeCollectionId, activeTag, favoritesOnly, query, sortOrder, viewMode]);

  useEffect(() => {
    const handlePopState = (): void => {
      const next = readGalleryUrlState();
      setQuery(next.query);
      setDebouncedQuery(next.query.trim());
      setFavoritesOnly(next.favoritesOnly);
      setActiveTag(next.activeTag);
      setActiveCollectionId(next.activeCollectionId);
      setSortOrder(next.sortOrder);
      setViewMode(next.viewMode);
    };

    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(MERGE_BATCHES_STORAGE_KEY, mergeBatches ? "1" : "0");
    } catch {
      // Persistence is best-effort; the checkbox still works for this page instance.
    }
  }, [mergeBatches]);

  async function loadGalleryPage(options: { append: boolean; query: string }): Promise<void> {
    if (options.append && (isLoading || isLoadingMore || !hasMore || nextCursor === null)) {
      return;
    }

    galleryAbortRef.current?.abort();
    const controller = new AbortController();
    galleryAbortRef.current = controller;
    const requestId = galleryRequestRef.current + 1;
    galleryRequestRef.current = requestId;
    const isCurrentRequest = (): boolean =>
      galleryRequestRef.current === requestId && !controller.signal.aborted;

    if (options.append) {
      setIsLoadingMore(true);
    } else {
      setIsLoading(true);
      setItems([]);
    }
    setError(null);

    try {
      const params = new URLSearchParams({ limit: "24" });
      if (options.query) {
        params.set("q", options.query);
      }
      if (favoritesOnly) {
        params.set("favorite", "1");
      }
      if (activeTag) {
        params.set("tag", activeTag);
      }
      if (activeCollectionId) {
        params.set("collection", activeCollectionId);
      }
      if (sortOrder === "oldest") {
        params.set("sort", "oldest");
      }
      if (viewMode === "trash") {
        params.set("trash", "1");
      }
      if (options.append && nextCursor) {
        params.set("cursor", nextCursor);
      }

      const response = await fetch(`/api/gallery?${params.toString()}`, {
        signal: controller.signal
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }

      const body = (await response.json()) as GalleryResponse;
      if (!isCurrentRequest()) {
        return;
      }
      if (!Array.isArray(body.items)) {
        setError(() => translateRef.current("galleryServiceInvalidData"));
        return;
      }

      setNextCursor(typeof body.nextCursor === "string" ? body.nextCursor : null);
      setHasMore(body.hasMore === true);
      setTotal(typeof body.total === "number" ? body.total : body.items.length);
      setItems((current) => {
        if (!options.append) {
          return body.items;
        }

        const existingIds = new Set(current.map((item) => item.outputId));
        return [...current, ...body.items.filter((item) => !existingIds.has(item.outputId))];
      });
    } catch (loadError) {
      if (isCurrentRequest()) {
        setError(() =>
          galleryErrorText(
            loadError,
            translateRef.current(options.append ? "galleryLoadMoreFailed" : "galleryLoadFailed"),
            localeRef.current,
            translateRef.current
          )
        );
      }
    } finally {
      if (isCurrentRequest()) {
        setIsLoading(false);
        setIsLoadingMore(false);
        if (galleryAbortRef.current === controller) {
          galleryAbortRef.current = null;
        }
      }
    }
  }

  async function loadGalleryFacets(): Promise<void> {
    try {
      const [tagsResponse, collectionsResponse] = await Promise.all([
        fetch("/api/gallery/tags"),
        fetch("/api/gallery/collections")
      ]);
      if (tagsResponse.ok) {
        const body = (await tagsResponse.json()) as GalleryTagListResponse;
        setTags(Array.isArray(body.tags) ? body.tags : []);
      }
      if (collectionsResponse.ok) {
        const body = (await collectionsResponse.json()) as GalleryCollectionListResponse;
        setCollections(Array.isArray(body.collections) ? body.collections : []);
      }
    } catch {
      // Facets are optional; the gallery itself still works when they fail.
    }
  }

  useEffect(() => {
    void loadGalleryFacets();
  }, []);

  useEffect(() => {
    setExportMode(false);
    setSelectedExportOutputIds([]);
    setSelectedItem(null);
    void loadGalleryPage({ append: false, query: debouncedQuery });

    return () => {
      galleryAbortRef.current?.abort();
    };
    // Query and server-side filters reset the gallery page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCollectionId, activeTag, debouncedQuery, favoritesOnly, sortOrder, viewMode]);

  useEffect(() => {
    if (!selectedItem && !pendingDeleteItem && !pendingBulkDelete) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") {
        return;
      }

      event.preventDefault();
      if (pendingDeleteItem) {
        setPendingDeleteItem(null);
        return;
      }

      if (pendingBulkDelete) {
        setPendingBulkDelete(false);
        return;
      }

      setSelectedItem(null);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [pendingBulkDelete, pendingDeleteItem, selectedItem]);

  useEffect(() => {
    return () => {
      window.clearTimeout(statusTimerRef.current);
      window.clearTimeout(copiedTimerRef.current);
      window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const filteredItems = useMemo(() => {
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery) {
      return items;
    }

    return items.filter((item) =>
      normalizeSearchText(`${item.prompt} ${item.effectivePrompt} ${item.title ?? ""} ${item.tags.join(" ")}`).includes(normalizedQuery)
    );
  }, [items, query]);
  const selectedItemIndex = selectedItem
    ? filteredItems.findIndex((item) => item.outputId === selectedItem.outputId)
    : -1;

  const batchGroups = useMemo(() => {
    const groups: GalleryBatchGroup[] = [];
    const byBatchId = new Map<string, GalleryBatchGroup>();
    for (const item of filteredItems) {
      let group = byBatchId.get(item.batchId);
      if (!group) {
        group = {
          batchId: item.batchId,
          prompt: item.prompt,
          createdAt: item.createdAt,
          items: []
        };
        byBatchId.set(item.batchId, group);
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  }, [filteredItems]);
  const itemOutputIdSet = useMemo(() => new Set(items.map((item) => item.outputId)), [items]);
  const selectedExportOutputIdSet = useMemo(() => new Set(selectedExportOutputIds), [selectedExportOutputIds]);
  const filteredExportOutputIds = useMemo(() => filteredItems.map((item) => item.outputId), [filteredItems]);
  const selectedFilteredExportCount = useMemo(
    () => filteredExportOutputIds.filter((outputId) => selectedExportOutputIdSet.has(outputId)).length,
    [filteredExportOutputIds, selectedExportOutputIdSet]
  );
  // Only the newest work of the whole gallery gets the featured slot and the
  // "Latest" badge; the first search hit is otherwise shown as a regular card.
  const featuredItem = filteredItems[0] === items[0] ? (items[0] ?? null) : null;
  const gridItems = featuredItem ? filteredItems.slice(1) : filteredItems;
  const errorText = typeof error === "function" ? error() : error;
  const actionHandlers: GalleryActionHandlers = {
    onCopy: (item) => void copyPrompt(item),
    onDelete: requestDelete,
    onDownload: downloadItem,
    onReuse,
    onToggleFavorite: (item) => void toggleFavorite(item)
  };
  const selectionHandlers: GallerySelectionHandlers = {
    exportMode,
    onToggleSelected: toggleExportSelection,
    selectedOutputIds: selectedExportOutputIdSet
  };
  const loadMoreButton = hasMore ? (
    <div className="gallery-load-more">
      <button
        data-testid="gallery-load-more"
        disabled={isLoadingMore}
        type="button"
        onClick={() => void loadGalleryPage({ append: true, query: debouncedQuery })}
      >
        {isLoadingMore ? t("galleryLoadingMore") : t("galleryLoadMore")}
      </button>
    </div>
  ) : null;

  useEffect(() => {
    setSelectedExportOutputIds((current) => {
      const next = current.filter((outputId) => itemOutputIdSet.has(outputId));
      return next.length === current.length ? current : next;
    });
  }, [itemOutputIdSet]);

  function showStatus(message: string): void {
    window.clearTimeout(statusTimerRef.current);
    setError("");
    setStatusMessage(message);
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage("");
    }, 3200);
  }

  function showUndo(message: string, deletedItems: GalleryImageItem[]): void {
    window.clearTimeout(undoTimerRef.current);
    setUndoState({ items: deletedItems, message });
    undoTimerRef.current = window.setTimeout(() => {
      setUndoState(null);
      undoTimerRef.current = undefined;
    }, 8000);
  }

  function mergeGalleryItemMeta(item: GalleryImageItem, meta: Partial<GalleryImageItem>): GalleryImageItem {
    return { ...item, ...meta };
  }

  async function saveItemMeta(item: GalleryImageItem, update: UpdateGalleryItemMetaRequest): Promise<boolean> {
    setMetaSavingOutputId(item.outputId);
    setError("");
    try {
      const response = await fetch(`/api/gallery/${encodeURIComponent(item.outputId)}/meta`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const body = (await response.json()) as { item?: Partial<GalleryImageItem> };
      if (!body.item) {
        throw new Error(t("galleryServiceInvalidData"));
      }
      const nextItem = mergeGalleryItemMeta(item, body.item);
      setItems((current) => current.map((entry) => (entry.outputId === item.outputId ? nextItem : entry)));
      setSelectedItem((current) => (current?.outputId === item.outputId ? nextItem : current));
      await loadGalleryFacets();
      showStatus(t("galleryMetaSaved"));
      return true;
    } catch (metaError) {
      setError(galleryErrorText(metaError, t("galleryMetaSaveFailed"), locale, t));
      return false;
    } finally {
      setMetaSavingOutputId(null);
    }
  }

  async function toggleFavorite(item: GalleryImageItem): Promise<void> {
    await saveItemMeta(item, { favorite: !item.favorite });
  }

  async function applyBatchMeta(
    update: Omit<GalleryBatchMetaRequest, "outputIds">,
    outputIds = selectedExportOutputIds
  ): Promise<void> {
    if (outputIds.length === 0) {
      setError(t("galleryExportSelectAtLeastOne"));
      return;
    }

    setError("");
    try {
      const response = await fetch("/api/gallery/batch/meta", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outputIds, ...update } satisfies GalleryBatchMetaRequest)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      setIsBatchOrganizeDialogOpen(false);
      await loadGalleryFacets();
      await loadGalleryPage({ append: false, query: debouncedQuery });
      showStatus(t("galleryBatchMetaSaved", { count: outputIds.length }));
    } catch (metaError) {
      setError(galleryErrorText(metaError, t("galleryMetaSaveFailed"), locale, t));
    }
  }

  async function createCollection(name: string): Promise<GalleryCollection | null> {
    const request: GalleryCollectionCreateRequest = { name };
    try {
      const response = await fetch("/api/gallery/collections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const body = (await response.json()) as { collection?: GalleryCollection };
      await loadGalleryFacets();
      return body.collection ?? null;
    } catch (collectionError) {
      setError(galleryErrorText(collectionError, t("galleryCollectionCreateFailed"), locale, t));
      return null;
    }
  }

  async function removeCollection(collectionId: string): Promise<void> {
    setError("");
    try {
      const response = await fetch(`/api/gallery/collections/${encodeURIComponent(collectionId)}`, {
        method: "DELETE"
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      if (activeCollectionId === collectionId) {
        setActiveCollectionId("");
      }
      await loadGalleryFacets();
      showStatus(t("galleryCollectionDeleted"));
    } catch (collectionError) {
      setError(galleryErrorText(collectionError, t("galleryCollectionDeleteFailed"), locale, t));
    }
  }

  async function restoreDeletedItems(deletedItems: GalleryImageItem[]): Promise<void> {
    if (deletedItems.length === 0) {
      return;
    }
    const request: GalleryRestoreRequest = { outputIds: deletedItems.map((item) => item.outputId) };
    try {
      const response = await fetch("/api/gallery/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const restored = deletedItems.map((item) => ({ ...item, deletedAt: undefined }));
      const restoredIds = new Set(restored.map((item) => item.outputId));
      if (viewMode === "trash") {
        setItems((current) => current.filter((item) => !restoredIds.has(item.outputId)));
        setTotal((current) => Math.max(0, current - restored.length));
      } else {
        setItems((current) => {
          const existingIds = new Set(current.map((item) => item.outputId));
          return [...current, ...restored.filter((item) => !existingIds.has(item.outputId))];
        });
        setTotal((current) => current + restored.length);
      }
      setSelectedExportOutputIds((current) => current.filter((outputId) => !restoredIds.has(outputId)));
      setUndoState(null);
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = undefined;
      void loadGalleryFacets();
      showStatus(t("galleryUndoRestored", { count: restored.length }));
    } catch (restoreError) {
      setError(galleryErrorText(restoreError, t("galleryRestoreFailed"), locale, t));
    }
  }

  async function restoreTrashItem(item: GalleryImageItem): Promise<void> {
    setDeletingOutputId(item.outputId);
    setError("");
    try {
      const response = await fetch(`/api/gallery/${encodeURIComponent(item.outputId)}/restore`, {
        method: "POST"
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      setItems((current) => current.filter((entry) => entry.outputId !== item.outputId));
      setTotal((current) => Math.max(0, current - 1));
      void loadGalleryFacets();
      showStatus(t("galleryRestored"));
    } catch (restoreError) {
      setError(galleryErrorText(restoreError, t("galleryRestoreFailed"), locale, t));
    } finally {
      setDeletingOutputId(null);
    }
  }

  async function restoreSelectedTrashItems(): Promise<void> {
    if (selectedExportOutputIds.length === 0) {
      setError(t("galleryExportSelectAtLeastOne"));
      return;
    }
    const request: GalleryRestoreRequest = { outputIds: selectedExportOutputIds };
    try {
      const response = await fetch("/api/gallery/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const ids = new Set(selectedExportOutputIds);
      setItems((current) => current.filter((item) => !ids.has(item.outputId)));
      setTotal((current) => Math.max(0, current - ids.size));
      setSelectedExportOutputIds([]);
      setExportMode(false);
      void loadGalleryFacets();
      showStatus(t("galleryRestoredCount", { count: ids.size }));
    } catch (restoreError) {
      setError(galleryErrorText(restoreError, t("galleryRestoreFailed"), locale, t));
    }
  }

  async function emptyTrash(): Promise<void> {
    setIsEmptyingTrash(true);
    setError("");
    try {
      const response = await fetch("/api/gallery/trash", { method: "DELETE" });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const body = (await response.json().catch(() => undefined)) as { deletedCount?: number } | undefined;
      const deletedCount = typeof body?.deletedCount === "number" ? body.deletedCount : total;
      items.forEach((item) => onDeleted(item.outputId));
      setItems([]);
      setTotal(0);
      setNextCursor(null);
      setHasMore(false);
      setSelectedExportOutputIds([]);
      setExportMode(false);
      setSelectedItem(null);
      setIsConfirmingEmptyTrash(false);
      void loadGalleryFacets();
      showStatus(t("galleryTrashEmptied", { count: deletedCount }));
    } catch (emptyError) {
      setError(galleryErrorText(emptyError, t("galleryTrashEmptyFailed"), locale, t));
    } finally {
      setIsEmptyingTrash(false);
    }
  }

  function navigateSelectedItem(direction: -1 | 1): void {
    setSelectedItem((current) => {
      if (!current) {
        return current;
      }
      const index = filteredItems.findIndex((item) => item.outputId === current.outputId);
      if (index < 0) {
        return current;
      }
      return filteredItems[index + direction] ?? current;
    });
  }

  useEffect(() => {
    if (
      !selectedItem ||
      pendingDeleteItem ||
      pendingBulkDelete ||
      selectedBatch ||
      isConfirmingEmptyTrash ||
      isCollectionsDialogOpen ||
      isBatchOrganizeDialogOpen
    ) {
      return;
    }

    function handleDetailKeyDown(event: KeyboardEvent): void {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']")) {
        return;
      }
      event.preventDefault();
      navigateSelectedItem(event.key === "ArrowLeft" ? -1 : 1);
    }

    window.addEventListener("keydown", handleDetailKeyDown);
    return () => window.removeEventListener("keydown", handleDetailKeyDown);
  }, [
    selectedItem,
    selectedItemIndex,
    filteredItems,
    pendingDeleteItem,
    pendingBulkDelete,
    selectedBatch,
    isConfirmingEmptyTrash,
    isCollectionsDialogOpen,
    isBatchOrganizeDialogOpen
  ]);

  function togglePrompt(outputId: string): void {
    setExpandedPrompts((current) => ({
      ...current,
      [outputId]: !current[outputId]
    }));
  }

  function openExportMode(): void {
    setError("");
    setExportMode(true);
  }

  function changeGalleryView(nextView: "library" | "trash"): void {
    if (nextView === viewMode) {
      return;
    }
    // Clear before React paints the new view so stale library cards can never be acted on
    // while the trash request is still in flight.
    setViewMode(nextView);
    setItems([]);
    setTotal(0);
    setNextCursor(null);
    setHasMore(false);
    setIsLoading(true);
    setError("");
    setSelectedItem(null);
    setPendingDeleteItem(null);
    setPendingBulkDelete(false);
    setExportMode(false);
    setSelectedExportOutputIds([]);
  }

  function closeExportMode(): void {
    setExportMode(false);
    setSelectedExportOutputIds([]);
    setPendingBulkDelete(false);
    setError("");
  }

  function toggleExportSelection(item: GalleryImageItem): void {
    setError("");
    setExportMode(true);
    setSelectedExportOutputIds((current) => {
      if (current.includes(item.outputId)) {
        return current.filter((outputId) => outputId !== item.outputId);
      }

      return [...current, item.outputId];
    });
  }

  function selectFilteredExportItems(): void {
    setError("");
    setExportMode(true);
    setSelectedExportOutputIds((current) => {
      const next = new Set(current);
      filteredExportOutputIds.forEach((outputId) => {
        next.add(outputId);
      });
      return Array.from(next);
    });
  }

  function toggleBatchSelection(batch: GalleryBatchGroup): void {
    setError("");
    setExportMode(true);
    setSelectedExportOutputIds((current) => {
      const allSelected = batch.items.every((item) => current.includes(item.outputId));
      if (allSelected) {
        const batchIds = new Set(batch.items.map((item) => item.outputId));
        return current.filter((outputId) => !batchIds.has(outputId));
      }

      const next = new Set(current);
      batch.items.forEach((item) => next.add(item.outputId));
      return Array.from(next);
    });
  }

  function toggleBatchFavorite(batch: GalleryBatchGroup): void {
    const allFavorite = batch.items.every((item) => item.favorite);
    void applyBatchMeta(
      { favorite: !allFavorite },
      batch.items.map((item) => item.outputId)
    );
  }

  function clearExportSelection(): void {
    setError("");
    setSelectedExportOutputIds([]);
  }

  async function exportSelectedItems(): Promise<void> {
    if (selectedExportOutputIds.length === 0) {
      setError(t("galleryExportSelectAtLeastOne"));
      return;
    }

    const request: GalleryExportRequest = {
      outputIds: selectedExportOutputIds
    };

    setIsExporting(true);
    setError("");

    try {
      const response = await fetch("/api/gallery/export", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(request)
      });

      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }

      const archive = await response.blob();
      if (archive.size === 0) {
        throw new Error(t("galleryExportFailed"));
      }

      const archiveUrl = window.URL.createObjectURL(archive);
      const link = document.createElement("a");
      link.href = archiveUrl;
      link.download = contentDispositionFileName(response.headers.get("Content-Disposition")) ?? "gpt-image-canvas-gallery.zip";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => window.URL.revokeObjectURL(archiveUrl), 1000);
      showStatus(t("galleryExportStarted", { count: selectedExportOutputIds.length }));
    } catch (exportError) {
      setError(galleryErrorText(exportError, t("galleryExportFailed"), locale, t));
    } finally {
      setIsExporting(false);
    }
  }

  function requestDeleteSelectedItems(): void {
    if (selectedExportOutputIds.length === 0) {
      setError(t("galleryBulkDeleteSelectAtLeastOne"));
      return;
    }

    setError("");
    setPendingBulkDelete(true);
  }

  async function deleteBatch(batch: GalleryBatchGroup): Promise<void> {
    if (batch.items.length === 0 || deletingBatchId) {
      return;
    }
    setDeletingBatchId(batch.batchId);
    setError("");
    try {
      const response = await fetch("/api/gallery/batch", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ outputIds: batch.items.map((item) => item.outputId) })
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }
      const body = (await response.json().catch(() => undefined)) as { deletedOutputIds?: string[] } | undefined;
      const deletedIds = Array.isArray(body?.deletedOutputIds)
        ? body.deletedOutputIds.filter((id): id is string => typeof id === "string")
        : batch.items.map((item) => item.outputId);
      const deletedSet = new Set(deletedIds);
      deletedIds.forEach(onDeleted);
      setItems((current) => current.filter((item) => !deletedSet.has(item.outputId)));
      setTotal((current) => Math.max(0, current - deletedIds.length));
      setSelectedItem((current) => (current && deletedSet.has(current.outputId) ? null : current));
      setCopiedOutputId((current) => (current && deletedSet.has(current) ? null : current));
      setSelectedExportOutputIds((current) => current.filter((id) => !deletedSet.has(id)));
      setSelectedBatch(null);
      void loadGalleryFacets();
      showUndo(t("galleryBulkMovedToTrash", { count: deletedIds.length }), batch.items.filter((item) => deletedSet.has(item.outputId)));
    } catch (deleteError) {
      setError(galleryErrorText(deleteError, t("galleryBulkDeleteFailed"), locale, t));
    } finally {
      setDeletingBatchId(null);
    }
  }

  async function deleteSelectedItems(): Promise<void> {
    if (selectedExportOutputIds.length === 0) {
      setPendingBulkDelete(false);
      setError(t("galleryBulkDeleteSelectAtLeastOne"));
      return;
    }

    const permanent = viewMode === "trash";
    const selectedItems = items.filter((item) => selectedExportOutputIds.includes(item.outputId));
    if (permanent && selectedItems.some((item) => !item.deletedAt)) {
      setPendingBulkDelete(false);
      setError(t("galleryTrashStale"));
      await loadGalleryPage({ append: false, query: debouncedQuery });
      return;
    }
    if (permanent && selectedItems.some((item) => isAssetInUse?.(item.asset.id))) {
      setPendingBulkDelete(false);
      setError(t("galleryAssetInUse"));
      return;
    }

    const request: GalleryBatchDeleteRequest = {
      outputIds: selectedExportOutputIds,
      ...(permanent ? { permanent: true } : {})
    };

    setIsDeletingSelected(true);
    setError("");

    try {
      const response = await fetch("/api/gallery/batch", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(request)
      });
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }

      const body = (await response.json().catch(() => undefined)) as { deletedOutputIds?: string[] } | undefined;
      const deletedOutputIds = Array.isArray(body?.deletedOutputIds)
        ? body.deletedOutputIds.filter((outputId): outputId is string => typeof outputId === "string")
        : selectedExportOutputIds;
      const deletedOutputIdSet = new Set(deletedOutputIds);
      const deletedItems = items.filter((item) => deletedOutputIdSet.has(item.outputId));
      setItems((current) => current.filter((galleryItem) => !deletedOutputIdSet.has(galleryItem.outputId)));
      setTotal((current) => Math.max(0, current - deletedOutputIds.length));
      setSelectedItem((current) => (current && deletedOutputIdSet.has(current.outputId) ? null : current));
      setCopiedOutputId((current) => (current && deletedOutputIdSet.has(current) ? null : current));
      setSelectedExportOutputIds((current) => current.filter((outputId) => !deletedOutputIdSet.has(outputId)));
      setPendingBulkDelete(false);
      void loadGalleryFacets();
      if (permanent) {
        deletedOutputIds.forEach(onDeleted);
        showStatus(t("galleryBulkDeleted", { count: deletedOutputIds.length }));
      } else {
        showUndo(t("galleryBulkMovedToTrash", { count: deletedOutputIds.length }), deletedItems);
      }
    } catch (deleteError) {
      setError(galleryErrorText(deleteError, t("galleryBulkDeleteFailed"), locale, t));
    } finally {
      setIsDeletingSelected(false);
    }
  }

  async function copyPrompt(item: GalleryImageItem): Promise<void> {
    try {
      await writeClipboardText(item.prompt);
      window.clearTimeout(copiedTimerRef.current);
      setCopiedOutputId(item.outputId);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedOutputId((current) => (current === item.outputId ? null : current));
        copiedTimerRef.current = undefined;
      }, 1800);
      showStatus(t("galleryCopiedPrompt"));
    } catch {
      setError(t("generationCopyFailed"));
    }
  }

  function downloadItem(item: GalleryImageItem): void {
    window.open(assetDownloadUrl(item.asset.id), "_blank", "noopener,noreferrer");
    showStatus(t("galleryOpenDownload"));
  }

  function requestDelete(item: GalleryImageItem): void {
    setError("");
    setPendingDeleteItem(item);
  }

  async function deleteItem(item: GalleryImageItem): Promise<void> {
    const permanent = viewMode === "trash";
    if (permanent && !item.deletedAt) {
      setPendingDeleteItem(null);
      setError(t("galleryTrashStale"));
      await loadGalleryPage({ append: false, query: debouncedQuery });
      return;
    }
    if (permanent && isAssetInUse?.(item.asset.id)) {
      setPendingDeleteItem(null);
      setError(t("galleryAssetInUse"));
      return;
    }

    setDeletingOutputId(item.outputId);
    setError("");

    try {
      const response = await fetch(
        `/api/gallery/${encodeURIComponent(item.outputId)}${permanent ? "?permanent=1" : ""}`,
        { method: "DELETE" }
      );
      if (!response.ok) {
        throw await readGalleryRequestError(response);
      }

      setItems((current) => current.filter((galleryItem) => galleryItem.outputId !== item.outputId));
      setTotal((current) => Math.max(0, current - 1));
      setSelectedItem((current) => (current?.outputId === item.outputId ? null : current));
      setCopiedOutputId((current) => (current === item.outputId ? null : current));
      setSelectedExportOutputIds((current) => current.filter((outputId) => outputId !== item.outputId));
      setPendingDeleteItem(null);
      void loadGalleryFacets();
      if (permanent) {
        onDeleted(item.outputId);
        showStatus(t("galleryDeleted"));
      } else {
        showUndo(t("galleryMovedToTrash"), [item]);
      }
    } catch (deleteError) {
      setError(galleryErrorText(deleteError, t("galleryDeleteFailed"), locale, t));
    } finally {
      setDeletingOutputId(null);
    }
  }

  return (
    <main className="gallery-page app-view" data-testid="gallery-page">
      <div className="gallery-page__inner">
        <header className="gallery-header">
          <div className="gallery-header__copy">
            <p className="gallery-kicker">
              <Sparkles className="size-3.5" aria-hidden="true" />
              {t("galleryKicker")}
            </p>
            <h1>{t("galleryTitle")}</h1>
          </div>
          <div className="gallery-header__meta" aria-label={t("galleryHeaderMeta", { count: total })}>
            <strong>{total}</strong>
            <span>{viewMode === "trash" ? t("galleryTrashWorkCount") : t("galleryWorkCount")}</span>
            <span>{sortOrder === "oldest" ? t("gallerySortOldest") : t("galleryWorkSort")}</span>
          </div>
          <div className="gallery-search" role="search">
            <Search className="size-4" aria-hidden="true" />
            <input
              aria-label={t("gallerySearchAria")}
              className="gallery-search__input"
              data-testid="gallery-search"
              id="gallery-search-input"
              name="gallery-search"
              placeholder={t("gallerySearchPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <button
            aria-pressed={exportMode}
            className="gallery-export-entry"
            data-active={exportMode}
            type="button"
            onClick={exportMode ? closeExportMode : openExportMode}
          >
            <ListChecks className="size-4" aria-hidden="true" />
            {exportMode ? t("galleryExportExit") : t("galleryExportMode")}
          </button>
        </header>

        <div className="gallery-filter-bar" data-testid="gallery-filter-bar">
          <div className="gallery-view-switch" role="tablist" aria-label={t("galleryViewLabel")}>
            <button
              aria-selected={viewMode === "library"}
              data-active={viewMode === "library"}
              data-testid="gallery-view-library"
              role="tab"
              type="button"
              onClick={() => changeGalleryView("library")}
            >
              <ImageIcon className="size-3.5" aria-hidden="true" />
              {t("galleryViewLibrary")}
            </button>
            <button
              aria-selected={viewMode === "trash"}
              data-active={viewMode === "trash"}
              data-testid="gallery-view-trash"
              role="tab"
              type="button"
              onClick={() => changeGalleryView("trash")}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              {t("galleryViewTrash")}
            </button>
          </div>

          <button
            aria-pressed={favoritesOnly}
            className="gallery-filter-chip"
            data-active={favoritesOnly}
            data-testid="gallery-filter-favorite"
            type="button"
            onClick={() => setFavoritesOnly((current) => !current)}
          >
            <Star className="size-3.5" aria-hidden="true" fill={favoritesOnly ? "currentColor" : "none"} />
            {t("galleryFavorite")}
          </button>

          <select
            aria-label={t("galleryTagFilterLabel")}
            className="gallery-filter-select"
            data-testid="gallery-filter-tag"
            value={activeTag}
            onChange={(event) => setActiveTag(event.target.value)}
          >
            <option value="">{t("galleryAllTags")}</option>
            {tags.map((tag) => (
              <option key={tag.name} value={tag.name}>
                {tag.name} ({tag.count})
              </option>
            ))}
          </select>

          <select
            aria-label={t("galleryCollectionFilterLabel")}
            className="gallery-filter-select"
            data-testid="gallery-filter-collection"
            value={activeCollectionId}
            onChange={(event) => setActiveCollectionId(event.target.value)}
          >
            <option value="">{t("galleryAllCollections")}</option>
            {collections.map((collection) => (
              <option key={collection.id} value={collection.id}>
                {collection.name} ({collection.itemCount})
              </option>
            ))}
          </select>

          <select
            aria-label={t("gallerySortLabel")}
            className="gallery-filter-select"
            data-testid="gallery-sort"
            value={sortOrder}
            onChange={(event) => setSortOrder(event.target.value === "oldest" ? "oldest" : "newest")}
          >
            <option value="newest">{t("gallerySortNewest")}</option>
            <option value="oldest">{t("gallerySortOldest")}</option>
          </select>

          {viewMode === "library" ? (
            <label className="gallery-filter-check" title={t("galleryMergeBatchesHint")}>
              <input
                checked={mergeBatches}
                data-testid="gallery-merge-batches"
                type="checkbox"
                onChange={(event) => setMergeBatches(event.target.checked)}
              />
              <span>{t("galleryMergeBatches")}</span>
            </label>
          ) : null}

          <button className="gallery-filter-button" data-testid="gallery-collections-manage" type="button" onClick={() => setIsCollectionsDialogOpen(true)}>
            <FolderPlus className="size-3.5" aria-hidden="true" />
            {t("galleryCollectionsManage")}
          </button>

          {viewMode === "library" ? (
            <button
              className="gallery-filter-button"
              data-testid="gallery-batch-organize-open"
              disabled={selectedExportOutputIds.length === 0}
              type="button"
              onClick={() => setIsBatchOrganizeDialogOpen(true)}
            >
              <Tag className="size-3.5" aria-hidden="true" />
              {t("galleryOrganizeSelected")}
            </button>
          ) : null}

          {viewMode === "trash" ? (
            <button
              className="gallery-filter-button gallery-filter-button--danger"
              data-testid="gallery-trash-empty"
              disabled={total === 0 || isEmptyingTrash}
              type="button"
              onClick={() => setIsConfirmingEmptyTrash(true)}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              {t("galleryTrashEmptyAll")}
            </button>
          ) : null}

          {favoritesOnly || activeTag || activeCollectionId || sortOrder === "oldest" || query.trim() ? (
            <button
              className="gallery-filter-clear"
              data-testid="gallery-filters-clear"
              type="button"
              onClick={() => {
                setFavoritesOnly(false);
                setActiveTag("");
                setActiveCollectionId("");
                setSortOrder("newest");
                setQuery("");
              }}
            >
              {t("galleryClearFilters")}
            </button>
          ) : null}
        </div>

        {errorText ? (
          <div className="gallery-alert gallery-alert--error" data-testid="gallery-error" role="alert">
            <XCircle className="size-4 shrink-0" aria-hidden="true" />
            <p>{errorText}</p>
          </div>
        ) : null}
        {statusMessage ? (
          <div className="gallery-alert gallery-alert--success" data-testid="gallery-message" role="status">
            <ImageIcon className="size-4 shrink-0" aria-hidden="true" />
            <p>{statusMessage}</p>
          </div>
        ) : null}

        {undoState ? (
          <div className="gallery-alert gallery-alert--undo" data-testid="gallery-undo" role="status">
            <Undo2 className="size-4 shrink-0" aria-hidden="true" />
            <p>{undoState.message}</p>
            <button className="gallery-undo-button" type="button" onClick={() => void restoreDeletedItems(undoState.items)}>
              {t("galleryUndo")}
            </button>
          </div>
        ) : null}

        {exportMode && viewMode === "library" ? (
          <GalleryExportBar
            filteredCount={filteredItems.length}
            filteredSelectedCount={selectedFilteredExportCount}
            isDeleting={isDeletingSelected}
            isExporting={isExporting}
            selectedCount={selectedExportOutputIds.length}
            onClear={clearExportSelection}
            onDelete={requestDeleteSelectedItems}
            onExport={() => void exportSelectedItems()}
            onOrganize={() => setIsBatchOrganizeDialogOpen(true)}
            onSelectFiltered={selectFilteredExportItems}
          />
        ) : null}

        {exportMode && viewMode === "trash" ? (
          <GalleryTrashBar
            isDeleting={isDeletingSelected}
            selectedCount={selectedExportOutputIds.length}
            onClear={clearExportSelection}
            onDelete={requestDeleteSelectedItems}
            onRestore={() => void restoreSelectedTrashItems()}
            onSelectFiltered={selectFilteredExportItems}
          />
        ) : null}

        {isLoading ? (
          <div className="gallery-empty-state" data-testid="gallery-loading" role="status">
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            <p>{t("galleryLoading")}</p>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="gallery-empty-state" data-testid="gallery-empty">
            <ImageIcon className="size-7" aria-hidden="true" />
            <div>
              <p>
                {viewMode === "trash"
                  ? t("galleryTrashEmpty")
                  : items.length === 0 && !query.trim()
                    ? t("galleryEmpty")
                    : t("galleryNoMatches")}
              </p>
              <span>
                {viewMode === "trash"
                  ? t("galleryTrashEmptyHint")
                  : items.length === 0 && !query.trim()
                    ? t("galleryEmptyHint")
                    : t("galleryNoMatchesHint")}
              </span>
            </div>
          </div>
        ) : viewMode === "trash" ? (
          <>
            <div className="gallery-grid" data-testid="gallery-grid">
              {filteredItems.map((item) => (
                <GalleryTrashCard
                  deleting={deletingOutputId === item.outputId}
                  item={item}
                  key={item.outputId}
                  onPermanentDelete={() => requestDelete(item)}
                  onRestore={() => void restoreTrashItem(item)}
                  selection={selectionHandlers}
                />
              ))}
            </div>
            {loadMoreButton}
          </>
        ) : mergeBatches ? (
          <>
            <div className="gallery-grid" data-testid="gallery-grid">
              {batchGroups.map((batch) => {
                return (
                  <GalleryBatchCard
                    batch={batch}
                    deleting={deletingBatchId === batch.batchId}
                    expanded={Boolean(expandedPrompts[`batch:${batch.batchId}`])}
                    key={batch.batchId}
                    onDeleteBatch={() => void deleteBatch(batch)}
                    onOpenBatch={() => {
                      const firstItem = batch.items[0];
                      if (batch.items.length === 1 && firstItem) {
                        setSelectedItem(firstItem);
                        return;
                      }
                      setSelectedBatch(batch);
                    }}
                    onOpenItem={setSelectedItem}
                    onSelectBatch={() => toggleBatchSelection(batch)}
                    onToggleFavorite={() => toggleBatchFavorite(batch)}
                    onTogglePrompt={() => togglePrompt(`batch:${batch.batchId}`)}
                    selection={selectionHandlers}
                  />
                );
              })}
            </div>
            {loadMoreButton}
          </>
        ) : (
          <>
            {featuredItem ? (
              <FeaturedGalleryItem
                copied={copiedOutputId === featuredItem.outputId}
                deleting={deletingOutputId === featuredItem.outputId}
                expanded={Boolean(expandedPrompts[featuredItem.outputId])}
                item={featuredItem}
                onOpen={setSelectedItem}
                onTogglePrompt={togglePrompt}
                selection={selectionHandlers}
                {...actionHandlers}
              />
            ) : null}

            {gridItems.length > 0 ? (
              <div className="gallery-grid" data-testid="gallery-grid">
                {gridItems.map((item) => (
                  <GalleryCard
                    copied={copiedOutputId === item.outputId}
                    deleting={deletingOutputId === item.outputId}
                    expanded={Boolean(expandedPrompts[item.outputId])}
                    item={item}
                    key={item.outputId}
                    onOpen={setSelectedItem}
                    onTogglePrompt={togglePrompt}
                    selection={selectionHandlers}
                    {...actionHandlers}
                  />
                ))}
              </div>
            ) : null}
            {loadMoreButton}
          </>
        )}
      </div>

      {selectedBatch ? (
        <GalleryBatchDialog
          batch={selectedBatch}
          onClose={() => setSelectedBatch(null)}
          onOpenItem={(item) => {
            setSelectedBatch(null);
            setSelectedItem(item);
          }}
          onToggleAll={() => toggleBatchSelection(selectedBatch)}
          selection={selectionHandlers}
        />
      ) : null}

      {selectedItem ? (
        <GalleryDetailDialog
          canGoNext={selectedItemIndex >= 0 && selectedItemIndex < filteredItems.length - 1}
          canGoPrevious={selectedItemIndex > 0}
          collections={collections}
          copied={copiedOutputId === selectedItem.outputId}
          deleting={deletingOutputId === selectedItem.outputId}
          item={selectedItem}
          metaSaving={metaSavingOutputId === selectedItem.outputId}
          onClose={() => setSelectedItem(null)}
          onCopy={() => void copyPrompt(selectedItem)}
          onDelete={() => requestDelete(selectedItem)}
          onDownload={() => downloadItem(selectedItem)}
          onNext={() => navigateSelectedItem(1)}
          onPrevious={() => navigateSelectedItem(-1)}
          onReuse={() => onReuse(selectedItem)}
          onSaveMeta={(update) => void saveItemMeta(selectedItem, update)}
          position={selectedItemIndex >= 0 ? selectedItemIndex + 1 : 1}
          total={filteredItems.length}
        />
      ) : null}

      {pendingDeleteItem ? (
        <DeleteGalleryDialog
          deleting={deletingOutputId === pendingDeleteItem.outputId}
          item={pendingDeleteItem}
          permanent={viewMode === "trash"}
          onCancel={() => setPendingDeleteItem(null)}
          onConfirm={() => void deleteItem(pendingDeleteItem)}
        />
      ) : null}

      {pendingBulkDelete ? (
        <DeleteGallerySelectionDialog
          count={selectedExportOutputIds.length}
          deleting={isDeletingSelected}
          permanent={viewMode === "trash"}
          onCancel={() => setPendingBulkDelete(false)}
          onConfirm={() => void deleteSelectedItems()}
        />
      ) : null}

      {isCollectionsDialogOpen ? (
        <GalleryCollectionsDialog
          collections={collections}
          onClose={() => setIsCollectionsDialogOpen(false)}
          onCreate={createCollection}
          onDelete={removeCollection}
        />
      ) : null}

      {isBatchOrganizeDialogOpen ? (
        <GalleryBatchOrganizeDialog
          collections={collections}
          count={selectedExportOutputIds.length}
          onApply={(update) => void applyBatchMeta(update)}
          onClose={() => setIsBatchOrganizeDialogOpen(false)}
        />
      ) : null}

      {isConfirmingEmptyTrash ? (
        <EmptyGalleryTrashDialog
          count={total}
          emptying={isEmptyingTrash}
          onCancel={() => setIsConfirmingEmptyTrash(false)}
          onConfirm={() => void emptyTrash()}
        />
      ) : null}
    </main>
  );
}

function GalleryBatchCard({
  batch,
  deleting,
  expanded,
  onDeleteBatch,
  onOpenBatch,
  onOpenItem,
  onSelectBatch,
  onToggleFavorite,
  onTogglePrompt,
  selection
}: {
  batch: GalleryBatchGroup;
  deleting: boolean;
  expanded: boolean;
  onDeleteBatch: () => void;
  onOpenBatch: () => void;
  onOpenItem: (item: GalleryImageItem) => void;
  onSelectBatch: () => void;
  onToggleFavorite: () => void;
  onTogglePrompt: () => void;
  selection: GallerySelectionHandlers;
}) {
  const { t } = useI18n();
  const firstItem = batch.items[0]!;
  const allFavorite = batch.items.every((item) => item.favorite);
  const allSelected = batch.items.every((item) => selection.selectedOutputIds.has(item.outputId));
  const someSelected =
    selection.exportMode && batch.items.some((item) => selection.selectedOutputIds.has(item.outputId));
  const visibleItems = batch.items.slice(0, 4);
  const hiddenCount = Math.max(0, batch.items.length - visibleItems.length);
  const perItemSelection = selection.exportMode && batch.items.length > 1;
  const openBatchLabel =
    batch.items.length === 1
      ? t("galleryActionOpenImage", { excerpt: promptExcerpt(firstItem.prompt) })
      : t("galleryBatchViewAll", { count: batch.items.length });

  return (
    <article
      className="gallery-card gallery-batch-card"
      data-export-mode={selection.exportMode}
      data-selected={allSelected}
      data-testid="gallery-batch-card"
    >
      <div className="gallery-batch-card__media" data-count={visibleItems.length}>
        {visibleItems.map((item, index) => {
          const selected = selection.selectedOutputIds.has(item.outputId);
          const excerpt = promptExcerpt(item.prompt);
          const label = perItemSelection
            ? selected
              ? t("galleryActionDeselectExport", { excerpt })
              : t("galleryActionSelectExport", { excerpt })
            : t("galleryActionOpenImage", { excerpt });
          return (
            <button
              aria-label={label}
              aria-pressed={perItemSelection ? selected : undefined}
              className="gallery-batch-card__thumb"
              data-selected={perItemSelection ? selected : undefined}
              key={item.outputId}
              style={{ zIndex: visibleItems.length - index }}
              title={label}
              type="button"
              onClick={() => {
                if (perItemSelection) {
                  selection.onToggleSelected(item);
                  return;
                }
                onOpenItem(item);
              }}
            >
              <img
                alt={item.prompt}
                decoding="async"
                height={item.asset.height}
                loading="lazy"
                src={assetPreviewUrl(item.asset.id, 256)}
                width={item.asset.width}
              />
              {perItemSelection ? (
                <span className="gallery-batch-card__thumb-select" aria-hidden="true">
                  {selected ? <Check className="size-3" /> : null}
                </span>
              ) : null}
            </button>
          );
        })}
        {hiddenCount > 0 ? (
          <button
            aria-label={t("galleryBatchViewAll", { count: batch.items.length })}
            className="gallery-batch-card__more"
            type="button"
            onClick={onOpenBatch}
          >
            +{hiddenCount}
          </button>
        ) : null}
        {selection.exportMode ? (
          <button
            aria-label={allSelected ? t("galleryBatchDeselect") : t("galleryBatchSelect")}
            aria-pressed={allSelected}
            className="gallery-select-toggle"
            data-partial={someSelected && !allSelected}
            data-selected={allSelected}
            type="button"
            onClick={onSelectBatch}
          >
            <span className="gallery-select-toggle__box" aria-hidden="true">
              {allSelected ? (
                <Check className="size-3.5" />
              ) : someSelected ? (
                <span className="gallery-batch-card__partial" />
              ) : null}
            </span>
          </button>
        ) : null}
      </div>

      <div className="gallery-card__body">
        <GalleryTags item={firstItem} compact />
        {firstItem.title ? <p className="gallery-item-title">{firstItem.title}</p> : null}
        <CollapsiblePrompt
          expanded={expanded}
          label={batch.items.length === 1 ? t("galleryPromptLabel") : t("galleryBatchPromptLabel")}
          lines={2}
          text={firstItem.prompt}
          onToggle={onTogglePrompt}
        />
        <div className="gallery-batch-card__footer">
          <button
            aria-label={openBatchLabel}
            className="gallery-batch__count gallery-batch__count-button"
            title={openBatchLabel}
            type="button"
            onClick={onOpenBatch}
          >
            {t("galleryBatchCount", { count: batch.items.length })}
          </button>
          <div className="gallery-batch-card__actions">
            <button
              aria-pressed={allFavorite}
              className="gallery-icon-action"
              data-active={allFavorite}
              title={allFavorite ? t("galleryUnfavorite") : t("galleryFavorite")}
              type="button"
              onClick={onToggleFavorite}
            >
              <Star className="size-4" aria-hidden="true" fill={allFavorite ? "currentColor" : "none"} />
            </button>
            <button
              className="secondary-action gallery-batch-card__delete"
              data-testid="gallery-batch-delete"
              disabled={deleting}
              type="button"
              onClick={onDeleteBatch}
            >
              {deleting ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />}
              {t("galleryBatchDelete")}
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}

function GalleryBatchDialog({
  batch,
  onClose,
  onOpenItem,
  onToggleAll,
  selection
}: {
  batch: GalleryBatchGroup;
  onClose: () => void;
  onOpenItem: (item: GalleryImageItem) => void;
  onToggleAll: () => void;
  selection: GallerySelectionHandlers;
}) {
  const { t } = useI18n();
  const allSelected = batch.items.every((item) => selection.selectedOutputIds.has(item.outputId));

  return (
    <div className="gallery-modal-backdrop app-modal-backdrop" data-testid="gallery-batch-dialog" role="presentation" onClick={onClose}>
      <div
        aria-modal="true"
        className="gallery-modal app-modal-surface gallery-batch-dialog"
        role="dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="gallery-modal__header">
          <div className="gallery-modal__title">
            <p>{t("galleryBatchDialogEyebrow")}</p>
            <h2>{t("galleryBatchDialogTitle", { count: batch.items.length })}</h2>
          </div>
          <button aria-label={t("commonClose")} className="gallery-icon-action gallery-modal__close" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>
        <div className="gallery-batch-dialog__grid">
          {batch.items.map((item) => (
            <article className="gallery-batch-dialog__item" data-selected={selection.selectedOutputIds.has(item.outputId)} key={item.outputId}>
              <div className="gallery-batch-dialog__media">
                <GallerySelectToggle
                  item={item}
                  selected={selection.selectedOutputIds.has(item.outputId)}
                  onToggle={selection.onToggleSelected}
                />
                <button
                  aria-label={t("galleryActionOpenImage", { excerpt: promptExcerpt(item.prompt) })}
                  className="gallery-batch-dialog__thumb"
                  type="button"
                  onClick={() => onOpenItem(item)}
                >
                  <img
                    alt={item.prompt}
                    decoding="async"
                    height={item.asset.height}
                    loading="lazy"
                    src={assetPreviewUrl(item.asset.id, 256)}
                    width={item.asset.width}
                  />
                </button>
              </div>
              {item.title ? <p className="gallery-item-title">{item.title}</p> : null}
            </article>
          ))}
        </div>
        <footer className="gallery-batch-dialog__actions">
          <button className="secondary-action h-9" type="button" onClick={onToggleAll}>
            {allSelected ? t("galleryBatchDeselect") : t("galleryBatchSelectAll")}
          </button>
          <button className="secondary-action h-9" type="button" onClick={onClose}>
            {t("commonClose")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function GalleryTrashBar({
  isDeleting,
  selectedCount,
  onClear,
  onDelete,
  onRestore,
  onSelectFiltered
}: {
  isDeleting: boolean;
  selectedCount: number;
  onClear: () => void;
  onDelete: () => void;
  onRestore: () => void;
  onSelectFiltered: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-export-bar" role="region" aria-label={t("galleryTrashBarLabel")}>
      <div className="gallery-export-bar__summary" aria-live="polite">
        <span className="gallery-export-bar__mark" aria-hidden="true">
          <Trash2 className="size-4" />
        </span>
        <strong>{t("galleryExportSelectedCount", { count: selectedCount })}</strong>
        <span>{t("galleryTrashBarHint")}</span>
      </div>
      <div className="gallery-export-bar__actions">
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0}
          type="button"
          onClick={onClear}
        >
          {t("galleryExportClear")}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          type="button"
          onClick={onSelectFiltered}
        >
          {t("galleryBatchSelectAllVisible")}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0}
          type="button"
          onClick={onRestore}
        >
          <ArchiveRestore className="size-4" aria-hidden="true" />
          {t("galleryRestoreSelected")}
        </button>
        <button
          className="danger-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0 || isDeleting}
          type="button"
          onClick={onDelete}
        >
          {isDeleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
          {t("galleryTrashPermanentDelete", { count: selectedCount })}
        </button>
      </div>
    </div>
  );
}

function GalleryTrashCard({
  deleting,
  item,
  onPermanentDelete,
  onRestore,
  selection
}: {
  deleting: boolean;
  item: GalleryImageItem;
  onPermanentDelete: () => void;
  onRestore: () => void;
  selection: GallerySelectionHandlers;
}) {
  const { formatDateTime, t } = useI18n();
  const selected = selection.selectedOutputIds.has(item.outputId);

  return (
    <article className="gallery-card gallery-card--trash" data-selected={selected} data-testid="gallery-trash-card">
      <div className="gallery-card__media">
        {selection.exportMode ? <GallerySelectToggle item={item} selected={selected} onToggle={selection.onToggleSelected} /> : null}
        <img
          alt={item.prompt}
          className="gallery-card__image"
          decoding="async"
          height={item.asset.height}
          loading="lazy"
          src={assetPreviewUrl(item.asset.id, 512)}
          width={item.asset.width}
        />
      </div>
      <div className="gallery-card__body">
        <GalleryTags item={item} compact />
        <p className="gallery-trash-card__prompt">{item.title || promptExcerpt(item.prompt)}</p>
        {item.deletedAt ? (
          <span className="gallery-time-tag">
            <Clock3 className="size-3.5" aria-hidden="true" />
            {formatCreatedTime(item.deletedAt, formatDateTime)}
          </span>
        ) : null}
        <div className="gallery-trash-card__actions">
          <button className="secondary-action h-9" disabled={deleting} type="button" onClick={onRestore}>
            <ArchiveRestore className="size-4" aria-hidden="true" />
            {t("galleryRestore")}
          </button>
          <button className="danger-action h-9" disabled={deleting} type="button" onClick={onPermanentDelete}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t("galleryTrashDeletePermanently")}
          </button>
        </div>
      </div>
    </article>
  );
}

function GalleryExportBar({
  filteredCount,
  filteredSelectedCount,
  isDeleting,
  isExporting,
  selectedCount,
  onClear,
  onDelete,
  onExport,
  onOrganize,
  onSelectFiltered
}: {
  filteredCount: number;
  filteredSelectedCount: number;
  isDeleting: boolean;
  isExporting: boolean;
  selectedCount: number;
  onClear: () => void;
  onDelete: () => void;
  onExport: () => void;
  onOrganize: () => void;
  onSelectFiltered: () => void;
}) {
  const { t } = useI18n();
  const allFilteredSelected = filteredCount > 0 && filteredSelectedCount === filteredCount;

  return (
    <div className="gallery-export-bar" role="region" aria-label={t("galleryExportBarLabel")}>
      <div className="gallery-export-bar__summary" aria-live="polite">
        <span className="gallery-export-bar__mark" aria-hidden="true">
          <Archive className="size-4" />
        </span>
        <strong>{t("galleryExportSelectedCount", { count: selectedCount })}</strong>
        <span>{t("galleryExportVisibleCount", { selected: filteredSelectedCount, total: filteredCount })}</span>
      </div>
      <div className="gallery-export-bar__actions">
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={filteredCount === 0 || allFilteredSelected || isExporting}
          type="button"
          onClick={onSelectFiltered}
        >
          {t("galleryExportSelectVisible", { count: filteredCount })}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0 || isExporting}
          type="button"
          onClick={onClear}
        >
          {t("galleryExportClear")}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0}
          type="button"
          onClick={onOrganize}
        >
          <Tag className="size-4" aria-hidden="true" />
          {t("galleryOrganizeSelected")}
        </button>
        <button
          className="danger-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0 || isExporting || isDeleting}
          type="button"
          onClick={onDelete}
        >
          {isDeleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
          {t("galleryBulkDelete", { count: selectedCount })}
        </button>
        <button
          className="gallery-export-bar__primary h-10"
          disabled={selectedCount === 0 || isExporting || isDeleting}
          type="button"
          onClick={onExport}
        >
          {isExporting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Archive className="size-4" aria-hidden="true" />}
          {t("galleryExportZip", { count: selectedCount })}
        </button>
      </div>
    </div>
  );
}

function GalleryCollectionsDialog({
  collections,
  onClose,
  onCreate,
  onDelete
}: {
  collections: GalleryCollection[];
  onClose: () => void;
  onCreate: (name: string) => Promise<unknown>;
  onDelete: (collectionId: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const { t } = useI18n();

  async function submit(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed || isCreating) {
      return;
    }
    setIsCreating(true);
    const created = await onCreate(trimmed);
    setIsCreating(false);
    if (created) {
      setName("");
    }
  }

  return (
    <div className="gallery-modal-backdrop app-modal-backdrop" data-testid="gallery-collections-dialog" role="presentation">
      <div aria-modal="true" className="gallery-confirm app-modal-surface gallery-collections-dialog" role="dialog">
        <header className="gallery-collections-dialog__header">
          <h2>{t("galleryCollectionsManage")}</h2>
          <button aria-label={t("commonClose")} className="gallery-icon-action" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>
        <div className="gallery-collections-dialog__create">
          <input
            data-testid="gallery-collection-name"
            maxLength={60}
            placeholder={t("galleryCollectionNamePlaceholder")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <button className="secondary-action h-9" disabled={!name.trim() || isCreating} type="button" onClick={() => void submit()}>
            {isCreating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <FolderPlus className="size-4" aria-hidden="true" />}
            {t("galleryCollectionCreate")}
          </button>
        </div>
        <div className="gallery-collections-dialog__list">
          {collections.length === 0 ? (
            <p className="gallery-collections-dialog__empty">{t("galleryCollectionsEmpty")}</p>
          ) : (
            collections.map((collection) => (
              <div className="gallery-collections-dialog__item" key={collection.id}>
                <span>{collection.name}</span>
                <span>{t("galleryCollectionItemCount", { count: collection.itemCount })}</span>
                <button
                  aria-label={t("galleryCollectionDelete")}
                  className="gallery-icon-action gallery-icon-action--danger"
                  type="button"
                  onClick={() => void onDelete(collection.id)}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function GalleryBatchOrganizeDialog({
  collections,
  count,
  onApply,
  onClose
}: {
  collections: GalleryCollection[];
  count: number;
  onApply: (update: { favorite?: boolean; addTags?: string[]; collectionId?: string; collectionAction?: "add" | "remove" }) => void;
  onClose: () => void;
}) {
  const [favoriteMode, setFavoriteMode] = useState<"unchanged" | "favorite" | "unfavorite">("unchanged");
  const [tagsInput, setTagsInput] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const [collectionAction, setCollectionAction] = useState<"add" | "remove">("add");
  const { t } = useI18n();

  function apply(): void {
    const addTags = tagsInput.split(/[,，]/u).map((tag) => tag.trim()).filter(Boolean);
    onApply({
      ...(favoriteMode === "unchanged" ? {} : { favorite: favoriteMode === "favorite" }),
      ...(addTags.length > 0 ? { addTags } : {}),
      ...(collectionId ? { collectionId, collectionAction } : {})
    });
  }

  return (
    <div className="gallery-modal-backdrop app-modal-backdrop" data-testid="gallery-batch-organize-dialog" role="presentation">
      <div aria-modal="true" className="gallery-confirm app-modal-surface gallery-organize-dialog" role="dialog">
        <header className="gallery-organize-dialog__header">
          <h2>{t("galleryOrganizeSelectedTitle", { count })}</h2>
          <button aria-label={t("commonClose")} className="gallery-icon-action" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>
        <div className="gallery-organize-dialog__body">
          <label className="gallery-meta-field">
            <span>{t("galleryFavorite")}</span>
            <select value={favoriteMode} onChange={(event) => setFavoriteMode(event.target.value as typeof favoriteMode)}>
              <option value="unchanged">{t("galleryBatchFavoriteUnchanged")}</option>
              <option value="favorite">{t("galleryFavorite")}</option>
              <option value="unfavorite">{t("galleryUnfavorite")}</option>
            </select>
          </label>
          <label className="gallery-meta-field">
            <span>{t("galleryMetaTagsLabel")}</span>
            <input
              data-testid="gallery-batch-tags"
              placeholder={t("galleryMetaTagsPlaceholder")}
              value={tagsInput}
              onChange={(event) => setTagsInput(event.target.value)}
            />
          </label>
          {collections.length > 0 ? (
            <div className="gallery-organize-dialog__collection">
              <label className="gallery-meta-field">
                <span>{t("galleryCollectionsLabel")}</span>
                <select value={collectionId} onChange={(event) => setCollectionId(event.target.value)}>
                  <option value="">{t("galleryBatchCollectionUnchanged")}</option>
                  {collections.map((collection) => (
                    <option key={collection.id} value={collection.id}>
                      {collection.name}
                    </option>
                  ))}
                </select>
              </label>
              {collectionId ? (
                <select value={collectionAction} onChange={(event) => setCollectionAction(event.target.value as "add" | "remove")}>
                  <option value="add">{t("galleryBatchCollectionAdd")}</option>
                  <option value="remove">{t("galleryBatchCollectionRemove")}</option>
                </select>
              ) : null}
            </div>
          ) : null}
        </div>
        <footer className="gallery-organize-dialog__actions">
          <button className="secondary-action h-10" type="button" onClick={onClose}>
            {t("commonCancel")}
          </button>
          <button className="secondary-action h-10" data-testid="gallery-batch-organize-apply" type="button" onClick={apply}>
            <Check className="size-4" aria-hidden="true" />
            {t("galleryBatchApply")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function FeaturedGalleryItem({
  copied,
  deleting,
  expanded,
  item,
  onCopy,
  onDelete,
  onDownload,
  onOpen,
  onReuse,
  onToggleFavorite,
  onTogglePrompt,
  selection
}: {
  copied: boolean;
  deleting: boolean;
  expanded: boolean;
  item: GalleryImageItem;
  onOpen: (item: GalleryImageItem) => void;
  onTogglePrompt: (outputId: string) => void;
  selection: GallerySelectionHandlers;
} & GalleryActionHandlers) {
  const { formatDateTime, t } = useI18n();
  const selected = selection.selectedOutputIds.has(item.outputId);

  return (
    <article className="gallery-feature" data-export-mode={selection.exportMode} data-selected={selected} data-testid="gallery-feature">
      <div className="gallery-feature__media">
        {selection.exportMode ? <GallerySelectToggle item={item} selected={selected} onToggle={selection.onToggleSelected} /> : null}
        <button
          aria-label={t("galleryActionOpenLatest", { excerpt: promptExcerpt(item.prompt) })}
          className="gallery-feature__image-button"
          type="button"
          onClick={() => onOpen(item)}
        >
          <img
            alt={item.prompt}
            className="gallery-feature__image"
            decoding="async"
            height={item.asset.height}
            src={assetPreviewUrl(item.asset.id, 1024)}
            width={item.asset.width}
          />
          <span className="gallery-feature__badge">{t("galleryBadgeLatest")}</span>
          <span className="gallery-card__zoom">
            <Maximize2 className="size-4" aria-hidden="true" />
          </span>
        </button>
      </div>

      <div className="gallery-feature__body">
        <GalleryTags item={item} />
        {item.title ? <p className="gallery-item-title">{item.title}</p> : null}
        <div className="gallery-feature__prompt-panel">
          <CollapsiblePrompt
            expanded={expanded}
            label={t("galleryPromptLabel")}
            lines={4}
            text={item.prompt}
            onToggle={() => onTogglePrompt(item.outputId)}
          />
        </div>
        <div className="gallery-feature__footer">
          <div className="gallery-feature__meta">
            <span>
              <Clock3 className="size-3.5" aria-hidden="true" />
              {formatCreatedTime(item.createdAt, formatDateTime)}
            </span>
            <span>{item.outputFormat.toUpperCase()}</span>
            <span>{t("qualityLabel", { quality: item.quality })}</span>
          </div>
          <GalleryIconActions
            copied={copied}
            deleting={deleting}
            item={item}
            onCopy={onCopy}
            onDelete={onDelete}
            onDownload={onDownload}
            onReuse={onReuse}
            onToggleFavorite={onToggleFavorite}
          />
        </div>
      </div>
    </article>
  );
}

function GalleryCard({
  copied,
  deleting,
  expanded,
  item,
  onCopy,
  onDelete,
  onDownload,
  onOpen,
  onReuse,
  onToggleFavorite,
  onTogglePrompt,
  selection
}: {
  copied: boolean;
  deleting: boolean;
  expanded: boolean;
  item: GalleryImageItem;
  onOpen: (item: GalleryImageItem) => void;
  onTogglePrompt: (outputId: string) => void;
  selection: GallerySelectionHandlers;
} & GalleryActionHandlers) {
  const { formatDateTime, t } = useI18n();
  const selected = selection.selectedOutputIds.has(item.outputId);

  return (
    <article className="gallery-card" data-export-mode={selection.exportMode} data-selected={selected} data-testid="gallery-card">
      <div className="gallery-card__media">
        {selection.exportMode ? <GallerySelectToggle item={item} selected={selected} onToggle={selection.onToggleSelected} /> : null}
        <button
          aria-label={t("galleryActionOpenImage", { excerpt: promptExcerpt(item.prompt) })}
          className="gallery-card__image-button"
          type="button"
          onClick={() => onOpen(item)}
        >
          <img
            alt={item.prompt}
            className="gallery-card__image"
            decoding="async"
            height={item.asset.height}
            loading="lazy"
            src={assetPreviewUrl(item.asset.id, 512)}
            width={item.asset.width}
          />
          <span className="gallery-card__zoom">
            <Maximize2 className="size-4" aria-hidden="true" />
          </span>
        </button>
      </div>

      <div className="gallery-card__body">
        <GalleryTags item={item} compact />
        {item.title ? <p className="gallery-item-title">{item.title}</p> : null}
        <CollapsiblePrompt
          expanded={expanded}
          label={t("galleryPromptLabel")}
          lines={2}
          text={item.prompt}
          onToggle={() => onTogglePrompt(item.outputId)}
        />
        <div className="gallery-card__footer">
          <span
            className="gallery-time-tag gallery-time-tag--stacked"
            title={formatCreatedTime(item.createdAt, formatDateTime)}
          >
            <span className="gallery-time-tag__stack">
              <span>{formatCardDateWithYear(item.createdAt, formatDateTime)}</span>
              <span>
                {formatDateTime(item.createdAt, {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                  hour12: false
                })}
              </span>
            </span>
          </span>
          <GalleryIconActions
            copied={copied}
            deleting={deleting}
            item={item}
            onCopy={onCopy}
            onDelete={onDelete}
            onDownload={onDownload}
            onReuse={onReuse}
            onToggleFavorite={onToggleFavorite}
          />
        </div>
      </div>
    </article>
  );
}

function GallerySelectToggle({
  item,
  selected,
  onToggle
}: {
  item: GalleryImageItem;
  selected: boolean;
  onToggle: (item: GalleryImageItem) => void;
}) {
  const { t } = useI18n();
  const excerpt = promptExcerpt(item.prompt);
  const label = selected ? t("galleryActionDeselectExport", { excerpt }) : t("galleryActionSelectExport", { excerpt });

  return (
    <button
      aria-label={label}
      aria-pressed={selected}
      className="gallery-select-toggle"
      data-selected={selected}
      title={label}
      type="button"
      onClick={() => onToggle(item)}
    >
      <span className="gallery-select-toggle__box" aria-hidden="true">
        {selected ? <Check className="size-3.5" /> : null}
      </span>
    </button>
  );
}

function GalleryIconActions({
  copied,
  deleting,
  item,
  onCopy,
  onDelete,
  onDownload,
  onReuse,
  onToggleFavorite
}: {
  copied: boolean;
  deleting: boolean;
  item: GalleryImageItem;
} & GalleryActionHandlers) {
  const { t } = useI18n();
  const excerpt = promptExcerpt(item.prompt);

  return (
    <div className="gallery-card__actions">
      <button
        aria-label={item.favorite ? t("galleryActionUnfavorite", { excerpt }) : t("galleryActionFavorite", { excerpt })}
        aria-pressed={item.favorite}
        className="gallery-icon-action"
        data-active={item.favorite}
        title={item.favorite ? t("galleryUnfavorite") : t("galleryFavorite")}
        type="button"
        onClick={() => onToggleFavorite(item)}
      >
        <Star className="size-4" aria-hidden="true" fill={item.favorite ? "currentColor" : "none"} />
      </button>
      <button
        aria-label={copied ? t("galleryCopiedPrompt") : t("galleryActionCopyPrompt", { excerpt })}
        className="gallery-icon-action"
        data-copied={copied}
        title={copied ? t("galleryCopiedPrompt") : t("galleryPromptLabel")}
        type="button"
        onClick={() => onCopy(item)}
      >
        <span className="gallery-icon-action__icon-stack" aria-hidden="true">
          <Copy className="gallery-icon-action__icon gallery-icon-action__icon--copy size-4" />
          <CheckCircle2 className="gallery-icon-action__icon gallery-icon-action__icon--check size-4" />
        </span>
      </button>
      <button
        aria-label={t("galleryActionDownloadImage", { excerpt })}
        className="gallery-icon-action"
        title={t("galleryDownloadOriginal")}
        type="button"
        onClick={() => onDownload(item)}
      >
        <Download className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={t("galleryActionReusePrompt", { excerpt })}
        className="gallery-icon-action"
        title={t("galleryReuseToCanvas")}
        type="button"
        onClick={() => onReuse(item)}
      >
        <RotateCcw className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={t("galleryActionDeleteImage", { excerpt })}
        className="gallery-icon-action gallery-icon-action--danger"
        disabled={deleting}
        title={t("galleryRemovedTitle")}
        type="button"
        onClick={() => onDelete(item)}
      >
        {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );
}

function GalleryTags({ item, compact = false }: { item: GalleryImageItem; compact?: boolean }) {
  const { t } = useI18n();
  const styleLabel = styleTagLabel(item.presetId, t);
  const sizeLabel = sizeTagLabel(item, t);

  return (
    <div className="gallery-tags" data-compact={compact}>
      <span className="gallery-tag gallery-tag--mode">{t("galleryModeLabel", { mode: item.mode })}</span>
      {item.tags.map((tag) => (
        <span className="gallery-tag gallery-tag--user" key={tag}>
          <Tag className="size-3.5" aria-hidden="true" />
          {tag}
        </span>
      ))}
      {item.maskUsed ? <span className="gallery-tag gallery-tag--style">{t("generationMaskUsedBadge")}</span> : null}
      {styleLabel ? (
        <span className="gallery-tag gallery-tag--style">
          <Palette className="size-3.5" aria-hidden="true" />
          {styleLabel}
        </span>
      ) : null}
      <span className="gallery-tag gallery-tag--size">
        <Ruler className="size-3.5" aria-hidden="true" />
        {sizeLabel}
      </span>
    </div>
  );
}

function CollapsiblePrompt({
  expanded,
  label,
  lines,
  text,
  onToggle
}: {
  expanded: boolean;
  label: string;
  lines: 2 | 4 | 8;
  text: string;
  onToggle: () => void;
}) {
  const { t } = useI18n();

  return (
    <section className="gallery-prompt-block">
      <div className="gallery-prompt-heading">
        <h3 className="gallery-prompt-label">{label}</h3>
        <button
          aria-expanded={expanded}
          className="gallery-prompt-toggle"
          data-expanded={expanded}
          type="button"
          onClick={onToggle}
        >
          {expanded ? t("galleryToggleCollapse") : t("galleryToggleExpand")}
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="gallery-prompt-text" data-expanded={expanded} data-lines={lines}>
        {text}
      </p>
    </section>
  );
}

function GalleryDetailDialog({
  canGoNext,
  canGoPrevious,
  collections,
  copied,
  deleting,
  item,
  metaSaving,
  onClose,
  onCopy,
  onDelete,
  onDownload,
  onNext,
  onPrevious,
  onReuse,
  onSaveMeta,
  position,
  total
}: {
  canGoNext: boolean;
  canGoPrevious: boolean;
  collections: GalleryCollection[];
  copied: boolean;
  deleting: boolean;
  item: GalleryImageItem;
  metaSaving: boolean;
  onClose: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onDownload: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onReuse: () => void;
  onSaveMeta: (update: UpdateGalleryItemMetaRequest) => void;
  position: number;
  total: number;
}) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [draftTitle, setDraftTitle] = useState(item.title ?? "");
  const [draftNotes, setDraftNotes] = useState(item.notes ?? "");
  const [draftTags, setDraftTags] = useState(item.tags.join(", "));
  const [draftFavorite, setDraftFavorite] = useState(item.favorite);
  const [draftCollectionIds, setDraftCollectionIds] = useState<string[]>(item.collectionIds);
  const { formatDateTime, t } = useI18n();

  useEffect(() => {
    setPromptExpanded(false);
    setDraftTitle(item.title ?? "");
    setDraftNotes(item.notes ?? "");
    setDraftTags(item.tags.join(", "));
    setDraftFavorite(item.favorite);
    setDraftCollectionIds(item.collectionIds);
  }, [item]);

  const draftTagList = draftTags
    .split(/[,，]/u)
    .map((tag) => tag.trim())
    .filter(Boolean);

  function toggleDraftCollection(collectionId: string): void {
    setDraftCollectionIds((current) =>
      current.includes(collectionId)
        ? current.filter((id) => id !== collectionId)
        : [...current, collectionId]
    );
  }

  return (
    <div className="gallery-modal-backdrop app-modal-backdrop" data-testid="gallery-detail" role="presentation">
      <div aria-labelledby="gallery-detail-title" aria-modal="true" className="gallery-modal app-modal-surface" role="dialog">
        <header className="gallery-modal__header">
          <div className="gallery-modal__title">
            <p>{t("galleryDetailEyebrow")}</p>
            <h2 id="gallery-detail-title">{item.title || t("galleryDetailTitle")}</h2>
            <GalleryTags item={item} />
          </div>
          <button aria-label={t("commonClose")} className="gallery-icon-action gallery-modal__close" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="gallery-modal__body">
          <div className="gallery-modal__media">
            {total > 1 ? (
              <>
                <button
                  aria-label={t("galleryPreviousImage")}
                  className="gallery-modal__nav gallery-modal__nav--previous"
                  disabled={!canGoPrevious}
                  title={t("galleryKeyboardHint")}
                  type="button"
                  onClick={onPrevious}
                >
                  <ChevronLeft className="size-5" aria-hidden="true" />
                </button>
                <button
                  aria-label={t("galleryNextImage")}
                  className="gallery-modal__nav gallery-modal__nav--next"
                  disabled={!canGoNext}
                  title={t("galleryKeyboardHint")}
                  type="button"
                  onClick={onNext}
                >
                  <ChevronRight className="size-5" aria-hidden="true" />
                </button>
                <span
                  className="gallery-modal__nav-counter"
                  title={t("galleryKeyboardHint")}
                >
                  {t("galleryImageCounter", { current: position, total })}
                </span>
              </>
            ) : null}
            <img
              alt={item.prompt}
              className="gallery-modal__image"
              height={item.asset.height}
              src={item.asset.url}
              width={item.asset.width}
            />
          </div>

          <aside className="gallery-modal__copy">
            <div className="gallery-modal__meta">
              <span>
              <Clock3 className="size-3.5" aria-hidden="true" />
                {formatCreatedTime(item.createdAt, formatDateTime)}
              </span>
              <span>{item.outputFormat.toUpperCase()}</span>
              <span>{t("qualityLabel", { quality: item.quality })}</span>
            </div>
            <CollapsiblePrompt
              expanded={promptExpanded}
              label={t("galleryPromptLabel")}
              lines={8}
              text={item.prompt}
              onToggle={() => setPromptExpanded((current) => !current)}
            />
            <section className="gallery-meta-editor" data-testid="gallery-meta-editor">
              <h3>{t("galleryMetaTitle")}</h3>
              <label className="gallery-meta-field">
                <span>{t("galleryMetaTitleLabel")}</span>
                <input
                  data-testid="gallery-meta-title"
                  maxLength={160}
                  placeholder={promptExcerpt(item.prompt)}
                  value={draftTitle}
                  onChange={(event) => setDraftTitle(event.target.value)}
                />
              </label>
              <label className="gallery-meta-field">
                <span>{t("galleryMetaNotesLabel")}</span>
                <textarea
                  data-testid="gallery-meta-notes"
                  maxLength={4000}
                  rows={3}
                  value={draftNotes}
                  onChange={(event) => setDraftNotes(event.target.value)}
                />
              </label>
              <label className="gallery-meta-field">
                <span>{t("galleryMetaTagsLabel")}</span>
                <input
                  data-testid="gallery-meta-tags"
                  placeholder={t("galleryMetaTagsPlaceholder")}
                  value={draftTags}
                  onChange={(event) => setDraftTags(event.target.value)}
                />
              </label>
              <label className="gallery-meta-check">
                <input
                  checked={draftFavorite}
                  data-testid="gallery-meta-favorite"
                  type="checkbox"
                  onChange={(event) => setDraftFavorite(event.target.checked)}
                />
                <span>{t("galleryFavorite")}</span>
              </label>
              {collections.length > 0 ? (
                <div className="gallery-meta-collections">
                  <span>{t("galleryCollectionsLabel")}</span>
                  <div>
                    {collections.map((collection) => (
                      <label className="gallery-meta-check" key={collection.id}>
                        <input
                          checked={draftCollectionIds.includes(collection.id)}
                          type="checkbox"
                          onChange={() => toggleDraftCollection(collection.id)}
                        />
                        <span>{collection.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}
              <button
                className="secondary-action h-9"
                data-testid="gallery-meta-save"
                disabled={metaSaving}
                type="button"
                onClick={() =>
                  onSaveMeta({
                    title: draftTitle.trim() || null,
                    notes: draftNotes.trim() || null,
                    favorite: draftFavorite,
                    tags: draftTagList,
                    collectionIds: draftCollectionIds
                  })
                }
              >
                {metaSaving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                {t("galleryMetaSave")}
              </button>
            </section>
          </aside>
        </div>

        <footer className="gallery-modal__actions">
          <button
            aria-label={copied ? t("galleryCopiedPrompt") : t("commonCopy")}
            className="secondary-action gallery-copy-action h-10"
            data-copied={copied}
            title={copied ? t("galleryCopiedPrompt") : t("commonCopy")}
            type="button"
            onClick={onCopy}
          >
            <span className="gallery-icon-action__icon-stack" aria-hidden="true">
              <Copy className="gallery-icon-action__icon gallery-icon-action__icon--copy size-4" />
              <CheckCircle2 className="gallery-icon-action__icon gallery-icon-action__icon--check size-4" />
            </span>
            {t("commonCopy")}
          </button>
          <button className="secondary-action h-10" type="button" onClick={onDownload}>
            <Download className="size-4" aria-hidden="true" />
            {t("commonDownload")}
          </button>
          <button className="secondary-action h-10" type="button" onClick={onReuse}>
            <RotateCcw className="size-4" aria-hidden="true" />
            {t("commonReuse")}
          </button>
          <button className="secondary-action h-10 text-red-700 hover:text-red-800" disabled={deleting} type="button" onClick={onDelete}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {item.deletedAt ? t("galleryTrashDeletePermanently") : t("commonRemove")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function DeleteGalleryDialog({
  deleting,
  item,
  permanent,
  onCancel,
  onConfirm
}: {
  deleting: boolean;
  item: GalleryImageItem;
  permanent: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-confirm-backdrop app-modal-backdrop" data-testid="gallery-delete-dialog" role="presentation">
      <div
        aria-describedby="gallery-delete-description"
        aria-labelledby="gallery-delete-title"
        aria-modal="true"
        className="gallery-confirm app-modal-surface"
        role="dialog"
      >
        <div className="gallery-confirm__icon">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="gallery-confirm__copy">
          <h2 id="gallery-delete-title">
            {permanent ? t("galleryConfirmPermanentDeleteTitle") : t("galleryConfirmDeleteTitle")}
          </h2>
          <p id="gallery-delete-description">
            {t(permanent ? "galleryConfirmPermanentDeleteBody" : "galleryConfirmDeleteBody", {
              excerpt: promptExcerpt(item.prompt)
            })}
          </p>
        </div>
        <div className="gallery-confirm__actions">
          <button className="secondary-action h-10" disabled={deleting} type="button" onClick={onCancel}>
            {t("commonCancel")}
          </button>
          <button className="danger-action h-10" disabled={deleting} type="button" onClick={onConfirm}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t(permanent ? "galleryConfirmPermanentRemove" : "galleryConfirmRemove")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DeleteGallerySelectionDialog({
  count,
  deleting,
  permanent,
  onCancel,
  onConfirm
}: {
  count: number;
  deleting: boolean;
  permanent: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-confirm-backdrop app-modal-backdrop" data-testid="gallery-bulk-delete-dialog" role="presentation">
      <div
        aria-describedby="gallery-bulk-delete-description"
        aria-labelledby="gallery-bulk-delete-title"
        aria-modal="true"
        className="gallery-confirm app-modal-surface"
        role="dialog"
      >
        <div className="gallery-confirm__icon">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="gallery-confirm__copy">
          <h2 id="gallery-bulk-delete-title">
            {t(permanent ? "galleryConfirmBulkPermanentTitle" : "galleryConfirmBulkDeleteTitle", { count })}
          </h2>
          <p id="gallery-bulk-delete-description">
            {t(permanent ? "galleryConfirmBulkPermanentBody" : "galleryConfirmBulkDeleteBody", { count })}
          </p>
        </div>
        <div className="gallery-confirm__actions">
          <button className="secondary-action h-10" disabled={deleting} type="button" onClick={onCancel}>
            {t("commonCancel")}
          </button>
          <button className="danger-action h-10" disabled={deleting || count === 0} type="button" onClick={onConfirm}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t(permanent ? "galleryConfirmBulkPermanentRemove" : "galleryConfirmBulkRemove", { count })}
          </button>
        </div>
      </div>
    </div>
  );
}

function EmptyGalleryTrashDialog({
  count,
  emptying,
  onCancel,
  onConfirm
}: {
  count: number;
  emptying: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-confirm-backdrop app-modal-backdrop" data-testid="gallery-empty-trash-dialog" role="presentation">
      <div aria-modal="true" className="gallery-confirm app-modal-surface" role="dialog">
        <div className="gallery-confirm__icon">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="gallery-confirm__copy">
          <h2>{t("galleryTrashEmptyTitle")}</h2>
          <p>{t("galleryTrashEmptyBody", { count })}</p>
        </div>
        <div className="gallery-confirm__actions">
          <button className="secondary-action h-10" disabled={emptying} type="button" onClick={onCancel}>
            {t("commonCancel")}
          </button>
          <button className="danger-action h-10" disabled={emptying || count === 0} type="button" onClick={onConfirm}>
            {emptying ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t("galleryTrashEmptyConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}

function styleTagLabel(presetId: string, t: Translate): string {
  if (presetId === "none") {
    return "";
  }

  const preset = STYLE_PRESETS.find((item) => item.id === presetId);
  return preset ? t("stylePresetLabel", { presetId: preset.id, fallback: preset.label }) : "";
}

function sizeTagLabel(item: GalleryImageItem, t: Translate): string {
  const preset = SIZE_PRESETS.find((sizePreset) => sizePreset.width === item.size.width && sizePreset.height === item.size.height);
  const presetLabel = preset ? t("sizePresetLabel", { presetId: preset.id, fallback: preset.label }) : t("customSize");
  return `${presetLabel} · ${item.size.width} x ${item.size.height}`;
}

function promptExcerpt(promptValue: string): string {
  const compact = promptValue.replace(/\s+/gu, " ").trim();
  return compact.length > 48 ? `${compact.slice(0, 48)}...` : compact;
}

function formatCreatedTime(
  value: string,
  formatDateTime: (value: string, options?: Intl.DateTimeFormatOptions) => string
): string {
  return formatDateTime(value, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

function formatCardDateWithYear(
  value: string,
  formatDateTime: (value: string, options?: Intl.DateTimeFormatOptions) => string
): string {
  const date = new Date(value);
  const monthDay = formatDateTime(value, { month: "2-digit", day: "2-digit" });
  if (Number.isNaN(date.getTime())) {
    return monthDay;
  }
  return `${monthDay}/${String(date.getFullYear()).slice(-2)}`;
}

function normalizeSearchText(value: string): string {
  return value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
}

async function readGalleryRequestError(response: Response): Promise<GalleryRequestError> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    return new GalleryRequestError(response.status, body.error?.code, body.error?.message);
  } catch {
    return new GalleryRequestError(response.status, undefined, undefined);
  }
}

function galleryErrorText(error: unknown, fallbackText: string, locale: Locale, t: Translate): string {
  if (error instanceof GalleryRequestError) {
    return localizedApiErrorMessage({
      code: error.code,
      fallbackMessage: error.serverMessage,
      fallbackText: t("galleryRequestFailed", { status: error.status }),
      locale,
      status: error.status
    });
  }

  return error instanceof Error ? error.message : fallbackText;
}

function contentDispositionFileName(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }

  const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(value);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return undefined;
    }
  }

  const quoted = /filename="([^"]+)"/iu.exec(value);
  if (quoted?.[1]) {
    return quoted[1];
  }

  const unquoted = /filename=([^;]+)/iu.exec(value);
  return unquoted?.[1]?.trim();
}

async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textArea = document.createElement("textarea");
  textArea.value = text;
  textArea.readOnly = true;
  textArea.style.position = "fixed";
  textArea.style.left = "-9999px";
  textArea.style.top = "0";
  document.body.append(textArea);
  textArea.select();

  try {
    const copied = document.execCommand("copy");
    if (!copied) {
      throw new Error("Copy command was not accepted.");
    }
  } finally {
    textArea.remove();
  }
}
