/**
 * TASK-209 — web document storage facade: the adapter boundary.
 *
 * Native builds keep their `std::fs` paths (Tauri commands → ink-engine io);
 * the web build consumes THIS module. It composes:
 *   - `OpfsClientLike` (RPC to the dedicated OPFS worker) — heavy bytes;
 *   - the IndexedDB catalog — lightweight index only (best effort);
 *   - `navigator.storage.persist()/estimate()` — persistence + quota warnings;
 *   - INKW WAL framing (existing format) — append-only crash-safe entries.
 *
 * Constructible via `createWebDocumentStorage({ client })` for tests; the
 * `webDocumentStorage` singleton wires the real worker client.
 */

import {
  CheckpointResult,
  LoadedWebDocument,
  OPFS_DOC_META_FILE,
  OPFS_PDF_FILE,
  OPFS_STROKES_FILE,
  OPFS_THUMBNAIL_FILE,
  OPFS_TILES_DIR,
  OPFS_WAL_FILE,
  QUOTA_WARN_RATIO,
  StorageEstimateInfo,
  WebCatalogEntry,
  WebDocumentPayload,
  WebStorageError,
  WebStorageInitResult,
  WebStorageLockConflictError,
  WEB_STORAGE_SCHEMA_VERSION,
  parseManifestSeq,
  sanitizeRelPath,
  sanitizeStorageKey,
  snapshotFileName,
} from './types';
import { OpfsClientLike, getOpfsClient, isWebStorageRuntimeSupported } from './opfsClient';
import {
  WalFrame,
  formatWalFrame,
  parseWalFrames,
} from './walFormat';
import { decodeBundle, encodeBundle } from './bundleFormat';
import {
  deleteCatalogEntry,
  getCatalogEntry,
  isCatalogSupported,
  listCatalogEntries,
  putCatalogEntry,
} from './catalog';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface WebDocumentStorageDeps {
  client: OpfsClientLike;
}

export interface SaveDocumentOptions {
  /** Compact the WAL after the checkpoint (default false — explicit compaction). */
  truncateWal?: boolean;
}

function toBytes(value: unknown): Uint8Array {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return encoder.encode(JSON.stringify(value));
}

function isJsonParsable(bytes: Uint8Array): boolean {
  try {
    JSON.parse(decoder.decode(bytes));
    return true;
  } catch {
    return false;
  }
}

