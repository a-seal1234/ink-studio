/**
 * TASK-209 — opfsCore tests: file round-trips, PDF byte-range slicing, WAL
 * append/flush/truncate, atomic pointer-swap checkpoints (incl. crash
 * simulation), recursive delete, and the Web Locks multi-tab guard.
 */

import { describe, expect, it } from 'vitest';
import { OpfsDocumentStore, type OpfsCoreDeps } from '../opfsCore';
import {
  OPFS_PDF_FILE,
  OPFS_POINTER_FILE,
  OPFS_WAL_FILE,
  WebStorageLockConflictError,
  manifestFileName,
  snapshotFileName,
} from '../types';
import { FakeLockManager, FakeOpfsDir, FakeOpfsFile } from './fakes';

function makeClock(): () => number {
  let t = 1_700_000_000_000;
  return () => (t += 1000);
}

function makeStore(
  locks: FakeLockManager | null,
  root?: FakeOpfsDir
): { store: OpfsDocumentStore; root: FakeOpfsDir } {
  const fakeRoot = root ?? new FakeOpfsDir('opfs-root');
  const deps: OpfsCoreDeps = {
    getRootDirectory: async () => fakeRoot,
    locks,
    now: makeClock(),
  };
  return { store: new OpfsDocumentStore(deps), root: fakeRoot };
}

/** Navigate the fake OPFS tree to a file handle (for read-path observability). */
function fakeFileAt(root: FakeOpfsDir, ...segments: string[]): FakeOpfsFile {
  let current: FakeOpfsDir | FakeOpfsFile = root;
  for (const segment of segments) {
    const child: FakeOpfsDir | FakeOpfsFile | undefined = (current as FakeOpfsDir).children.get(
      segment
    );
    if (!child) {
      throw new Error(`fake tree missing segment "${segment}" in ${segments.join('/')}`);
    }
    current = child;
  }
  if (!(current instanceof FakeOpfsFile)) {
    throw new Error(`fake tree node is not a file: ${segments.join('/')}`);
  }
  return current;
}

function patternBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = i % 251;
  return out;
}

describe('opfsCore — file round-trips', () => {
  it('writes and reads back bytes, including nested relative paths', async () => {
    const { store } = makeStore(new FakeLockManager());
    const bytes = patternBytes(4096);
    await store.writeFile('doc-1', 'tiles/layer1/0_0.bin', bytes);
    const read = await store.readFile('doc-1', 'tiles/layer1/0_0.bin');
    expect(read).not.toBeNull();
    expect(Array.from(read!.subarray(0, 64))).toEqual(Array.from(bytes.subarray(0, 64)));
    expect(read!.byteLength).toBe(4096);
  });

  it('writeFile replaces existing content (no stale tail)', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.writeFile('doc-1', 'a.bin', patternBytes(1000));
    await store.writeFile('doc-1', 'a.bin', patternBytes(10));
    const read = await store.readFile('doc-1', 'a.bin');
    expect(read!.byteLength).toBe(10);
  });

  it('readFile returns null for missing files/directories', async () => {
    const { store } = makeStore(new FakeLockManager());
    expect(await store.readFile('doc-1', 'nope.bin')).toBeNull();
    expect(await store.readFile('missing-doc', 'nope.bin')).toBeNull();
  });

  it('lists files recursively', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.writeFile('doc-1', 'CURRENT', new Uint8Array([1]));
    await store.writeFile('doc-1', 'tiles/a/1.bin', new Uint8Array([2]));
    await store.writeFile('doc-1', 'tiles/b/2.bin', new Uint8Array([3]));
    const files = (await store.listFiles('doc-1')).sort();
    expect(files).toEqual(['CURRENT', 'tiles/a/1.bin', 'tiles/b/2.bin']);
  });
});

