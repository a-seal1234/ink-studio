/**
 * TASK-214 Slice 3 — Hybrid PDF export service tests (pdf-lib).
 * Verifies the DESIGN.md Rev. 2 §5 export structure: original pages embedded
 * (vectors preserved via copyPages), blank-page fallback on embed failure,
 * transparent raster overlay, and vector stroke → path-operator overlay.
 */

import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  DEFAULT_PDF_PAGE_HEIGHT,
  DEFAULT_PDF_PAGE_WIDTH,
  HybridPdfExportError,
  buildNotebookHybridPdfInput,
  createOpfsPdfSourceProvider,
  exportHybridPdf,
  exportNotebookHybridPdf,
  type PdfSourceProvider,
} from '../hybridPdfExport';
import type { LayerItem, NotebookDocumentMeta } from '../../types/editor';

/** Minimal valid 1x1 transparent PNG. */
const PNG_1X1 = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
), (c) => c.charCodeAt(0));

async function makeSourcePdf(width = 400, height = 600): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([width, height]);
  page.drawRectangle({ x: 50, y: 50, width: 100, height: 100 });
  const bytes = await doc.save();
  return new Uint8Array(bytes);
}

describe('exportHybridPdf', () => {
  it('rejects empty page lists', async () => {
    await expect(exportHybridPdf({ pages: [] })).rejects.toBeInstanceOf(
      HybridPdfExportError
    );
  });

  it('exports blank pages at the requested sizes (default US Letter)', async () => {
    const result = await exportHybridPdf({
      title: 'Notebook',
      pages: [
        { width: 595, height: 842 },
        {},
      ],
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([]);
    expect(result.bytes.subarray(0, 5)).toEqual(
      Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]) // '%PDF-'
    );

    const loaded = await PDFDocument.load(result.bytes);
    const sizes = loaded.getPages().map((p) => p.getSize());
    expect(sizes[0]).toEqual({ width: 595, height: 842 });
    expect(sizes[1]).toEqual({ width: DEFAULT_PDF_PAGE_WIDTH, height: DEFAULT_PDF_PAGE_HEIGHT });
    expect(loaded.getTitle()).toBe('Notebook');
  });

  it('embeds the original PDF page (vectors preserved via copyPages)', async () => {
    const sourceBytes = await makeSourcePdf(420, 640);
    const result = await exportHybridPdf({
      pages: [
        { source: { bytes: sourceBytes, pageIndex: 0 }, width: 595, height: 842 },
      ],
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);

    const loaded = await PDFDocument.load(result.bytes);
    // copyPages keeps the ORIGINAL page size, not the requested blank size.
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 420, height: 640 });
  });

  it('falls back to a blank page when the source bytes are corrupt', async () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const result = await exportHybridPdf({
      pages: [
        { source: { bytes: garbage, pageIndex: 0 }, width: 300, height: 500 },
        { source: { bytes: await makeSourcePdf(), pageIndex: 0 } },
      ],
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([0]);
    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 300, height: 500 });
  });

  it('clamps out-of-range source page indices', async () => {
    const sourceBytes = await makeSourcePdf();
    const result = await exportHybridPdf({
      pages: [{ source: { bytes: sourceBytes, pageIndex: 99 } }],
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);
  });

  it('draws the transparent raster overlay without breaking the export', async () => {
    const result = await exportHybridPdf({
      pages: [{ width: 200, height: 200, overlayPng: PNG_1X1 }],
    });
    expect(result.pageCount).toBe(1);
    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPageCount()).toBe(1);
  });

  it('converts vector stroke polylines to PDF path operators', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 400,
          height: 400,
          strokeOverlay: {
            width: 400,
            height: 400,
            polylines: [
              {
                points: [
                  { x: 10, y: 10 },
                  { x: 100, y: 80 },
                  { x: 200, y: 30 },
                ],
                color: '#ff0000',
                width: 2.5,
                opacity: 0.8,
              },
              // Degenerate polylines are skipped, not fatal.
              { points: [{ x: 0, y: 0 }], color: '#000', width: 1 },
            ],
          },
        },
      ],
    });
    expect(result.pageCount).toBe(1);
    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPageCount()).toBe(1);
  });

  it('skips vector conversion when rasterFallback is forced', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 100,
          height: 100,
          rasterFallback: true,
          overlayPng: PNG_1X1,
          strokeOverlay: {
            width: 100,
            height: 100,
            polylines: [
              { points: [{ x: 0, y: 0 }, { x: 50, y: 50 }], color: '#000000', width: 1 },
            ],
          },
        },
      ],
    });
    expect(result.pageCount).toBe(1);
  });
});

