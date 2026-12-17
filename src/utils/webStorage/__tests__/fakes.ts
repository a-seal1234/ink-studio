/**
 * TASK-209 — in-memory fakes for the web storage tests: OPFS directory/file
 * handles (with real sync-access-handle ownership semantics — a second
 * createSyncAccessHandle() opener throws NoModificationAllowedError), a Web
 * Locks manager (ifAvailable + force-release for tab-death simulation) and a
 * minimal IndexedDB. Everything runs on Node under vitest — no browser needed.
 */

import type {
  LockManagerLike,
  OpfsDirHandleLike,
  OpfsFileHandleLike,
  OpfsFileLike,
  OpfsSyncHandleLike,
} from '../opfsCore';

export function domErr(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

// ---------------------------------------------------------------------------
// OPFS fakes
// ---------------------------------------------------------------------------

export class FakeSyncHandle implements OpfsSyncHandleLike {
  private file: FakeOpfsFile;
  private closed = false;
  private pos = 0;
  flushCount = 0;

  constructor(file: FakeOpfsFile) {
    this.file = file;
    file.openSyncCount += 1;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw domErr('InvalidStateError', 'sync access handle is closed');
    }
  }

  read(buffer: ArrayBufferView, options?: { at?: number }): number {
    this.assertOpen();
    const at = options?.at ?? this.pos;
    const view =
      buffer instanceof Uint8Array
        ? buffer
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const n = Math.min(view.byteLength, Math.max(0, this.file.data.byteLength - at));
    if (n > 0) view.set(this.file.data.subarray(at, at + n));
    this.pos = at + n;
    return n;
  }

  write(buffer: ArrayBufferView, options?: { at?: number }): number {
    this.assertOpen();
    const at = options?.at ?? this.pos;
    const view =
      buffer instanceof Uint8Array
        ? buffer
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const needed = at + view.byteLength;
    if (needed > this.file.data.byteLength) {
      const grown = new Uint8Array(Math.max(needed, this.file.data.byteLength * 2));
      grown.set(this.file.data);
      this.file.data = grown;
    }
    this.file.data.set(view, at);
    this.pos = at + view.byteLength;
    return view.byteLength;
  }

  flush(): void {
    this.assertOpen();
    this.flushCount += 1;
  }

  truncate(size?: number): void {
    this.assertOpen();
    const target = size ?? this.pos;
    this.file.data = this.file.data.slice(0, Math.max(0, target));
  }

  getSize(): number {
    this.assertOpen();
    return this.file.data.byteLength;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.file.openSyncCount -= 1;
    }
  }
}

export class FakeOpfsFile implements OpfsFileHandleLike {
  readonly kind = 'file' as const;
  name: string;
  data: Uint8Array;
  openSyncCount = 0;
  parent: FakeOpfsDir | null = null;
  /** Read-path observability: whole-file vs range materializations. */
  wholeArrayBufferReads = 0;
  rangeReads: Array<{ start: number; end: number }> = [];

  constructor(name: string, data?: Uint8Array) {
    this.name = name;
    this.data = data ?? new Uint8Array(0);
  }

  async getFile(): Promise<OpfsFileLike> {
    const file = this;
    return {
      get size(): number {
        return file.data.byteLength;
      },
      arrayBuffer: async () => {
        file.wholeArrayBufferReads += 1;
        return file.data.slice().buffer as ArrayBuffer;
      },
      slice: (start: number, end: number) => ({
        arrayBuffer: async () => {
          file.rangeReads.push({ start, end });
          return file.data.slice(start, end).buffer as ArrayBuffer;
        },
      }),
    };
  }

  async createSyncAccessHandle(): Promise<OpfsSyncHandleLike> {
    // Real OPFS semantics: only ONE sync access handle per file at a time —
    // a second opener throws NoModificationAllowedError. This is exactly the
    // hazard the Web Locks guard in opfsCore prevents across tabs.
    if (this.openSyncCount > 0) {
      throw domErr(
        'NoModificationAllowedError',
        'file already has an open sync access handle'
      );
    }
    return new FakeSyncHandle(this);
  }