describe('opfsCore — PDF byte-range reads', () => {
  it('slices exact ranges from a large file without loading it whole', async () => {
    const { store } = makeStore(new FakeLockManager());
    const pdf = patternBytes(1024 * 1024);
    await store.writeFile('doc-1', OPFS_PDF_FILE, pdf);

    const head = await store.readRange('doc-1', OPFS_PDF_FILE, 0, 100);
    expect(head!.byteLength).toBe(100);
    expect(Array.from(head!)).toEqual(Array.from(pdf.subarray(0, 100)));

    const middle = await store.readRange('doc-1', OPFS_PDF_FILE, 512 * 1024, 256);
    expect(Array.from(middle!)).toEqual(
      Array.from(pdf.subarray(512 * 1024, 512 * 1024 + 256))
    );

    // Range past EOF clamps to the file end.
    const tail = await store.readRange('doc-1', OPFS_PDF_FILE, pdf.byteLength - 10, 1000);
    expect(tail!.byteLength).toBe(10);
    expect(Array.from(tail!)).toEqual(Array.from(pdf.subarray(pdf.byteLength - 10)));

    // Offset past EOF → empty.
    const beyond = await store.readRange('doc-1', OPFS_PDF_FILE, pdf.byteLength + 5, 100);
    expect(beyond!.byteLength).toBe(0);

    // Zero/negative length → empty, negative offset → error.
    expect((await store.readRange('doc-1', OPFS_PDF_FILE, 0, 0))!.byteLength).toBe(0);
    await expect(store.readRange('doc-1', OPFS_PDF_FILE, -1, 10)).rejects.toThrow();
  });

  it('readRange returns null for a missing file', async () => {
    const { store } = makeStore(new FakeLockManager());
    expect(await store.readRange('doc-1', OPFS_PDF_FILE, 0, 10)).toBeNull();
  });

  it('readRange still works in degraded mode when the lock is held elsewhere', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = makeStore(locks, root);
    const tabB = makeStore(locks, root);
    const pdf = patternBytes(2048);
    await tabA.store.writeFile('doc-1', OPFS_PDF_FILE, pdf);
    // Tab A holds the write session (lock) — tab B must degrade, not crash.
    await tabA.store.writeFile('doc-1', 'marker.bin', new Uint8Array([9]));
    const slice = await tabB.store.readRange('doc-1', OPFS_PDF_FILE, 100, 50);
    expect(Array.from(slice!)).toEqual(Array.from(pdf.subarray(100, 150)));
  });

  it('degraded range read materializes ONLY the requested range (File.slice path)', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = makeStore(locks, root);
    const tabB = makeStore(locks, root);
    const pdf = patternBytes(2 * 1024 * 1024);
    await tabA.store.writeFile('doc-1', OPFS_PDF_FILE, pdf);
    // Tab A holds the write lock → tab B takes the degraded async path.
    await tabA.store.writeFile('doc-1', 'marker.bin', new Uint8Array([9]));

    const file = fakeFileAt(root, 'inkstudio', 'docs', 'doc-1', 'source.pdf');
    file.wholeArrayBufferReads = 0;
    file.rangeReads.length = 0;

    const slice = await tabB.store.readRange('doc-1', OPFS_PDF_FILE, 1_000_000, 500);
    expect(slice!.byteLength).toBe(500);
    expect(Array.from(slice!)).toEqual(Array.from(pdf.subarray(1_000_000, 1_000_500)));

    // The decisive assertions: the 2 MB file was NEVER materialized whole —
    // only the 500-byte range hit RAM (Blob/File.slice semantics).
    expect(file.wholeArrayBufferReads).toBe(0);
    expect(file.rangeReads).toEqual([{ start: 1_000_000, end: 1_000_500 }]);

    // Range past EOF clamps like Blob.slice (and still range-only).
    const tail = await tabB.store.readRange('doc-1', OPFS_PDF_FILE, pdf.byteLength - 10, 1000);
    expect(tail!.byteLength).toBe(10);
    expect(file.rangeReads[file.rangeReads.length - 1]).toEqual({
      start: pdf.byteLength - 10,
      end: pdf.byteLength,
    });
    expect(file.wholeArrayBufferReads).toBe(0);
  });
});

describe('opfsCore — WAL append / flush / truncate', () => {
  it('appends frames at EOF with explicit flush', async () => {
    const { store } = makeStore(new FakeLockManager());
    const f1 = new Uint8Array([0x49, 0x4e, 0x4b, 0x57, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0xaa]);
    const f2 = new Uint8Array([0x49, 0x4e, 0x4b, 0x57, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0xbb]);
    const size1 = await store.appendBytes('doc-1', OPFS_WAL_FILE, f1, true);
    const size2 = await store.appendBytes('doc-1', OPFS_WAL_FILE, f2, true);
    expect(size1).toBe(f1.byteLength);
    expect(size2).toBe(f1.byteLength + f2.byteLength);
    const wal = await store.readFile('doc-1', OPFS_WAL_FILE);
    expect(Array.from(wal!)).toEqual([...Array.from(f1), ...Array.from(f2)]);
  });

  it('truncateFile empties the WAL; missing files are tolerated', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.appendBytes('doc-1', OPFS_WAL_FILE, new Uint8Array([1, 2, 3]));
    await store.truncateFile('doc-1', OPFS_WAL_FILE, 0);
    const wal = await store.readFile('doc-1', OPFS_WAL_FILE);
    expect(wal!.byteLength).toBe(0);
    // No error for files that were never created.
    await expect(store.truncateFile('doc-1', 'never.bin', 0)).resolves.toBeUndefined();
    await expect(store.flushFile('doc-1', 'never.bin')).resolves.toBeUndefined();
  });

  it('fileSize reports null for missing files', async () => {
    const { store } = makeStore(new FakeLockManager());
    expect(await store.fileSize('doc-1', OPFS_PDF_FILE)).toBeNull();
    await store.writeFile('doc-1', OPFS_PDF_FILE, patternBytes(77));
    expect(await store.fileSize('doc-1', OPFS_PDF_FILE)).toBe(77);
  });
});

