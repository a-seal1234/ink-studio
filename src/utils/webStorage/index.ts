/**
 * TASK-209 — web storage adapter public surface.
 *
 * The web build's persistence boundary: IndexedDB catalog + OPFS worker.
 * Native builds never import this module (they keep the `std::fs` paths in
 * `crates/ink-engine` + Tauri commands).
 */

export {
  WEB_STORAGE_SCHEMA_VERSION,
  WEB_STORAGE_DB_NAME,
  WEB_STORAGE_STORE_NAME,
  OPFS_POINTER_FILE,
  OPFS_STROKES_FILE,
  OPFS_TILES_DIR,
  OPFS_PDF_FILE,
  OPFS_WAL_FILE,
  OPFS_THUMBNAIL_FILE,
  QUOTA_WARN_RATIO,
  WebStorageError,
  WebStorageLockConflictError,
  sanitizeStorageKey,
  sanitizeRelPath,
  isSafeRelPath,
  manifestFileName,
  parseManifestSeq,
} from './types';
export type {
  WebCatalogEntry,
  WebDocumentPayload,
  LoadedWebDocument,
  StorageEstimateInfo,
  WebStorageInitResult,
  StoragePointer,
  CheckpointResult,
  WebStorageErrorCode,
} from './types';

export {
  webDocumentStorage,
  createWebDocumentStorage,
  WebDocumentStorage,
} from './webDocumentStorage';
export type { WebDocumentStorageDeps, SaveDocumentOptions } from './webDocumentStorage';

export {
  isWebStorageRuntimeSupported,
  getOpfsClient,
  disposeWebStorageWorker,
  WorkerOpfsClient,
} from './opfsClient';
export type { OpfsClientLike, OpfsRpcRequest, OpfsRpcResponse } from './opfsClient';

export {
  WAL_MAGIC_BYTES,
  WAL_ENTRY_STROKE_TILE_DELTA,
  WAL_ENTRY_VECTOR_STROKE,
  WAL_ENTRY_LAYER_MUTATION,
  computeCrc32,
  formatWalFrame,
  parseWalFrames,
} from './walFormat';
export type { WalFrame } from './walFormat';

export { encodeBundle, decodeBundle, BUNDLE_MAGIC, BUNDLE_VERSION } from './bundleFormat';
export type { DecodedBundle } from './bundleFormat';

export {
  isCatalogSupported,
  putCatalogEntry,
  getCatalogEntry,
  listCatalogEntries,
  deleteCatalogEntry,
  clearCatalog,
} from './catalog';

export { OpfsDocumentStore } from './opfsCore';
export type {
  OpfsCoreDeps,
  OpfsDirHandleLike,
  OpfsFileHandleLike,
  OpfsFileLike,
  OpfsSyncHandleLike,
  LockManagerLike,
} from './opfsCore';
