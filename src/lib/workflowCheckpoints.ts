// Stores optional compact JPEG screenshot checkpoints for Saved Workflows
// strictly in local browser IndexedDB (never uploaded as base64 into Firestore).

const DB_NAME = 'jarvis_workflow_checkpoints_v1';
const STORE_NAME = 'checkpoints';
const DB_VERSION = 1;

export interface StoredCheckpoint {
  key: string;
  workflowId: string;
  stepId: string;
  imageBase64: string;
  mimeType: string;
  width?: number;
  height?: number;
  updatedAt: number;
}

function makeKey(workflowId: string, stepId: string): string {
  return `${workflowId}::${stepId}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex('workflowId', 'workflowId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveWorkflowCheckpoints(
  workflowId: string,
  entries: Array<{
    stepId: string;
    imageBase64: string;
    mimeType?: string;
    width?: number;
    height?: number;
  }>
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const keepKeys = new Set<string>();
      const now = Date.now();
      for (const entry of entries.slice(0, 10)) {
        if (!entry.stepId || !entry.imageBase64) continue;
        // Guard against oversized blobs (> 600 KB base64)
        if (entry.imageBase64.length > 800_000) continue;
        const key = makeKey(workflowId, entry.stepId);
        keepKeys.add(key);
        const record: StoredCheckpoint = {
          key,
          workflowId,
          stepId: entry.stepId,
          imageBase64: entry.imageBase64,
          mimeType: entry.mimeType || 'image/jpeg',
          width: entry.width,
          height: entry.height,
          updatedAt: now,
        };
        store.put(record);
      }

      // Prune removed checkpoints belonging to this workflow
      const idx = store.index('workflowId');
      const cursorReq = idx.openCursor(IDBKeyRange.only(workflowId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const rec = cursor.value as StoredCheckpoint;
        if (!keepKeys.has(rec.key)) {
          cursor.delete();
        }
        cursor.continue();
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

export async function loadWorkflowCheckpoints(
  workflowId: string
): Promise<Record<string, { imageBase64: string; mimeType: string }>> {
  const db = await openDb();
  if (!db) return {};
  try {
    return await new Promise((resolve) => {
      const out: Record<string, { imageBase64: string; mimeType: string }> = {};
      const tx = db.transaction(STORE_NAME, 'readonly');
      const idx = tx.objectStore(STORE_NAME).index('workflowId');
      const req = idx.openCursor(IDBKeyRange.only(workflowId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const rec = cursor.value as StoredCheckpoint;
        if (rec.stepId && rec.imageBase64) {
          out[rec.stepId] = {
            imageBase64: rec.imageBase64,
            mimeType: rec.mimeType || 'image/jpeg',
          };
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => resolve(out);
    });
  } finally {
    db.close();
  }
}

export async function deleteWorkflowCheckpoints(workflowId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const idx = tx.objectStore(STORE_NAME).index('workflowId');
      const req = idx.openCursor(IDBKeyRange.only(workflowId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}