describe('opfsCore — atomic checkpoints (pointer swap)', () => {
  it('increments seq, writes the manifest file and flips CURRENT', async () => {
    const { store } = makeStore(new FakeLockManager());
    const r1 = await store.checkpoint('doc-1', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ v: 1 })),
    });
    expect(r1.seq).toBe(1);
    expect(r1.manifestFile).toBe(manifestFileName(1));

    const r2 = await store.checkpoint('doc-1', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ v: 2 })),
    });
    expect(r2.seq).toBe(2);
    expect(r2.manifestFile).toBe(manifestFileName(2));

    const pointer = await store.readPointer('doc-1');
    expect(pointer!.manifest).toBe(manifestFileName(2));
    expect(pointer!.seq).toBe(2);

    const manifest = await store.readFile('doc-1', r2.manifestFile);
    expect(JSON.parse(new TextDecoder().decode(manifest!))).toEqual({ v: 2 });
  });

  it('compaction removes superseded manifests after the pointer swap', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-1', { manifestBytes: new Uint8Array([1]) });
    await store.checkpoint('doc-1', { manifestBytes: new Uint8Array([2]) });
    await store.checkpoint('doc-1', { manifestBytes: new Uint8Array([3]) });
    const files = (await store.listFiles('doc-1')).sort();
    expect(files).toEqual([OPFS_POINTER_FILE, manifestFileName(3)]);
  });

  it('checkpoint with truncateWal empties the WAL only after the swap', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.appendBytes('doc-1', OPFS_WAL_FILE, new Uint8Array([1, 2, 3, 4]));
    await store.checkpoint('doc-1', {
      manifestBytes: new Uint8Array([9]),
      truncateWal: true,
    });
    const wal = await store.readFile('doc-1', OPFS_WAL_FILE);
    expect(wal!.byteLength).toBe(0);
  });

  it('readPointer returns null on a torn (crash mid-swap) pointer', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-1', { manifestBytes: new Uint8Array([1]) });
    // Simulate a crash mid pointer-write: torn JSON in CURRENT.
    await store.writeFile('doc-1', OPFS_POINTER_FILE, new TextEncoder().encode('{"manif'));
    expect(await store.readPointer('doc-1')).toBeNull();
  });

  it('a crash before the pointer swap leaves the previous manifest valid', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-1', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ v: 'good' })),
    });
    // Crash simulation: a partial next manifest exists but CURRENT never flipped.
    await store.writeFile('doc-1', manifestFileName(2), new TextEncoder().encode('{"v": "trun'));
    const pointer = await store.readPointer('doc-1');
    expect(pointer!.manifest).toBe(manifestFileName(1));
    const manifest = await store.readFile('doc-1', pointer!.manifest);
    expect(JSON.parse(new TextDecoder().decode(manifest!))).toEqual({ v: 'good' });
  });
});

