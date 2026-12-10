import type { MaskEditorSaveResult } from "./MaskEditorDialog";
import type { SketchBoardSaveResult } from "./SketchBoardDialog";

const DRAFT_DB_NAME = "gpt-image-canvas-edit-drafts";
const DRAFT_DB_VERSION = 1;
const DRAFT_STORE_NAME = "drafts";
const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type EditDraftKind = "mask" | "markup";
type EditDraftResult = MaskEditorSaveResult | SketchBoardSaveResult;

interface EditDraftRecord {
  key: string;
  kind: EditDraftKind;
  assetId: string;
  result: EditDraftResult;
  updatedAt: number;
}

export interface LoadedEditDrafts {
  maskDrafts: Record<string, MaskEditorSaveResult>;
  markupDrafts: Record<string, SketchBoardSaveResult>;
}

function draftKey(kind: EditDraftKind, assetId: string): string {
  return `${kind}:${assetId}`;
}

function openDraftDb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(undefined);
  }

  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DRAFT_DB_NAME, DRAFT_DB_VERSION);
    } catch {
      resolve(undefined);
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(DRAFT_STORE_NAME)) {
        database.createObjectStore(DRAFT_STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
    request.onblocked = () => resolve(undefined);
  });
}

function readAllDrafts(database: IDBDatabase): Promise<EditDraftRecord[]> {
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(DRAFT_STORE_NAME, "readonly");
      const request = transaction.objectStore(DRAFT_STORE_NAME).getAll();
      request.onsuccess = () => {
        resolve(Array.isArray(request.result) ? (request.result as EditDraftRecord[]) : []);
      };
      request.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function deleteDraftKeys(database: IDBDatabase, keys: string[]): void {
  if (keys.length === 0) {
    return;
  }

  try {
    const transaction = database.transaction(DRAFT_STORE_NAME, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE_NAME);
    keys.forEach((key) => store.delete(key));
  } catch {
    // Pruning is best effort.
  }
}

export async function loadEditDrafts(validAssetIds?: ReadonlySet<string>): Promise<LoadedEditDrafts> {
  const database = await openDraftDb();
  const empty: LoadedEditDrafts = { maskDrafts: {}, markupDrafts: {} };
  if (!database) {
    return empty;
  }

  const records = await readAllDrafts(database);
  const staleKeys: string[] = [];
  const now = Date.now();
  const loaded: LoadedEditDrafts = { maskDrafts: {}, markupDrafts: {} };

  for (const record of records) {
    if (
      !record ||
      typeof record.key !== "string" ||
      typeof record.assetId !== "string" ||
      !record.result ||
      now - record.updatedAt > DRAFT_TTL_MS ||
      (validAssetIds && !validAssetIds.has(record.assetId))
    ) {
      if (record && typeof record.key === "string") {
        staleKeys.push(record.key);
      }
      continue;
    }

    if (record.kind === "mask") {
      loaded.maskDrafts[record.assetId] = record.result as MaskEditorSaveResult;
    } else if (record.kind === "markup") {
      loaded.markupDrafts[record.assetId] = record.result as SketchBoardSaveResult;
    }
  }

  deleteDraftKeys(database, staleKeys);
  database.close();
  return loaded;
}

export async function saveEditDraft(
  kind: EditDraftKind,
  assetId: string,
  result: EditDraftResult
): Promise<boolean> {
  const database = await openDraftDb();
  if (!database) {
    return false;
  }

  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(DRAFT_STORE_NAME, "readwrite");
      transaction.oncomplete = () => {
        database.close();
        resolve(true);
      };
      transaction.onerror = () => {
        database.close();
        resolve(false);
      };
      transaction.onabort = () => {
        database.close();
        resolve(false);
      };
      transaction.objectStore(DRAFT_STORE_NAME).put({
        key: draftKey(kind, assetId),
        kind,
        assetId,
        result,
        updatedAt: Date.now()
      } satisfies EditDraftRecord);
    } catch {
      database.close();
      resolve(false);
    }
  });
}

export async function removeEditDraft(kind: EditDraftKind, assetId: string): Promise<void> {
  const database = await openDraftDb();
  if (!database) {
    return;
  }

  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(DRAFT_STORE_NAME, "readwrite");
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
      transaction.onerror = () => {
        database.close();
        resolve();
      };
      transaction.onabort = () => {
        database.close();
        resolve();
      };
      transaction.objectStore(DRAFT_STORE_NAME).delete(draftKey(kind, assetId));
    } catch {
      database.close();
      resolve();
    }
  });
}
