/**
 * TASK-209 — IndexedDB document catalog: the lightweight index half of the web
 * storage adapter.
 *
 * The catalog stores ONLY index metadata (docId, title, updatedAt,
 * schemaVersion, small thumbnail, meta). All heavy per-document bytes live in
 * OPFS (see opfsCore.ts) — the catalog is an index, never the source of truth.
 * If IndexedDB is unavailable or a write fails, document operations still work
 * through OPFS; callers treat catalog failures as best-effort (the facade logs
 * and degrades).
 */

import {
  WEB_STORAGE_DB_NAME,
  WEB_STORAGE_DB_VERSION,
  WEB_STORAGE_SCHEMA_VERSION,
  WEB_STORAGE_STORE_NAME,
  WebCatalogEntry,
  WebStorageError,
} from './types';

let dbPromise: Promise<IDBDatabase> | null = null;

export function isCatalogSupported(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openCatalogDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  if (!isCatalogSupported()) {
    return Promise.reject(
      new WebStorageError('UNSUPPORTED', 'IndexedDB is not available in this environment')
    );
  }
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(WEB_STORAGE_DB_NAME, WEB_STORAGE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WEB_STORAGE_STORE_NAME)) {
        db.createObjectStore(WEB_STORAGE_STORE_NAME, { keyPath: 'docId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(
        new WebStorageError(
          'INTERNAL',
          `catalog open failed: ${request.error?.message ?? 'unknown error'}`
        )
      );
    };
  });
  return dbPromise;
}

function runCatalogTx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openCatalogDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(WEB_STORAGE_STORE_NAME, mode);
        const store = tx.objectStore(WEB_STORAGE_STORE_NAME);
        const request = fn(store);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () =>
          reject(
            new WebStorageError(
              'INTERNAL',
              `catalog transaction aborted: ${tx.error?.message ?? 'unknown error'}`
            )
          );
      })
  );
}

/** Fire-and-forget variant: resolves once the transaction completes. */
function runCatalogTxFire<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<void> {
  return runCatalogTx(mode, fn).then(() => undefined);
}

export function putCatalogEntry(entry: WebCatalogEntry): Promise<void> {
  const normalized: WebCatalogEntry = {
    ...entry,
    schemaVersion: entry.schemaVersion || WEB_STORAGE_SCHEMA_VERSION,
    thumbnail: entry.thumbnail ?? null,
    meta: entry.meta ?? null,
  };
  return runCatalogTxFire('readwrite', (store) => store.put(normalized));
}

export function getCatalogEntry(docId: string): Promise<WebCatalogEntry | null> {
  return runCatalogTx<WebCatalogEntry | undefined>('readonly', (store) =>
    store.get(docId)
  ).then((entry) => entry ?? null);
}

/** All catalog entries, newest first. */
export async function listCatalogEntries(): Promise<WebCatalogEntry[]> {
  const entries = await runCatalogTx<WebCatalogEntry[]>('readonly', (store) =>
    store.getAll()
  );
  return (entries ?? [])
    .slice()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function deleteCatalogEntry(docId: string): Promise<void> {
  return runCatalogTxFire('readwrite', (store) => store.delete(docId));
}

export function clearCatalog(): Promise<void> {
  return runCatalogTxFire('readwrite', (store) => store.clear());
}

/** Test/SSR helper: drop the cached connection (e.g. after swapping the IDB fake). */
export function resetCatalogDbCache(): void {
  dbPromise = null;
}