  async remove(): Promise<void> {
    if (!this.parent) {
      throw domErr('InvalidStateError', 'file has no parent directory');
    }
    await this.parent.removeEntry(this.name);
  }
}

export class FakeOpfsDir implements OpfsDirHandleLike {
  readonly kind = 'directory' as const;
  name: string;
  children = new Map<string, FakeOpfsDir | FakeOpfsFile>();

  constructor(name: string) {
    this.name = name;
  }

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsDirHandleLike> {
    const child = this.children.get(name);
    if (child && child.kind === 'directory') return child;
    if (!options?.create) {
      throw domErr('NotFoundError', `directory not found: ${name}`);
    }
    const dir = new FakeOpfsDir(name);
    this.children.set(name, dir);
    return dir;
  }

  async getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsFileHandleLike> {
    const child = this.children.get(name);
    if (child && child.kind === 'file') return child;
    if (!options?.create) {
      throw domErr('NotFoundError', `file not found: ${name}`);
    }
    const file = new FakeOpfsFile(name);
    file.parent = this;
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.children.has(name)) {
      throw domErr('NotFoundError', `not found: ${name}`);
    }
    this.children.delete(name);
  }

  async *entries(): AsyncIterableIterator<[string, OpfsDirHandleLike | OpfsFileHandleLike]> {
    for (const [name, child] of Array.from(this.children.entries())) {
      yield [name, child];
    }
  }
}

// ---------------------------------------------------------------------------
// Web Locks fake
// ---------------------------------------------------------------------------

export class FakeLockManager implements LockManagerLike {
  private held = new Map<string, number>();
  readonly requests: Array<{ name: string; ifAvailable: boolean | undefined }> = [];

  async request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: () => Promise<T> | T
  ): Promise<T | undefined> {
    this.requests.push({ name, ifAvailable: options.ifAvailable });
    if (this.held.has(name)) {
      if (options.ifAvailable) return undefined;
      // Queue until released (production code always uses ifAvailable).
      while (this.held.has(name)) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    this.held.set(name, (this.held.get(name) ?? 0) + 1);
    try {
      return await callback();
    } finally {
      const count = (this.held.get(name) ?? 1) - 1;
      if (count <= 0) this.held.delete(name);
      else this.held.set(name, count);
    }
  }

  /** Simulate a tab/worker death: the browser auto-releases its locks. */
  forceRelease(name: string): void {
    this.held.delete(name);
  }

  isHeld(name: string): boolean {
    return this.held.has(name);
  }
}

// ---------------------------------------------------------------------------
// Minimal IndexedDB fake (covers exactly the catalog.ts surface)
// ---------------------------------------------------------------------------

export class FakeIDBRequest<T = unknown> {
  result!: T;
  error: unknown = null;
  onsuccess: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onupgradeneeded: ((event: unknown) => void) | null = null;
}

export class FakeIDBTransaction {
  db: FakeIDBDatabase;
  storeNames: string[];
  mode: string;
  oncomplete: (() => void) | null = null;
  onabort: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  error: unknown = null;
  private pending = 0;
  private finished = false;

  constructor(db: FakeIDBDatabase, storeNames: string[], mode: string) {
    this.db = db;
    this.storeNames = storeNames;
    this.mode = mode;
  }

  objectStore(name: string): FakeIDBObjectStore {
    if (!this.db.stores.has(name)) {
      throw domErr('NotFoundError', `no such object store: ${name}`);
    }
    return new FakeIDBObjectStore(this, name);
  }

  /** Queue the completion check AFTER the caller's operation microtask. */
  schedule(): void {
    this.pending += 1;
    queueMicrotask(() => {
      this.pending -= 1;
      if (this.pending === 0 && !this.finished) {
        this.finished = true;
        this.oncomplete?.();
      }
    });
  }

  abort(err: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.error = err;
    this.onerror?.(err);
    this.onabort?.(err);
  }
}

export class FakeIDBObjectStore {
  tx: FakeIDBTransaction;
  name: string;

