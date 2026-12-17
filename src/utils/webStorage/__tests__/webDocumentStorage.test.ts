/**
 * TASK-209 — webDocumentStorage facade tests: the four acceptance flows from
 * the task (create/open/save/delete round-trip, PDF byte-range slicing, WAL
 * replay after simulated uncheckpointed writes, multi-tab lock conflict), plus
 * atomic-checkpoint crash behavior, backup export/import and persistence/quota.
 *
 * The facade is driven with an OpfsDocumentStore over in-memory fakes (the
 * store structurally satisfies OpfsClientLike), so no Worker/OPFS is needed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpfsDocumentStore, type OpfsCoreDeps } from '../opfsCore';
import {
  OPFS_POINTER_FILE,
  OPFS_STROKES_FILE,
  OPFS_TILES_DIR,
  OPFS_WAL_FILE,
  WEB_STORAGE_SCHEMA_VERSION,
  WebStorageLockConflictError,
  manifestFileName,
} from '../types';
import { createWebDocumentStorage, WebDocumentStorage } from '../webDocumentStorage';
import {
  WAL_ENTRY_LAYER_MUTATION,
  WAL_ENTRY_VECTOR_STROKE,
  formatWalFrame,
} from '../walFormat';
import { resetCatalogDbCache } from '../catalog';
import { FakeIDBFactory, FakeLockManager, FakeOpfsDir } from './fakes';

function makeClock(): () => number {
  let t = 1_700_000_000_000;
  return () => (t += 1000);
}

function makeStore(locks: FakeLockManager | null, root: FakeOpfsDir): OpfsDocumentStore {
  const deps: OpfsCoreDeps = {
    getRootDirectory: async () => root,
    locks,
    now: makeClock(),
  };
  return new OpfsDocumentStore(deps);
}

function patternBytes(size: number, seed = 251): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7) % seed;
  return out;
}

let idbRestore: (() => void) | null = null;

function installFakeIndexedDB(): FakeIDBFactory {
  const factory = new FakeIDBFactory();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    value: factory,
    configurable: true,
    writable: true,
  });
  resetCatalogDbCache();
  idbRestore = () => {
    if (previous) {
      Object.defineProperty(globalThis, 'indexedDB', previous);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
    resetCatalogDbCache();
  };
  return factory;
}

function installFakeNavigatorStorage(storage: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage },
    configurable: true,
    writable: true,
  });
  return () => {
    if (previous) {
      Object.defineProperty(globalThis, 'navigator', previous);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  };
}

beforeEach(() => {
  installFakeIndexedDB();
});

afterEach(() => {
  idbRestore?.();
  idbRestore = null;
  vi.restoreAllMocks();
});

describe('webDocumentStorage — create/open/save/delete round-trip', () => {
  it('saves a full bundle and loads it back identically', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });

    const manifest = {
      format: 'ink-v2',
      name: 'Test Doc',
      dimensions: { width: 1920, height: 1080, dpi: 300 },
      layers: [{ id: 'layer-1', name: 'Ink' }],
    };
    const strokes = { layerId: 'layer-1', strokes: [{ points: [1, 2, 3] }] };
    const tiles = {
      'layer-1/0_0.bin': patternBytes(512),
      'layer-1/1_0.bin': patternBytes(256, 253),
    };
    const pdf = patternBytes(64 * 1024);

    const saved = await storage.saveDocument('doc-roundtrip', {
      title: 'Round Trip',
      manifest,
      strokes,
      tiles,
      pdf,
      meta: { source: 'unit-test' },
    });
    expect(saved.seq).toBe(1);

    const loaded = await storage.loadDocument('doc-roundtrip');
    expect(loaded).not.toBeNull();
    expect(loaded!.manifest).toEqual(manifest);
    expect(loaded!.strokes).toEqual(strokes);
    expect(Object.keys(loaded!.tiles).sort()).toEqual(
      [`${OPFS_TILES_DIR}/layer-1/0_0.bin`, `${OPFS_TILES_DIR}/layer-1/1_0.bin`].sort()
    );
    expect(loaded!.tiles[`${OPFS_TILES_DIR}/layer-1/0_0.bin`]).toEqual(tiles['layer-1/0_0.bin']);
    expect(loaded!.hasPdf).toBe(true);
    expect(loaded!.pdfSize).toBe(pdf.byteLength);

    // Catalog index entry (docId/title/updatedAt/schemaVersion/meta).
    const entry = await storage.getDocument('doc-roundtrip');
    expect(entry).not.toBeNull();
    expect(entry!.title).toBe('Round Trip');
    expect(entry!.schemaVersion).toBe(WEB_STORAGE_SCHEMA_VERSION);
    expect(entry!.updatedAt).toBe(saved.updatedAt);
    expect(entry!.meta).toEqual({ source: 'unit-test' });

    // A second save updates in place (seq increments, catalog title kept).
    const saved2 = await storage.saveDocument('doc-roundtrip', { manifest });
    expect(saved2.seq).toBe(2);
    const entry2 = await storage.getDocument('doc-roundtrip');
    expect(entry2!.title).toBe('Round Trip');
    const loaded2 = await storage.loadDocument('doc-roundtrip');
    expect(loaded2!.manifestFile).toBe(manifestFileName(2));
    expect(loaded2!.manifest).toEqual(manifest);

    // Delete removes bytes + catalog entry.
    await storage.deleteDocument('doc-roundtrip');
    expect(await storage.loadDocument('doc-roundtrip')).toBeNull();
    expect(await storage.getDocument('doc-roundtrip')).toBeNull();
    expect(await storage.listDocuments()).toEqual([]);
  });

  it('loadDocument returns null for an unknown docId', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    expect(await storage.loadDocument('nope')).toBeNull();
  });

  it('lists documents newest-first from the catalog', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-a', { title: 'A', manifest: { v: 1 } });
    await storage.saveDocument('doc-b', { title: 'B', manifest: { v: 2 } });
    const docs = await storage.listDocuments();
    expect(docs.map((d) => d.docId)).toEqual(['doc-b', 'doc-a']);
  });
});

describe('webDocumentStorage — TASK-210 web recovery / WAL replay on reopen', () => {
  it('replays uncheckpointed vector-stroke WAL entries on top of the committed manifest + snapshot', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const manifest = {
      sessionId: 'doc-replay',
      layers: [{ id: 'layer-1', name: 'Ink', vectorStrokes: [] as unknown[] }],
    };
    const ink = patternBytes(96);
    const saved = await storage.saveDocument('doc-replay', {
      title: 'Replay',
      manifest,
      inkBytes: ink,
    });
    expect(saved.seq).toBe(1);

    // Uncheckpointed vector-stroke delta lands in the WAL (flushed per entry).
    const stroke = { points: [1, 2, 3, 4] };
    const payload = new TextEncoder().encode(
      JSON.stringify({ layerId: 'layer-1', strokes: [stroke] })
    );
    await storage.appendWalEntry('doc-replay', WAL_ENTRY_VECTOR_STROKE, payload);

    // Reopen: the committed manifest + raster snapshot are intact...
    const loaded = await storage.loadDocument('doc-replay');
    expect(loaded!.inkBytes).toEqual(ink);
    // ...and the uncheckpointed WAL entry is still pending replay.
    const { validFrames } = await storage.readWalFrames('doc-replay');
    expect(validFrames).toHaveLength(1);
    expect(validFrames[0].entryType).toBe(WAL_ENTRY_VECTOR_STROKE);
    expect(validFrames[0].payload).toEqual(payload);

    // Simulated replay: apply the WAL'd stroke on top of the committed layer.
    const entry = JSON.parse(new TextDecoder().decode(validFrames[0].payload)) as {
      layerId: string;
      strokes: unknown[];
    };
    const layers = (loaded!.manifest as unknown as {
      layers: Array<{ id: string; vectorStrokes?: unknown[] }>;
    }).layers;
    const layer = layers.find((l) => l.id === entry.layerId)!;
    layer.vectorStrokes = [...(layer.vectorStrokes ?? []), ...entry.strokes];
    expect(layer.vectorStrokes).toHaveLength(1);
  });

  it('discard truncates the WAL back to the last checkpoint', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-discard', { title: 'D', manifest: { v: 1 } });
    await storage.appendWalEntry(
      'doc-discard',
      WAL_ENTRY_LAYER_MUTATION,
      new TextEncoder().encode(JSON.stringify({ layers: [] }))
    );
    await storage.appendWalEntry(
      'doc-discard',
      WAL_ENTRY_VECTOR_STROKE,
      new TextEncoder().encode(JSON.stringify({ layerId: 'l', strokes: [] }))
    );
    expect((await storage.readWalFrames('doc-discard')).validFrames).toHaveLength(2);
    await storage.truncateWal('doc-discard');
    expect((await storage.readWalFrames('doc-discard')).validFrames).toHaveLength(0);
  });

  it('a truncateWal checkpoint absorbs the pending WAL; later entries stay uncheckpointed', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-absorb', { title: 'A', manifest: { v: 1 } });
    await storage.appendWalEntry(
      'doc-absorb',
      WAL_ENTRY_VECTOR_STROKE,
      new TextEncoder().encode(JSON.stringify({ layerId: 'l', strokes: [1] }))
    );
    // A truncateWal checkpoint absorbs the pending WAL.
    await storage.saveDocument(
      'doc-absorb',
      { title: 'A', manifest: { v: 2 }, inkBytes: patternBytes(32) },
      { truncateWal: true }
    );
    expect((await storage.readWalFrames('doc-absorb')).validFrames).toHaveLength(0);
    // Entries appended AFTER that checkpoint are uncheckpointed (they survive).
    await storage.appendWalEntry(
      'doc-absorb',
      WAL_ENTRY_VECTOR_STROKE,
      new TextEncoder().encode(JSON.stringify({ layerId: 'l', strokes: [2] }))
    );
    expect((await storage.readWalFrames('doc-absorb')).validFrames).toHaveLength(1);
  });
});

describe('webDocumentStorage — PDF byte-range slicing', () => {
  it('reads exact byte ranges of source.pdf through the facade', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const pdf = patternBytes(256 * 1024);
    await storage.saveDocument('doc-pdf', { manifest: { v: 1 }, pdf });

    expect(await storage.getPdfSize('doc-pdf')).toBe(pdf.byteLength);

    const range = await storage.readPdfRange('doc-pdf', 1000, 500);
    expect(Array.from(range!)).toEqual(Array.from(pdf.subarray(1000, 1500)));

    const clamped = await storage.readPdfRange('doc-pdf', pdf.byteLength - 4, 1000);
    expect(clamped!.byteLength).toBe(4);

    expect(await storage.readPdfRange('doc-missing', 0, 10)).toBeNull();
  });
});

describe('webDocumentStorage — WAL replay after uncheckpointed writes', () => {
  it('survives a simulated crash: frames replay, torn tail is discarded', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(locks, root);
    const storage = createWebDocumentStorage({ client: store });

    // Checkpoint a base state, then append WAL entries WITHOUT checkpointing
    // (the crash-safe window: strokes since last checkpoint).
    await storage.saveDocument('doc-wal', { manifest: { v: 'base' } });
    const payloads = [
      new TextEncoder().encode(JSON.stringify({ stroke: 1 })),
      new TextEncoder().encode(JSON.stringify({ stroke: 2 })),
      new TextEncoder().encode(JSON.stringify({ mutation: 'layer' })),
    ];
    await storage.appendWalEntry('doc-wal', WAL_ENTRY_VECTOR_STROKE, payloads[0]);
    await storage.appendWalEntry('doc-wal', WAL_ENTRY_VECTOR_STROKE, payloads[1]);
    await storage.appendWalEntry('doc-wal', WAL_ENTRY_LAYER_MUTATION, payloads[2]);

    // Simulate a crash mid-append: a torn partial frame lands in the WAL.
    const tornFrame = formatWalFrame(WAL_ENTRY_VECTOR_STROKE, new Uint8Array([1, 2, 3, 4]));
    await store.appendBytes('doc-wal', OPFS_WAL_FILE, tornFrame.subarray(0, 8), true);

    // Simulate the tab dying at that moment: worker termination closes every
    // sync access handle AND the browser auto-releases its Web Lock —
    // closeDoc models both effects. The WAL bytes on disk survive exactly as
    // the crash left them (nothing was checkpointed).
    await store.closeDoc('doc-wal');

    // "Reload" the document with a fresh store instance (new tab/session).
    const reloaded = createWebDocumentStorage({ client: makeStore(locks, root) });
    const loaded = await reloaded.loadDocument('doc-wal');
    expect(loaded).not.toBeNull();
    expect(loaded!.walFrameCount).toBe(3);
    expect(loaded!.walCorruptedTail).toBe(true);

    // Replay: every valid frame decodes back to its original payload.
    const { validFrames } = await reloaded.readWalFrames('doc-wal');
    expect(validFrames).toHaveLength(3);
    expect(new TextDecoder().decode(validFrames[0].payload)).toBe(
      new TextDecoder().decode(payloads[0])
    );
    expect(validFrames[2].entryType).toBe(WAL_ENTRY_LAYER_MUTATION);

    // Compaction: a checkpoint with truncateWal clears the replayed WAL.
    await reloaded.saveDocument('doc-wal', { manifest: { v: 'checkpointed' } }, {
      truncateWal: true,
    });
    const after = await reloaded.readWalFrames('doc-wal');
    expect(after.validFrames).toHaveLength(0);
    expect(after.corruptedTail).toBe(false);
    const loaded2 = await reloaded.loadDocument('doc-wal');
    expect(loaded2!.walFrameCount).toBe(0);
    expect(loaded2!.manifest).toEqual({ v: 'checkpointed' });
  });

  it('flushWal is a no-op when no WAL exists yet', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-nowal', { manifest: { v: 1 } });
    await expect(storage.flushWal('doc-nowal')).resolves.toBeUndefined();
    const frames = await storage.readWalFrames('doc-nowal');
    expect(frames.validFrames).toHaveLength(0);
  });
});

describe('webDocumentStorage — multi-tab lock conflict', () => {
  it('a second tab degrades cleanly and recovers after the first closes', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = createWebDocumentStorage({ client: makeStore(locks, root) });
    const tabB = createWebDocumentStorage({ client: makeStore(locks, root) });

    await tabA.saveDocument('doc-multi', { title: 'A', manifest: { v: 'a' } });

    // Tab B tries to write the same doc while tab A holds the lock.
    await expect(
      tabB.saveDocument('doc-multi', { manifest: { v: 'b' } })
    ).rejects.toThrow(WebStorageLockConflictError);

    // Tab A is unaffected — its document still loads.
    const loaded = await tabA.loadDocument('doc-multi');
    expect(loaded!.manifest).toEqual({ v: 'a' });

    // Tab B can still READ (degraded async path) while A holds the lock.
    const pdfRangeFromB = await tabB.readPdfRange('doc-multi', 0, 10);
    expect(pdfRangeFromB).toBeNull(); // no pdf stored — but no crash either

    // Tab A closes → tab B takes over.
    await tabA.closeDocument('doc-multi');
    await tabB.saveDocument('doc-multi', { manifest: { v: 'b' } });
    const loadedB = await tabB.loadDocument('doc-multi');
    expect(loadedB!.manifest).toEqual({ v: 'b' });
  });

  it('deleteDocument surfaces LOCK_CONFLICT when the doc is open elsewhere', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = createWebDocumentStorage({ client: makeStore(locks, root) });
    const tabB = createWebDocumentStorage({ client: makeStore(locks, root) });
    await tabA.saveDocument('doc-del', { manifest: { v: 1 } });
    await expect(tabB.deleteDocument('doc-del')).rejects.toThrow(WebStorageLockConflictError);
    await tabA.closeDocument('doc-del');
    await tabB.deleteDocument('doc-del');
    expect(await tabB.loadDocument('doc-del')).toBeNull();
  });
});

describe('webDocumentStorage — atomic checkpoint crash behavior', () => {
  it('falls back to the newest parseable manifest when CURRENT is torn', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });

    await storage.saveDocument('doc-torn', { manifest: { v: 'good-v1' } });
    // Crash simulation: partial v2 manifest written, CURRENT never flipped...
    await store.writeFile('doc-torn', manifestFileName(2), new TextEncoder().encode('{"v": "par'));
    let loaded = await storage.loadDocument('doc-torn');
    expect(loaded!.manifest).toEqual({ v: 'good-v1' });
    expect(loaded!.manifestFile).toBe(manifestFileName(1));

    // ...and even a torn CURRENT still recovers via the fallback scan.
    await store.writeFile('doc-torn', OPFS_POINTER_FILE, new TextEncoder().encode('{"manif'));
    loaded = await storage.loadDocument('doc-torn');
    expect(loaded!.manifest).toEqual({ v: 'good-v1' });
    expect(loaded!.manifestFile).toBe(manifestFileName(1));
  });
});

describe('webDocumentStorage — raw backup export/import', () => {
  it('exports a bundle and imports it into a fresh storage instance', async () => {
    const rootA = new FakeOpfsDir('opfs-root');
    const storageA = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), rootA) });
    const manifest = { format: 'ink-v2', name: 'Bundle Me' };
    await storageA.saveDocument('doc-backup', {
      title: 'Bundle Me',
      manifest,
      strokes: [{ id: 's1' }],
      pdf: patternBytes(1024),
    });

    const bundle = await storageA.exportBundle('doc-backup');
    expect(bundle.byteLength).toBeGreaterThan(0);

    // Fresh origin state (site data cleared) → import the raw bundle back.
    const rootB = new FakeOpfsDir('opfs-root');
    const storageB = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), rootB) });
    const importedId = await storageB.importBundle(bundle);
    expect(importedId).toBe('doc-backup');

    const loaded = await storageB.loadDocument('doc-backup');
    expect(loaded!.manifest).toEqual(manifest);
    expect(loaded!.strokes).toEqual([{ id: 's1' }]);
    expect(loaded!.hasPdf).toBe(true);
    const entry = await storageB.getDocument('doc-backup');
    expect(entry!.title).toBe('Bundle Me');
  });

  it('rejects a corrupted bundle', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-corrupt', { manifest: { v: 1 } });
    const bundle = storage.exportBundle('doc-corrupt');
    const bytes = await bundle;
    // Flip a payload byte → CRC mismatch.
    bytes[bytes.length - 20] ^= 0xff;
    await expect(storage.importBundle(bytes)).rejects.toThrow(/CRC|corrupt|mismatch/i);
  });

  it('exportBundle throws NOT_FOUND for an unknown docId', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await expect(storage.exportBundle('ghost')).rejects.toThrow(/no stored document/i);
  });
});

describe('webDocumentStorage — persistence + quota', () => {
  it('init() requests persistence and surfaces the quota estimate with warning', async () => {
    const persistSpy = vi.fn(async () => true);
    const estimateSpy = vi.fn(async () => ({ usage: 900, quota: 1000 }));
    const restore = installFakeNavigatorStorage({ persist: persistSpy, estimate: estimateSpy });
    try {
      const root = new FakeOpfsDir('opfs-root');
      const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
      const result = await storage.init();
      expect(persistSpy).toHaveBeenCalled();
      expect(result.persisted).toBe(true);
      expect(result.estimate).toEqual({ usage: 900, quota: 1000, warn: true });
    } finally {
      restore();
    }
  });

  it('quota below the warning ratio reports warn=false', async () => {
    const restore = installFakeNavigatorStorage({
      persist: async () => false,
      estimate: async () => ({ usage: 10, quota: 1000 }),
    });
    try {
      const root = new FakeOpfsDir('opfs-root');
      const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
      const estimate = await storage.getEstimate();
      expect(estimate).toEqual({ usage: 10, quota: 1000, warn: false });
    } finally {
      restore();
    }
  });

  it('the first write requests persistence exactly once', async () => {
    const persistSpy = vi.fn(async () => true);
    const restore = installFakeNavigatorStorage({ persist: persistSpy, estimate: async () => ({}) });
    try {
      const root = new FakeOpfsDir('opfs-root');
      const storage: WebDocumentStorage = createWebDocumentStorage({
        client: makeStore(new FakeLockManager(), root),
      });
      await storage.saveDocument('doc-persist', { manifest: { v: 1 } });
      await storage.saveDocument('doc-persist', { manifest: { v: 2 } });
      expect(persistSpy).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('works without navigator.storage at all (graceful degradation)', async () => {
    const restore = installFakeNavigatorStorage(undefined);
    try {
      const root = new FakeOpfsDir('opfs-root');
      const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
      const result = await storage.init();
      expect(result.persisted).toBe(false);
      expect(result.estimate).toBeNull();
      await storage.saveDocument('doc-nostorage', { manifest: { v: 1 } });
      expect(await storage.loadDocument('doc-nostorage')).not.toBeNull();
    } finally {
      restore();
    }
  });
});

describe('webDocumentStorage — strokes file convention', () => {
  it('stores vector strokes under strokes.json in the existing JSON format', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });
    const strokes = { layerId: 'l1', strokes: [{ points: [1, 2] }] };
    await storage.saveDocument('doc-strokes', { manifest: { v: 1 }, strokes });
    const raw = await store.readFile('doc-strokes', OPFS_STROKES_FILE);
    expect(JSON.parse(new TextDecoder().decode(raw!))).toEqual(strokes);
  });
});