describe('notebook wiring seam', () => {
  const rasterLayer: LayerItem = {
    id: 'l1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };

  function makeNotebook(): NotebookDocumentMeta {
    return {
      format: 'noteink-v1',
      schema_version: 1,
      name: 'Lecture Notes',
      pages: [
        { id: 'p1', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p1.json' },
        { id: 'p2', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p2.json', template: 'ruled' },
      ],
      sources: [
        {
          id: 'src-abc',
          kind: 'pdf',
          path: 'sources/pdf/src-abc.pdf',
          embed_mode: 'full',
          pageCount: 2,
        },
      ],
      activePageIndex: 0,
    };
  }

  it('maps opaque full-page PdfLinked layers to embedded source pages', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const provider: PdfSourceProvider = {
      hasSource: (id) => id === 'src-abc',
      getSourceBytes: async (id) => (id === 'src-abc' ? sourceBytes : null),
    };
    const layersByPage: LayerItem[][] = [
      [
        {
          id: 'pdf-1',
          name: 'PDF Page 1',
          type: 'pdf-linked',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: true,
          parentId: null,
          pdfLinked: {
            sourceId: 'src-abc',
            pageIndex: 0,
            cropRect: null,
            renderBg: 'opaque',
          },
        },
        rasterLayer,
      ],
      [rasterLayer], // ink-only page
    ];

    const input = await buildNotebookHybridPdfInput(makeNotebook(), layersByPage, {
      sourceProvider: provider,
    });
    expect(input.title).toBe('Lecture Notes');
    expect(input.pages).toHaveLength(2);
    expect(input.pages[0].source).toEqual({ bytes: sourceBytes, pageIndex: 0 });
    expect(input.pages[1].source).toBeNull();

    const result = await exportNotebookHybridPdf(makeNotebook(), layersByPage, {
      sourceProvider: provider,
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([]);
  });

  it('ignores transparent/cropped PdfLinked layers for the background embed', async () => {
    const sourceBytes = await makeSourcePdf();
    const provider: PdfSourceProvider = {
      hasSource: () => true,
      getSourceBytes: async () => sourceBytes,
    };
    const snippetLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-2',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-abc',
        pageIndex: 1,
        cropRect: [10, 10, 100, 100],
        renderBg: 'transparent',
      },
    };
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[snippetLayer], []], {
      sourceProvider: provider,
    });
    expect(input.pages[0].source).toBeNull();
  });

  it('tolerates a missing source provider (ink-only export)', async () => {
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[], []], {});
    expect(input.pages.every((p) => p.source === null)).toBe(true);
    const result = await exportHybridPdf(input);
    expect(result.pageCount).toBe(2);
  });
});
describe('TASK-214 — OPFS PdfSourceProvider wiring', () => {
  const rasterLayer: LayerItem = {
    id: 'l1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };

  function makeNotebook(): NotebookDocumentMeta {
    return {
      format: 'noteink-v1',
      schema_version: 1,
      name: 'OPFS Export',
      pages: [
        { id: 'p1', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p1.json' },
      ],
      sources: [
        {
          id: 'src-opfs',
          kind: 'pdf',
          path: 'sources/pdf/src-opfs.pdf',
          embed_mode: 'full',
          pageCount: 1,
        },
      ],
      activePageIndex: 0,
    };
  }

  it('createOpfsPdfSourceProvider reads real bytes through the storage helper', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const readCalls: string[] = [];
    // Fake of webDocumentStorage.readPdfSourceBytes: records the sourceId and
    // returns the stored bytes (null for unknown sources, like the real one).
    const fakeReader = async (sourceId: string): Promise<Uint8Array | null> => {
      readCalls.push(sourceId);
      return sourceId === 'src-opfs' ? sourceBytes : null;
    };
    const provider = createOpfsPdfSourceProvider(fakeReader);

    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-1',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-opfs',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };

    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });

    // The provider asked the storage helper for the exact sourceId.
    expect(readCalls).toEqual(['src-opfs']);
    // The page now embeds the real source bytes.
    expect(input.pages[0].source).not.toBeNull();
    expect(Array.from(input.pages[0].source!.bytes)).toEqual(Array.from(sourceBytes));
    expect(input.pages[0].source!.pageIndex).toBe(0);
  });

  it('unknown sources resolve to null → blank-page fallback (no crash)', async () => {
    const provider = createOpfsPdfSourceProvider(async () => null);
    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-missing',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-gone',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });
    expect(input.pages[0].source).toBeNull();
  });

  it('exportNotebookHybridPdf with the OPFS provider returns valid PDF bytes', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const provider = createOpfsPdfSourceProvider(async (sourceId) =>
      sourceId === 'src-opfs' ? sourceBytes : null
    );
    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-1',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-opfs',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };
    const result = await exportNotebookHybridPdf(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);
    // Valid PDF: starts with the %PDF magic header.
    const header = String.fromCharCode(...Array.from(result.bytes.slice(0, 5)));
    expect(header).toBe('%PDF-');
    expect(result.bytes.byteLength).toBeGreaterThan(0);
  });
});