/** Force a tile key under the tiles/ directory with safe segments. */
function normalizeTileRelPath(key: string): string {
  let rel = key.replace(/^\.?\/*/, '');
  if (rel.startsWith(`${OPFS_TILES_DIR}/`)) {
    rel = rel.slice(OPFS_TILES_DIR.length + 1);
  }
  const safe = sanitizeRelPath(rel);
  if (!safe) {
    throw new WebStorageError('INTERNAL', `unsafe tile path: ${key}`);
  }
  return `${OPFS_TILES_DIR}/${safe}`;
}

interface NavigatorStorageApiLike {
  persist?: () => Promise<boolean>;
  estimate?: () => Promise<{ usage?: number; quota?: number }>;
}

function getNavigatorStorage(): NavigatorStorageApiLike | null {
  const nav = (globalThis as { navigator?: { storage?: NavigatorStorageApiLike } })
    .navigator;
  return nav?.storage ?? null;
}

export class WebDocumentStorage {
  private deps: WebDocumentStorageDeps;
  private persistenceRequested = false;

  constructor(deps: WebDocumentStorageDeps) {
    this.deps = deps;
  }

  // ---- capability / persistence / quota ----

  isSupported(): boolean {
    return isWebStorageRuntimeSupported();
  }

  /**
   * Request persistent storage (called on initialization and lazily on the
   * first write) and surface the quota estimate.
   */
  async init(): Promise<WebStorageInitResult> {
    const persisted = await this.requestPersistence();
    const estimate = await this.getEstimate();
    return { supported: this.isSupported(), persisted, estimate };
  }

  /** navigator.storage.persist() — idempotent, fire-safe. */
  async requestPersistence(): Promise<boolean> {
    if (this.persistenceRequested) return true;
    const storage = getNavigatorStorage();
    if (!storage || typeof storage.persist !== 'function') return false;
    this.persistenceRequested = true;
    try {
      return await storage.persist();
    } catch {
      return false;
    }
  }

  /** navigator.storage.estimate() with the quota-warning flag. */
  async getEstimate(): Promise<StorageEstimateInfo | null> {
    const storage = getNavigatorStorage();
    if (!storage || typeof storage.estimate !== 'function') return null;
    try {
      const est = await storage.estimate();
      const usage = est.usage ?? 0;
      const quota = est.quota ?? 0;
      return {
        usage,
        quota,
        warn: quota > 0 && usage / quota >= QUOTA_WARN_RATIO,
      };
    } catch {
      return null;
    }
  }

  // ---- catalog (best-effort index; OPFS bytes are the source of truth) ----

  async listDocuments(): Promise<WebCatalogEntry[]> {
    if (!isCatalogSupported()) return [];
    try {
      return await listCatalogEntries();
    } catch (err) {
      console.warn('[webStorage] catalog list failed:', err);
      return [];
    }
  }

  async getDocument(docId: string): Promise<WebCatalogEntry | null> {
    if (!isCatalogSupported()) return null;
    try {
      return await getCatalogEntry(docId);
    } catch (err) {
      console.warn('[webStorage] catalog get failed:', err);
      return null;
    }
  }

  private async safePutCatalogEntry(entry: WebCatalogEntry): Promise<void> {
    if (!isCatalogSupported()) return;
    try {
      await putCatalogEntry(entry);
    } catch (err) {
      console.warn('[webStorage] catalog put failed (OPFS bytes are safe):', err);
    }
  }

  private async safeDeleteCatalogEntry(docId: string): Promise<void> {
    if (!isCatalogSupported()) return;
    try {
      await deleteCatalogEntry(docId);
    } catch (err) {
      console.warn('[webStorage] catalog delete failed:', err);
    }
  }

  // ---- document save / load ----

  /**
   * Persist a document bundle: side data first (strokes/tiles/pdf/thumbnail),
   * then the atomic checkpoint (manifest file + pointer swap), then the
   * catalog index entry. Also fires the one-time persistence request.
   */
  async saveDocument(
    docId: string,
    payload: WebDocumentPayload,
    opts: SaveDocumentOptions = {}
  ): Promise<CheckpointResult> {
    void this.requestPersistence();
    const client = this.deps.client;
    const key = sanitizeStorageKey(docId);

    // Display metadata travels WITH the document (doc-meta.json) so raw bundle
    // export/import survives a cleared IndexedDB catalog.
    const existing = await this.getDocument(key);
    const resolvedTitle = payload.title ?? existing?.title ?? key;
    const resolvedMeta = payload.meta ?? existing?.meta ?? null;

    // 1. Side data — durable BEFORE the pointer flip.
    await client.writeFile(
      key,
      OPFS_DOC_META_FILE,
      encoder.encode(
        JSON.stringify({
          title: resolvedTitle,
          meta: resolvedMeta,
          schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
        })
      )
    );
    if (payload.strokes !== undefined && payload.strokes !== null) {
      await client.writeFile(key, OPFS_STROKES_FILE, toBytes(payload.strokes));
    }
    if (payload.tiles) {
      for (const [tileKey, bytes] of Object.entries(payload.tiles)) {
        await client.writeFile(key, normalizeTileRelPath(tileKey), bytes);
      }
    }
    if (payload.pdf) {
      await client.writeFile(key, OPFS_PDF_FILE, payload.pdf);
    }
    if (payload.thumbnail) {
      await client.writeFile(key, OPFS_THUMBNAIL_FILE, payload.thumbnail);
    }

    // 2. Atomic checkpoint — manifest file + CURRENT pointer swap (+ optional WAL compaction).
    //    TASK-210 — the `.ink` raster snapshot rides the SAME commit point: it is
    //    written as a generation-numbered snapshot file at this seq, referenced by
    //    the pointer, and compacted together with the manifest (never independent).
    const manifestBytes = toBytes(payload.manifest);
    const result = await client.checkpoint(key, {
      manifestBytes,
      snapshotBytes: payload.inkBytes ?? null,
      truncateWal: opts.truncateWal === true,
    });

    // 3. Catalog index (best effort).
    await this.safePutCatalogEntry({
      docId: key,
      title: resolvedTitle,
      updatedAt: result.updatedAt,
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: payload.thumbnail ?? existing?.thumbnail ?? null,
      meta: resolvedMeta,
    });

    return result;
  }

  /**
   * Load a stored document. Resolves the manifest via the CURRENT pointer;
   * when the pointer is missing or torn (crash mid-swap), falls back to the
   * newest manifest file that actually parses. Returns null when no document
   * exists for `docId`.
   */
  async loadDocument(docId: string): Promise<LoadedWebDocument | null> {
    const client = this.deps.client;
    const key = sanitizeStorageKey(docId);
    const files = await client.listFiles(key);
    if (files.length === 0) return null;

    // Manifest resolution: pointer first, fallback scan second.
    let manifestFile: string | null = null;
    let manifestBytes: Uint8Array | null = null;
    const pointer = await client.readPointer(key);
    if (pointer?.manifest && files.includes(pointer.manifest)) {
      const bytes = await client.readFile(key, pointer.manifest);
      if (bytes && isJsonParsable(bytes)) {
        manifestFile = pointer.manifest;
        manifestBytes = bytes;
      }
    }
    if (!manifestBytes) {
      const candidates = files
        .map((f) => ({ name: f, seq: parseManifestSeq(f) }))
        .filter((c): c is { name: string; seq: number } => c.seq !== null)
        .sort((a, b) => b.seq - a.seq);
      for (const candidate of candidates) {
        const bytes = await client.readFile(key, candidate.name);
        if (bytes && isJsonParsable(bytes)) {
          manifestFile = candidate.name;
          manifestBytes = bytes;
          break;
        }
      }
    }
    if (!manifestBytes || !manifestFile) return null;

    const manifest = JSON.parse(decoder.decode(manifestBytes)) as unknown;

    const strokesBytes = await client.readFile(key, OPFS_STROKES_FILE);
    let strokes: unknown = null;
    if (strokesBytes && strokesBytes.byteLength > 0) {
      try {
        strokes = JSON.parse(decoder.decode(strokesBytes));
      } catch {
        strokes = null;
      }
    }

    const tiles: Record<string, Uint8Array> = {};
    const tilePrefix = `${OPFS_TILES_DIR}/`;
    for (const rel of files) {
      if (!rel.startsWith(tilePrefix)) continue;
      const bytes = await client.readFile(key, rel);
      if (bytes) tiles[rel] = bytes;
    }

    const pdfSize = await client.fileSize(key, OPFS_PDF_FILE);
    let walFrameCount = 0;
    let walCorruptedTail = false;
    const walBytes = await client.readFile(key, OPFS_WAL_FILE);
    if (walBytes && walBytes.byteLength > 0) {
      const parsed = parseWalFrames(walBytes);
      walFrameCount = parsed.validFrames.length;
      walCorruptedTail = parsed.corruptedTail;
    }

    // TASK-210 — resolve the `.ink` raster snapshot paired with the resolved
    // manifest. The checkpoint writes snapshot-NNNNNN.ink at the SAME seq as
    // manifest-NNNNNN.json, so prefer the pointer's explicit reference and fall
    // back to deriving the name from the manifest's generation seq (covers the
    // fallback-scan path where the pointer was torn/corrupt).
    let snapshotFile: string | null = null;
    if (pointer?.snapshot && files.includes(pointer.snapshot)) {
      snapshotFile = pointer.snapshot;
    } else {
      const manifestSeq = parseManifestSeq(manifestFile);
      if (manifestSeq !== null) {
        const derived = snapshotFileName(manifestSeq);
        if (files.includes(derived)) snapshotFile = derived;
      }
    }
    let inkBytes: Uint8Array | null = null;
    if (snapshotFile) {
      const snapBytes = await client.readFile(key, snapshotFile);
      if (snapBytes && snapBytes.byteLength > 0) {
        inkBytes = snapBytes;
      } else {
        snapshotFile = null; // referenced file missing/empty → treat as no snapshot
      }
    }

    return {
      docId: key,
      manifest,
      manifestFile,
      strokes,
      tiles,
      inkBytes,
      snapshotFile,
      hasPdf: pdfSize !== null && pdfSize > 0,
      pdfSize: pdfSize ?? 0,
      walFrameCount,
      walCorruptedTail,
    };
  }

  async deleteDocument(docId: string): Promise<void> {
    const key = sanitizeStorageKey(docId);
    // Throws WebStorageLockConflictError when another tab holds the document.
    await this.deps.client.deleteDoc(key);
    await this.safeDeleteCatalogEntry(key);
  }

  /**
   * TASK-210 — rename a stored document: update `doc-meta.json` (the title that
   * travels WITH the document) and the IndexedDB catalog entry so both stay in
   * sync. No checkpoint/seq change — a rename is display metadata only, not a
   * document-content commit. Throws WebStorageLockConflictError when another
   * tab holds the document's write lock (surfaced, never a silent crash).
   */
  async renameDocument(docId: string, title: string): Promise<void> {
    const key = sanitizeStorageKey(docId);
    const existing = await this.getDocument(key);
    const resolvedTitle = title.trim() || existing?.title || key;
    const resolvedMeta = existing?.meta ?? null;
    await this.deps.client.writeFile(
      key,
      OPFS_DOC_META_FILE,
      encoder.encode(
        JSON.stringify({
          title: resolvedTitle,
          meta: resolvedMeta,
          schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
        })
      )
    );
    await this.safePutCatalogEntry({
      docId: key,
      title: resolvedTitle,
      updatedAt: Date.now(),
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: existing?.thumbnail ?? null,
      meta: resolvedMeta,
    });
  }

  /** Release this tab's write session (lock + sync handles) for a document. */
  async closeDocument(docId: string): Promise<void> {
    await this.deps.client.closeDoc(sanitizeStorageKey(docId));
  }

  // ---- source.pdf byte-range access ----

  async readPdfRange(
    docId: string,
    offset: number,
    length: number
  ): Promise<Uint8Array | null> {
    return this.deps.client.readRange(
      sanitizeStorageKey(docId),
      OPFS_PDF_FILE,
      offset,
      length
    );
  }

  async writePdf(docId: string, bytes: Uint8Array): Promise<void> {
    await this.deps.client.writeFile(sanitizeStorageKey(docId), OPFS_PDF_FILE, bytes);
  }

  async getPdfSize(docId: string): Promise<number | null> {
    return this.deps.client.fileSize(sanitizeStorageKey(docId), OPFS_PDF_FILE);
  }

  // ---- recovery WAL (existing INKW framing; explicit flush per append) ----

  async appendWalEntry(docId: string, entryType: number, payload: Uint8Array): Promise<void> {
    const frame = formatWalFrame(entryType, payload);
    await this.deps.client.appendBytes(
      sanitizeStorageKey(docId),
      OPFS_WAL_FILE,
      frame,
      true // explicit flush — crash-safe append
    );
  }

  async flushWal(docId: string): Promise<void> {
    await this.deps.client.flushFile(sanitizeStorageKey(docId), OPFS_WAL_FILE);
  }

  async readWalFrames(
    docId: string
  ): Promise<{ validFrames: WalFrame[]; corruptedTail: boolean }> {
    const bytes = await this.deps.client.readFile(
      sanitizeStorageKey(docId),
      OPFS_WAL_FILE
    );
    if (!bytes || bytes.byteLength === 0) {
      return { validFrames: [], corruptedTail: false };
    }
    return parseWalFrames(bytes);
  }

  async truncateWal(docId: string): Promise<void> {
    await this.deps.client.truncateFile(sanitizeStorageKey(docId), OPFS_WAL_FILE, 0);
  }

  // ---- raw backup export / import (escape hatch) ----

  /** Serialize the whole document directory into a single INKB bundle. */
  async exportBundle(docId: string): Promise<Uint8Array> {
    const key = sanitizeStorageKey(docId);
    const files = await this.deps.client.exportDocFiles(key);
    if (Object.keys(files).length === 0) {
      throw new WebStorageError('NOT_FOUND', `no stored document: ${docId}`);
    }
    return encodeBundle(key, files);
  }

  /**
   * Import a bundle (replaces any existing copy of the target docId).
   * Returns the docId the bundle was stored under.
   */
  async importBundle(bytes: Uint8Array, targetDocId?: string): Promise<string> {
    const { docId, files } = decodeBundle(bytes);
    const key =
      targetDocId && targetDocId.trim().length > 0
        ? sanitizeStorageKey(targetDocId)
        : sanitizeStorageKey(docId);
    // Replaces an existing copy; surfaces LOCK_CONFLICT when it is open elsewhere.
    await this.deps.client.deleteDoc(key);
    await this.deps.client.importDocFiles(key, files);

    // Display metadata travels inside the bundle (doc-meta.json) — the catalog
    // may have been wiped (cleared site data), so rebuild the entry from it.
    let title = docId;
    let meta: Record<string, unknown> | null = null;
    const metaBytes = files[OPFS_DOC_META_FILE];
    if (metaBytes && metaBytes.byteLength > 0) {
      try {
        const parsed = JSON.parse(decoder.decode(metaBytes)) as {
          title?: string;
          meta?: Record<string, unknown> | null;
        };
        if (typeof parsed.title === 'string' && parsed.title) title = parsed.title;
        meta = parsed.meta ?? null;
      } catch {
        // keep the docId fallback
      }
    }

    const pointer = await this.deps.client.readPointer(key);
    await this.safePutCatalogEntry({
      docId: key,
      title,
      updatedAt: pointer?.updatedAt ?? Date.now(),
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: files[OPFS_THUMBNAIL_FILE] ?? null,
      meta,
    });
    return key;
  }
}

/** Default singleton wired to the real OPFS worker client. */
export const webDocumentStorage = new WebDocumentStorage({
  client: getOpfsClient(),
});

/** Test/alternative-runtime factory (inject a fake client). */
export function createWebDocumentStorage(deps: WebDocumentStorageDeps): WebDocumentStorage {
  return new WebDocumentStorage(deps);
}

export { WebStorageLockConflictError };