describe('opfsCore — TASK-210 .ink snapshot atomicity', () => {
  // Distinct bytes per generation so a stale snapshot is distinguishable.
  const snapBytes = (seed: number): Uint8Array => {
    const b = patternBytes(64);
    b[0] = seed;
    return b;
  };
  const docDirOf = (root: FakeOpfsDir, docId: string): FakeOpfsDir =>
    (((root.children.get('inkstudio') as FakeOpfsDir).children.get('docs') as FakeOpfsDir)
      .children.get(docId) as FakeOpfsDir);

  it('checkpoint with a snapshot writes the file and CURRENT references it', async () => {
    const { store, root } = makeStore(new FakeLockManager());
    const r = await store.checkpoint('doc-snap', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ v: 1 })),
      snapshotBytes: snapBytes(1),
      truncateWal: true,
    });
    expect(r.seq).toBe(1);
    expect(r.snapshotFile).toBe(snapshotFileName(1));
    const pointer = await store.readPointer('doc-snap');
    expect(pointer!.snapshot).toBe(snapshotFileName(1));
    expect(await store.readFile('doc-snap', snapshotFileName(1))).toEqual(snapBytes(1));
    expect(docDirOf(root, 'doc-snap').children.has(snapshotFileName(1))).toBe(true);
  });

  it('compaction deletes superseded snapshots after the pointer swap', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-snap', { manifestBytes: new Uint8Array([1]), snapshotBytes: snapBytes(1) });
    await store.checkpoint('doc-snap', { manifestBytes: new Uint8Array([2]), snapshotBytes: snapBytes(2) });
    await store.checkpoint('doc-snap', { manifestBytes: new Uint8Array([3]), snapshotBytes: snapBytes(3) });
    const files = (await store.listFiles('doc-snap')).sort();
    expect(files).toEqual([OPFS_POINTER_FILE, manifestFileName(3), snapshotFileName(3)].sort());
  });

  it('a crash before the pointer swap leaves the previous snapshot + manifest valid', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-snap', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ v: 'good' })),
      snapshotBytes: snapBytes(11),
    });
    // Crash simulation: a partial next snapshot exists but CURRENT never flipped.
    await store.writeFile('doc-snap', snapshotFileName(2), new Uint8Array([9, 9, 9]));
    const pointer = await store.readPointer('doc-snap');
    expect(pointer!.manifest).toBe(manifestFileName(1));
    expect(pointer!.snapshot).toBe(snapshotFileName(1));
    expect(await store.readFile('doc-snap', pointer!.snapshot!)).toEqual(snapBytes(11));
  });

  it('a failed snapshot write rejects the checkpoint and leaves the WAL + pointer intact', async () => {
    const { store, root } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-snap', { manifestBytes: new Uint8Array([1]), snapshotBytes: snapBytes(1) });
    // Hold a sync handle on the NEXT snapshot file so the checkpoint's write hits
    // NoModificationAllowedError — simulates a failed raster snapshot write.
    const heldFile = (await docDirOf(root, 'doc-snap').getFileHandle(snapshotFileName(2), {
      create: true,
    })) as FakeOpfsFile;
    await heldFile.createSyncAccessHandle(); // intentionally NOT closed
    const walBytes = new Uint8Array([7, 7, 7, 7]);
    await store.appendBytes('doc-snap', OPFS_WAL_FILE, walBytes);
    await expect(
      store.checkpoint('doc-snap', {
        manifestBytes: new Uint8Array([2]),
        snapshotBytes: snapBytes(2),
        truncateWal: true,
      })
    ).rejects.toThrow();
    // The snapshot write failed BEFORE the pointer swap → WAL not truncated,
    // pointer not flipped, previous raster still referenced.
    expect(await store.readFile('doc-snap', OPFS_WAL_FILE)).toEqual(walBytes);
    const pointer = await store.readPointer('doc-snap');
    expect(pointer!.seq).toBe(1);
    expect(pointer!.snapshot).toBe(snapshotFileName(1));
  });

  it('a metadata-only checkpoint (no snapshot) preserves the existing snapshot', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.checkpoint('doc-snap', {
      manifestBytes: new Uint8Array([1]),
      snapshotBytes: snapBytes(1),
    });
    // A future metadata-only checkpoint must NOT destroy the last good raster
    // (the keepFile===null guard skips snapshot deletion).
    await store.checkpoint('doc-snap', {
      manifestBytes: new Uint8Array([2]),
      truncateWal: true,
    });
    const pointer = await store.readPointer('doc-snap');
    expect(pointer!.snapshot ?? null).toBeNull(); // metadata-only pointer carries no snapshot
    expect((await store.listFiles('doc-snap')).includes(snapshotFileName(1))).toBe(true);
  });
});

describe('opfsCore — delete', () => {
  it('removes the whole document directory recursively', async () => {
    const { store } = makeStore(new FakeLockManager());
    await store.writeFile('doc-1', 'tiles/a/1.bin', new Uint8Array([1]));
    await store.writeFile('doc-1', OPFS_WAL_FILE, new Uint8Array([2]));
    await store.checkpoint('doc-1', { manifestBytes: new Uint8Array([3]) });
    await store.deleteDoc('doc-1');
    expect(await store.listFiles('doc-1')).toEqual([]);
    expect(await store.readFile('doc-1', OPFS_POINTER_FILE)).toBeNull();
    // Deleting a missing document is a no-op.
    await expect(store.deleteDoc('doc-1')).resolves.toBeUndefined();
  });
});

