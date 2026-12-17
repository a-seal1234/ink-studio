/**
 * TASK-209 — main-thread client for the dedicated OPFS storage worker.
 *
 * Follows the `asyncCompression.ts` worker convention (id-based RPC, typed
 * request/response, transferables for heavy bytes) but adds two storage
 * specifics:
 *   1. respawn-on-crash — a transient worker error rejects pending jobs and
 *      the next call spawns a fresh worker (Web Locks + sync handles die with
 *      the worker; WAL flush semantics protect the bytes);
 *   2. typed error mapping — the worker reports error codes (LOCK_CONFLICT,
 *      NOT_FOUND, CORRUPT, ...) which are re-thrown as WebStorageError.
 *
 * The worker itself (`src/workers/opfs-storage.worker.ts`) owns ALL OPFS
 * I/O — `createSyncAccessHandle()` is worker-only by spec.
 */

import {
  CheckpointResult,
  StoragePointer,
  WebStorageError,
  WebStorageErrorCode,
} from './types';

export interface OpfsRpcRequest {
  id: number;
  op: string;
  payload?: Record<string, unknown>;
}

export interface OpfsRpcError {
  code: string;
  message: string;
}

export interface OpfsRpcResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: OpfsRpcError;
}

/** Client surface used by the facade — implemented by WorkerOpfsClient (RPC). */
export interface OpfsClientLike {
  writeFile(docId: string, relPath: string, bytes: Uint8Array): Promise<void>;
  readFile(docId: string, relPath: string): Promise<Uint8Array | null>;
  readRange(
    docId: string,
    relPath: string,
    offset: number,
    length: number
  ): Promise<Uint8Array | null>;
  appendBytes(
    docId: string,
    relPath: string,
    bytes: Uint8Array,
    flush?: boolean
  ): Promise<number>;
  flushFile(docId: string, relPath: string): Promise<void>;
  truncateFile(docId: string, relPath: string, size: number): Promise<void>;
  fileSize(docId: string, relPath: string): Promise<number | null>;
  listFiles(docId: string): Promise<string[]>;
  readPointer(docId: string): Promise<StoragePointer | null>;
  checkpoint(
    docId: string,
    opts: {
      manifestBytes: Uint8Array;
      /** TASK-210 — `.ink` raster snapshot riding the same commit point. */
      snapshotBytes?: Uint8Array | null;
      truncateWal?: boolean;
    }
  ): Promise<CheckpointResult>;
  deleteDoc(docId: string): Promise<void>;
  closeDoc(docId: string): Promise<void>;
  exportDocFiles(docId: string): Promise<Record<string, Uint8Array>>;
  importDocFiles(docId: string, files: Record<string, Uint8Array>): Promise<void>;
  heldDocIds(): Promise<string[]>;
}

/** True when the real browser runtime can host the OPFS storage worker. */
export function isWebStorageRuntimeSupported(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof Worker === 'undefined') return false;
  const nav = (globalThis as { navigator?: { storage?: { getDirectory?: unknown } } })
    .navigator;
  return Boolean(nav && typeof nav.storage?.getDirectory === 'function');
}

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

let sharedWorker: Worker | null = null;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function toExactBuffer(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

function rejectAllPending(err: Error): void {
  const jobs = Array.from(pendingJobs.values());
  pendingJobs.clear();
  for (const job of jobs) {
    job.reject(err);
  }
}

function getOrCreateWorker(): Worker {
  if (sharedWorker) return sharedWorker;
  const worker = new Worker(
    new URL('../../workers/opfs-storage.worker.ts', import.meta.url),
    { type: 'module' }
  );

  worker.onmessage = (event: MessageEvent<OpfsRpcResponse>) => {
    const msg = event.data;
    const pending = pendingJobs.get(msg.id);
    if (!pending) return;
    pendingJobs.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      const code = (msg.error?.code ?? 'INTERNAL') as WebStorageErrorCode;
      pending.reject(new WebStorageError(code, msg.error?.message ?? 'storage worker failed'));
    }
  };

  worker.onerror = (event: ErrorEvent) => {
    const err = new WebStorageError(
      'INTERNAL',
      event.message || 'OPFS storage worker crashed'
    );
    if (sharedWorker === worker) {
      sharedWorker = null;
    }
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    // Respawn on the next call — a transient crash must not kill persistence.
    rejectAllPending(err);
  };

  sharedWorker = worker;
  return worker;
}

