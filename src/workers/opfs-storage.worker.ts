/**
 * TASK-209 — dedicated OPFS storage worker.
 *
 * Owns ALL OPFS I/O for the web build (`createSyncAccessHandle()` is
 * worker-only by spec): document files, byte-range PDF reads, the append-only
 * recovery WAL and atomic pointer-swap checkpoints. The main thread talks to
 * it through `src/utils/webStorage/opfsClient.ts` (id-based RPC).
 *
 * The heavy lifting lives in `opfsCore.ts` (injectable deps → unit-testable on
 * Node); this file is the thin worker shell: real OPFS root + Web Locks in,
 * RPC protocol out.
 */

import {
  LockManagerLike,
  OpfsDirHandleLike,
  OpfsDocumentStore,
} from '../utils/webStorage/opfsCore';
import {
  WebStorageError,
  WebStorageLockConflictError,
} from '../utils/webStorage/types';
import type {
  OpfsRpcRequest,
  OpfsRpcResponse,
} from '../utils/webStorage/opfsClient';

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<OpfsRpcRequest>) => void) | null;
  postMessage(message: OpfsRpcResponse, transfer?: Transferable[]): void;
}

// Worker-scope navigator shape. NOTE: `storage.getDirectory()` really returns a
// FileSystemDirectoryHandle (Web Worker lib); it is narrowed to OpfsDirHandleLike
// here so the OpfsDocumentStore deps boundary typechecks under this DOM-only
// tsconfig (lib.dom's FileSystemFileHandle lacks the worker-only
// createSyncAccessHandle, which would otherwise break a direct structural check).
// opfsCore's exported _OpfsDirHandleDriftGuard asserts OpfsDirHandleLike still
// matches the real FileSystemDirectoryHandle at compile time, so OPFS API drift
// (the TASK-209 getDirectory/getDirectoryHandle bug) fails the build, not runtime.
interface NavigatorStorageLike {
  storage?: {
    getDirectory?: () => Promise<OpfsDirHandleLike>;
  };
  locks?: LockManagerLike;
}

const nav = (globalThis as unknown as { navigator?: NavigatorStorageLike }).navigator;

const store = new OpfsDocumentStore({
  getRootDirectory: () => {
    const getDirectory = nav?.storage?.getDirectory;
    if (typeof getDirectory !== 'function') {
      return Promise.reject(
        new WebStorageError('UNSUPPORTED', 'navigator.storage.getDirectory() unavailable')
      );
    }
    return getDirectory.call(nav?.storage);
  },
  locks: nav?.locks ?? null,
});

function errorCode(err: unknown): string {
  if (err instanceof WebStorageLockConflictError) return 'LOCK_CONFLICT';
  if (err instanceof WebStorageError) return err.code;
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NoModificationAllowedError') return 'LOCK_CONFLICT';
  if (name === 'NotFoundError') return 'NOT_FOUND';
  if (name === 'QuotaExceededError') return 'QUOTA';
  return 'INTERNAL';
}

/** Collect exact-match ArrayBuffers from a result tree for zero-copy transfer. */
function collectTransferables(value: unknown, seen: Set<ArrayBufferLike>): Transferable[] {
  const out: Transferable[] = [];
  const visit = (v: unknown): void => {
    if (v instanceof Uint8Array) {
      const buf = v.buffer as ArrayBufferLike;
      if (
        v.byteOffset === 0 &&
        v.byteLength === buf.byteLength &&
        buf instanceof ArrayBuffer &&
        !seen.has(buf)
      ) {
        seen.add(buf);
        out.push(buf);
      }
    } else if (v && typeof v === 'object') {
      for (const child of Object.values(v as Record<string, unknown>)) {
        visit(child);
      }
    }
  };
  visit(value);
  return out;
}

async function handleRequest(
  request: OpfsRpcRequest
): Promise<{ result?: unknown; transfer?: Transferable[] }> {
  const p = (request.payload ?? {}) as Record<string, any>;
  const docId = String(p.docId ?? '');
  const relPath = String(p.relPath ?? '');

  switch (request.op) {
    case 'writeFile':
      await store.writeFile(docId, relPath, p.bytes as Uint8Array);
      return {};
    case 'readFile':
      return { result: await store.readFile(docId, relPath) };
    case 'readRange':
      return {
        result: await store.readRange(
          docId,
          relPath,
          Number(p.offset ?? 0),
          Number(p.length ?? 0)
        ),
      };
    case 'appendBytes':
      return {
        result: await store.appendBytes(
          docId,
          relPath,
          p.bytes as Uint8Array,
          p.flush !== false
        ),
      };
    case 'flushFile':
      await store.flushFile(docId, relPath);
      return {};
    case 'truncateFile':
      await store.truncateFile(docId, relPath, Number(p.size ?? 0));
      return {};
    case 'fileSize':
      return { result: await store.fileSize(docId, relPath) };
    case 'listFiles':
      return { result: await store.listFiles(docId) };
    case 'readPointer':
      return { result: await store.readPointer(docId) };
    case 'checkpoint': {
      // TASK-210 — optional `.ink` raster snapshot rides the same checkpoint.
      const snapshotBytes = p.snapshotBytes as Uint8Array | undefined;
      return {
        result: await store.checkpoint(docId, {
          manifestBytes: p.manifestBytes as Uint8Array,
          snapshotBytes:
            snapshotBytes && snapshotBytes.byteLength > 0 ? snapshotBytes : null,
          truncateWal: p.truncateWal === true,
        }),
      };
    }
    case 'deleteDoc':
      await store.deleteDoc(docId);
      return {};
    case 'closeDoc':
      await store.closeDoc(docId);
      return {};
    case 'exportDocFiles':
      return { result: await store.exportDocFiles(docId) };
    case 'importDocFiles':
      await store.importDocFiles(docId, p.files as Record<string, Uint8Array>);
      return {};
    case 'heldDocIds':
      return { result: await store.heldDocIds() };
    default:
      throw new WebStorageError('INTERNAL', `unknown storage op: ${request.op}`);
  }
}

if (
  typeof self !== 'undefined' &&
  typeof (self as unknown as WorkerScopeLike).postMessage === 'function'
) {
  const scope = self as unknown as WorkerScopeLike;
  scope.onmessage = (event: MessageEvent<OpfsRpcRequest>) => {
    const request = event.data;
    void (async () => {
      try {
        const { result, transfer } = await handleRequest(request);
        const transferables =
          transfer ?? collectTransferables(result, new Set<ArrayBufferLike>());
        if (transferables.length > 0) {
          scope.postMessage({ id: request.id, ok: true, result }, transferables);
        } else {
          scope.postMessage({ id: request.id, ok: true, result });
        }
      } catch (err) {
        scope.postMessage({
          id: request.id,
          ok: false,
          error: {
            code: errorCode(err),
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    })();
  };
}