describe('opfsCore — Web Locks multi-tab guard', () => {
  it('a second context degrades with LOCK_CONFLICT instead of crashing', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = makeStore(locks, root);
    const tabB = makeStore(locks, root);

    // Tab A opens the document for writing (acquires the lock + handles).
    await tabA.store.writeFile('doc-1', 'a.bin', new Uint8Array([1]));
    expect(await tabA.store.heldDocIds()).toEqual(['doc-1']);
    expect(locks.isHeld('inkstudio-opfs:doc-1')).toBe(true);

    // Tab B tries to write → clean conflict error (no NoModificationAllowedError).
    await expect(tabB.store.writeFile('doc-1', 'b.bin', new Uint8Array([2]))).rejects.toThrow(
      WebStorageLockConflictError
    );
    // Tab A's data is untouched.
    const a = await tabA.store.readFile('doc-1', 'a.bin');
    expect(Array.from(a!)).toEqual([1]);

    // Tab B releases nothing it holds; after Tab A closes, Tab B can write.
    await tabA.store.closeDoc('doc-1');
    expect(locks.isHeld('inkstudio-opfs:doc-1')).toBe(false);
    await tabB.store.writeFile('doc-1', 'b.bin', new Uint8Array([2]));
    const b = await tabB.store.readFile('doc-1', 'b.bin');
    expect(Array.from(b!)).toEqual([2]);
  });

  it('tab death (force lock release) lets another tab take over', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = makeStore(locks, root);
    const tabB = makeStore(locks, root);
    await tabA.store.writeFile('doc-1', 'a.bin', new Uint8Array([1]));
    // Simulate tab A dying: its worker (and handles) are gone, locks auto-released.
    locks.forceRelease('inkstudio-opfs:doc-1');
    // Tab B takes over cleanly.
    await tabB.store.writeFile('doc-1', 'b.bin', new Uint8Array([2]));
    expect(await tabB.store.readFile('doc-1', 'b.bin')).toEqual(new Uint8Array([2]));
  });

  it('without a lock manager, a second sync-handle opener hits NoModificationAllowedError', async () => {
    // Documents WHY the Web Locks guard exists: unguarded, two contexts opening
    // handles on the same file crash with NoModificationAllowedError.
    const root = new FakeOpfsDir('opfs-root');
    const storeA = makeStore(null, root);
    const storeB = makeStore(null, root);
    await storeA.store.writeFile('doc-1', 'a.bin', new Uint8Array([1]));
    // storeA still holds its session handle for a.bin... use a different file
    // to prove the per-file ownership rule, then the same-file rule:
    await storeB.store.writeFile('doc-1', 'b.bin', new Uint8Array([2]));
    // Same file from the second store → the fake (like real OPFS) refuses:
    await expect(storeB.store.writeFile('doc-1', 'a.bin', new Uint8Array([3]))).rejects.toMatchObject(
      { name: 'NoModificationAllowedError' }
    );
  });
});

describe('opfsCore — bundle export/import files', () => {
  it('exports every document file and re-imports into a fresh store', async () => {
    const locks = new FakeLockManager();
    const rootA = new FakeOpfsDir('opfs-root');
    const tabA = makeStore(locks, rootA);
    await tabA.store.writeFile('doc-1', 'tiles/a/1.bin', patternBytes(128));
    await tabA.store.checkpoint('doc-1', {
      manifestBytes: new TextEncoder().encode(JSON.stringify({ hello: 'world' })),
    });
    await tabA.store.appendBytes('doc-1', OPFS_WAL_FILE, new Uint8Array([7, 7]));

    const files = await tabA.store.exportDocFiles('doc-1');
    expect(Object.keys(files).sort()).toEqual(
      [OPFS_POINTER_FILE, OPFS_WAL_FILE, manifestFileName(1), 'tiles/a/1.bin'].sort()
    );

    const rootB = new FakeOpfsDir('opfs-root');
    const tabB = makeStore(new FakeLockManager(), rootB);
    await tabB.store.importDocFiles('doc-2', files);
    expect(await tabB.store.readFile('doc-2', manifestFileName(1))).not.toBeNull();
    expect((await tabB.store.readFile('doc-2', 'tiles/a/1.bin'))!.byteLength).toBe(128);
    expect(await tabB.store.readPointer('doc-2')).not.toBeNull();
  });

  it('rejects unsafe bundle paths on import', async () => {
    const { store } = makeStore(new FakeLockManager());
    await expect(
      store.importDocFiles('doc-1', { '../escape.bin': new Uint8Array([1]) })
    ).rejects.toThrow(/unsafe bundle path/);
  });
});