function call(
  op: string,
  payload: Record<string, unknown>,
  transferIn?: Transferable[]
): Promise<unknown> {
  if (!isWebStorageRuntimeSupported()) {
    return Promise.reject(
      new WebStorageError(
        'UNSUPPORTED',
        'OPFS storage worker is not available in this environment'
      )
    );
  }
  const worker = getOrCreateWorker();
  return new Promise<unknown>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, { resolve, reject });
    const request: OpfsRpcRequest = { id, op, payload };
    try {
      worker.postMessage(request, transferIn ?? []);
    } catch (err) {
      pendingJobs.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export class WorkerOpfsClient implements OpfsClientLike {
  // NOTE: request-side buffers are structured-cloned (NOT transferred): the
  // caller keeps ownership of its bytes (a detached Uint8Array would silently
  // corrupt a reused buffer on the next save). Response-side byte buffers are
  // transferred — those are freshly allocated inside the worker.
  async writeFile(docId: string, relPath: string, bytes: Uint8Array): Promise<void> {
    await call('writeFile', { docId, relPath, bytes: toExactBuffer(bytes) });
  }

  async readFile(docId: string, relPath: string): Promise<Uint8Array | null> {
    const result = (await call('readFile', { docId, relPath })) as Uint8Array | null;
    return result ?? null;
  }

  async readRange(
    docId: string,
    relPath: string,
    offset: number,
    length: number
  ): Promise<Uint8Array | null> {
    const result = (await call('readRange', { docId, relPath, offset, length })) as
      | Uint8Array
      | null;
    return result ?? null;
  }

  async appendBytes(
    docId: string,
    relPath: string,
    bytes: Uint8Array,
    flush = true
  ): Promise<number> {
    const result = (await call('appendBytes', {
      docId,
      relPath,
      bytes: toExactBuffer(bytes),
      flush,
    })) as number;
    return result;
  }

  async flushFile(docId: string, relPath: string): Promise<void> {
    await call('flushFile', { docId, relPath });
  }

  async truncateFile(docId: string, relPath: string, size: number): Promise<void> {
    await call('truncateFile', { docId, relPath, size });
  }

  async fileSize(docId: string, relPath: string): Promise<number | null> {
    const result = (await call('fileSize', { docId, relPath })) as number | null;
    return result ?? null;
  }

  async listFiles(docId: string): Promise<string[]> {
    const result = (await call('listFiles', { docId })) as string[];
    return result ?? [];
  }

  async readPointer(docId: string): Promise<StoragePointer | null> {
    const result = (await call('readPointer', { docId })) as StoragePointer | null;
    return result ?? null;
  }

  async checkpoint(
    docId: string,
    opts: {
      manifestBytes: Uint8Array;
      snapshotBytes?: Uint8Array | null;
      truncateWal?: boolean;
    }
  ): Promise<CheckpointResult> {
    const payload: Record<string, unknown> = {
      docId,
      manifestBytes: toExactBuffer(opts.manifestBytes),
      truncateWal: opts.truncateWal === true,
    };
    // TASK-210 — `.ink` raster snapshot rides the same checkpoint RPC. Request-side
    // buffer → structured clone (caller keeps ownership; no transfer/detach).
    if (opts.snapshotBytes && opts.snapshotBytes.byteLength > 0) {
      payload.snapshotBytes = toExactBuffer(opts.snapshotBytes);
    }
    const result = (await call('checkpoint', payload)) as CheckpointResult;
    return result;
  }

  async deleteDoc(docId: string): Promise<void> {
    await call('deleteDoc', { docId });
  }

  async closeDoc(docId: string): Promise<void> {
    await call('closeDoc', { docId });
  }

  async exportDocFiles(docId: string): Promise<Record<string, Uint8Array>> {
    const result = (await call('exportDocFiles', { docId })) as Record<string, Uint8Array>;
    return result ?? {};
  }

  async importDocFiles(
    docId: string,
    files: Record<string, Uint8Array>
  ): Promise<void> {
    const exactFiles: Record<string, Uint8Array> = {};
    for (const [rel, bytes] of Object.entries(files)) {
      exactFiles[rel] = toExactBuffer(bytes);
    }
    await call('importDocFiles', { docId, files: exactFiles });
  }

  async heldDocIds(): Promise<string[]> {
    const result = (await call('heldDocIds', {})) as string[];
    return result ?? [];
  }
}

let defaultClient: WorkerOpfsClient | null = null;

export function getOpfsClient(): OpfsClientLike {
  if (!defaultClient) {
    defaultClient = new WorkerOpfsClient();
  }
  return defaultClient;
}

/** Terminate the shared worker (tests / app teardown). */
export function disposeWebStorageWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  rejectAllPending(new WebStorageError('INTERNAL', 'OPFS storage worker disposed'));
}
