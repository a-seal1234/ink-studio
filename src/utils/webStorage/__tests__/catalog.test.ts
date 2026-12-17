/**
 * TASK-209 — IndexedDB catalog tests (fake IDB): CRUD, newest-first ordering,
 * and graceful degradation when IndexedDB is unavailable.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearCatalog,
  deleteCatalogEntry,
  getCatalogEntry,
  isCatalogSupported,
  listCatalogEntries,
  putCatalogEntry,
  resetCatalogDbCache,
} from '../catalog';
import { WEB_STORAGE_SCHEMA_VERSION, WebStorageError } from '../types';
import { FakeIDBFactory } from './fakes';

let restore: (() => void) | null = null;

function installFakeIndexedDB(): FakeIDBFactory {
  const factory = new FakeIDBFactory();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    value: factory,
    configurable: true,
    writable: true,
  });
  resetCatalogDbCache();
  restore = () => {
    if (previous) {
      Object.defineProperty(globalThis, 'indexedDB', previous);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
    resetCatalogDbCache();
  };
  return factory;
}

beforeEach(() => {
  installFakeIndexedDB();
});

afterEach(() => {
  restore?.();
  restore = null;
});

describe('webStorage catalog (IndexedDB)', () => {
  it('reports support when indexedDB exists', () => {
    expect(isCatalogSupported()).toBe(true);
  });

  it('puts and gets an entry round-trip (incl. thumbnail bytes)', async () => {
    const thumbnail = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await putCatalogEntry({
      docId: 'doc-1',
      title: 'Catalog Doc',
      updatedAt: 1234,
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail,
      meta: { tag: 'test' },
    });
    const entry = await getCatalogEntry('doc-1');
    expect(entry).not.toBeNull();
    expect(entry!.title).toBe('Catalog Doc');
    expect(entry!.updatedAt).toBe(1234);
    expect(entry!.thumbnail).toEqual(thumbnail);
    expect(entry!.meta).toEqual({ tag: 'test' });
  });

  it('defaults schemaVersion when omitted', async () => {
    await putCatalogEntry({
      docId: 'doc-default',
      title: 'D',
      updatedAt: 1,
      schemaVersion: 0,
    });
    const entry = await getCatalogEntry('doc-default');
    expect(entry!.schemaVersion).toBe(WEB_STORAGE_SCHEMA_VERSION);
  });

  it('lists entries newest-first', async () => {
    await putCatalogEntry({ docId: 'a', title: 'A', updatedAt: 100, schemaVersion: 1 });
    await putCatalogEntry({ docId: 'b', title: 'B', updatedAt: 300, schemaVersion: 1 });
    await putCatalogEntry({ docId: 'c', title: 'C', updatedAt: 200, schemaVersion: 1 });
    const entries = await listCatalogEntries();
    expect(entries.map((e) => e.docId)).toEqual(['b', 'c', 'a']);
  });

  it('deletes and clears entries', async () => {
    await putCatalogEntry({ docId: 'x', title: 'X', updatedAt: 1, schemaVersion: 1 });
    await putCatalogEntry({ docId: 'y', title: 'Y', updatedAt: 2, schemaVersion: 1 });
    await deleteCatalogEntry('x');
    expect(await getCatalogEntry('x')).toBeNull();
    expect((await listCatalogEntries()).map((e) => e.docId)).toEqual(['y']);
    await clearCatalog();
    expect(await listCatalogEntries()).toEqual([]);
  });

  it('getCatalogEntry returns null for unknown ids', async () => {
    expect(await getCatalogEntry('ghost')).toBeNull();
  });

  it('degrades with UNSUPPORTED when indexedDB is unavailable', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    delete (globalThis as Record<string, unknown>).indexedDB;
    resetCatalogDbCache();
    try {
      expect(isCatalogSupported()).toBe(false);
      await expect(
        putCatalogEntry({ docId: 'z', title: 'Z', updatedAt: 1, schemaVersion: 1 })
      ).rejects.toThrow(WebStorageError);
    } finally {
      if (previous) {
        Object.defineProperty(globalThis, 'indexedDB', previous);
      }
      resetCatalogDbCache();
    }
  });
});
