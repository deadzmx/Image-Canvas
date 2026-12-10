import type { TLEditorSnapshot, TLStoreSnapshot } from "tldraw";

const PROJECT_DRAFT_DB_NAME = "gpt-image-canvas-project-drafts";
const PROJECT_DRAFT_DB_VERSION = 1;
const PROJECT_DRAFT_STORE_NAME = "drafts";
const PROJECT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProjectDraftRecord {
  key: string;
  projectId: string;
  baseUpdatedAt: string | null;
  savedAt: number;
  snapshot: TLEditorSnapshot | TLStoreSnapshot;
}

let databasePromise: Promise<IDBDatabase | undefined> | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

export async function loadProjectDraft(projectId: string): Promise<ProjectDraftRecord | null> {
  const database = await openDraftDb();
  if (!database) {
    return null;
  }

  const record = await new Promise<ProjectDraftRecord | undefined>((resolve) => {
    try {
      const transaction = database.transaction(PROJECT_DRAFT_STORE_NAME, "readonly");
      const request = transaction.objectStore(PROJECT_DRAFT_STORE_NAME).get(projectDraftKey(projectId));
      request.onsuccess = () => {
        resolve(isProjectDraftRecord(request.result) ? request.result : undefined);
      };
      request.onerror = () => resolve(undefined);
      transaction.onerror = () => resolve(undefined);
      transaction.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });

  if (!record) {
    return null;
  }

  if (Date.now() - record.savedAt > PROJECT_DRAFT_TTL_MS || record.projectId !== projectId) {
    await removeProjectDraft(projectId, record.savedAt);
    return null;
  }

  return record;
}

export function saveProjectDraft(input: {
  projectId: string;
  snapshot: TLEditorSnapshot | TLStoreSnapshot;
  baseUpdatedAt: string | null;
  savedAt?: number;
}): Promise<boolean> {
  const savedAt = input.savedAt ?? Date.now();
  const record: ProjectDraftRecord = {
    key: projectDraftKey(input.projectId),
    projectId: input.projectId,
    baseUpdatedAt: input.baseUpdatedAt,
    savedAt,
    snapshot: input.snapshot
  };

  const operation = writeChain.then(() => writeProjectDraft(record));
  writeChain = operation.catch(() => undefined);
  return operation;
}

export function removeProjectDraft(projectId: string, notNewerThan?: number): Promise<void> {
  const operation = writeChain.then(() => deleteProjectDraftIfOlder(projectId, notNewerThan));
  writeChain = operation.catch(() => undefined);
  return operation;
}

async function writeProjectDraft(record: ProjectDraftRecord): Promise<boolean> {
  const database = await openDraftDb();
  if (!database) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    try {
      const transaction = database.transaction(PROJECT_DRAFT_STORE_NAME, "readwrite");
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => resolve(false);
      transaction.onabort = () => resolve(false);
      transaction.objectStore(PROJECT_DRAFT_STORE_NAME).put(record);
    } catch {
      resolve(false);
    }
  });
}

async function deleteProjectDraftIfOlder(projectId: string, notNewerThan: number | undefined): Promise<void> {
  const database = await openDraftDb();
  if (!database) {
    return;
  }

  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(PROJECT_DRAFT_STORE_NAME, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
      const store = transaction.objectStore(PROJECT_DRAFT_STORE_NAME);
      const request = store.get(projectDraftKey(projectId));
      request.onsuccess = () => {
        const existing = isProjectDraftRecord(request.result) ? request.result : undefined;
        if (notNewerThan !== undefined && existing && existing.savedAt > notNewerThan) {
          return;
        }
        store.delete(projectDraftKey(projectId));
      };
      request.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function openDraftDb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(undefined);
  }
  if (databasePromise) {
    return databasePromise;
  }

  databasePromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PROJECT_DRAFT_DB_NAME, PROJECT_DRAFT_DB_VERSION);
    } catch {
      databasePromise = null;
      resolve(undefined);
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(PROJECT_DRAFT_STORE_NAME)) {
        database.createObjectStore(PROJECT_DRAFT_STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      resolve(undefined);
    };
    request.onblocked = () => {
      databasePromise = null;
      resolve(undefined);
    };
  });

  return databasePromise;
}

function projectDraftKey(projectId: string): string {
  return `project:${projectId}`;
}

function isProjectDraftRecord(value: unknown): value is ProjectDraftRecord {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.key === "string" &&
    typeof value.projectId === "string" &&
    (value.baseUpdatedAt === null || typeof value.baseUpdatedAt === "string") &&
    typeof value.savedAt === "number" &&
    Number.isFinite(value.savedAt) &&
    isRecord(value.snapshot) &&
    (isRecord(value.snapshot.document) || isRecord(value.snapshot.store))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