  constructor(tx: FakeIDBTransaction, name: string) {
    this.tx = tx;
    this.name = name;
  }

  private records(): Map<unknown, unknown> {
    const store = this.tx.db.stores.get(this.name);
    if (!store) throw domErr('NotFoundError', `no such object store: ${this.name}`);
    return store;
  }

  private keyPath(): string {
    return this.tx.db.keyPaths.get(this.name) ?? 'key';
  }

  private keyOf(value: unknown): unknown {
    const kp = this.keyPath();
    return (value as Record<string, unknown> | null | undefined)?.[kp];
  }

  put(value: unknown): FakeIDBRequest<unknown> {
    const req = new FakeIDBRequest<unknown>();
    queueMicrotask(() => {
      try {
        const key = this.keyOf(value);
        if (key === undefined || key === null) {
          throw domErr('DataError', 'missing keyPath value');
        }
        this.records().set(key, value);
        req.result = key;
        req.onsuccess?.(null);
      } catch (err) {
        req.error = err;
        req.onerror?.(err);
        this.tx.abort(err);
      }
    });
    this.tx.schedule();
    return req;
  }

  get(key: unknown): FakeIDBRequest<unknown> {
    const req = new FakeIDBRequest<unknown>();
    queueMicrotask(() => {
      req.result = this.records().get(key) as unknown;
      req.onsuccess?.(null);
    });
    this.tx.schedule();
    return req;
  }

  getAll(): FakeIDBRequest<unknown[]> {
    const req = new FakeIDBRequest<unknown[]>();
    queueMicrotask(() => {
      req.result = Array.from(this.records().values()) as unknown[];
      req.onsuccess?.(null);
    });
    this.tx.schedule();
    return req;
  }

  delete(key: unknown): FakeIDBRequest<unknown> {
    const req = new FakeIDBRequest<unknown>();
    queueMicrotask(() => {
      this.records().delete(key);
      req.result = undefined;
      req.onsuccess?.(null);
    });
    this.tx.schedule();
    return req;
  }

  clear(): FakeIDBRequest<undefined> {
    const req = new FakeIDBRequest<undefined>();
    queueMicrotask(() => {
      this.records().clear();
      req.result = undefined;
      req.onsuccess?.(null);
    });
    this.tx.schedule();
    return req;
  }
}

export class FakeIDBDatabase {
  name: string;
  stores = new Map<string, Map<unknown, unknown>>();
  keyPaths = new Map<string, string>();
  objectStoreNames: DOMStringList;

  constructor(name: string) {
    this.name = name;
    const self = this;
    this.objectStoreNames = {
      get length(): number {
        return self.stores.size;
      },
      item(index: number): string | null {
        return Array.from(self.stores.keys())[index] ?? null;
      },
      contains(name: string): boolean {
        return self.stores.has(name);
      },
    } as DOMStringList;
  }

  createObjectStore(name: string, options?: { keyPath?: string }): void {
    if (this.stores.has(name)) {
      throw domErr('ConstraintError', `object store already exists: ${name}`);
    }
    this.stores.set(name, new Map());
    if (options?.keyPath) {
      this.keyPaths.set(name, options.keyPath);
    }
  }

  transaction(storeNames: string | string[], mode: string): FakeIDBTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeIDBTransaction(this, names, mode);
  }
}

export class FakeIDBFactory {
  databases = new Map<string, FakeIDBDatabase>();

  open(name: string): FakeIDBRequest<FakeIDBDatabase> {
    const req = new FakeIDBRequest<FakeIDBDatabase>();
    queueMicrotask(() => {
      let db = this.databases.get(name);
      const isNew = !db;
      if (!db) {
        db = new FakeIDBDatabase(name);
        this.databases.set(name, db);
      }
      req.result = db;
      if (isNew) {
        req.onupgradeneeded?.(null);
      }
      req.onsuccess?.(null);
    });
    return req;
  }

  deleteDatabase(name: string): void {
    this.databases.delete(name);
  }
}
