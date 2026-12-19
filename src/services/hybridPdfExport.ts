/**
 * TASK-214 Slice 3 — Hybrid PDF export service (pdf-lib).
 *
 * DESIGN.md Rev. 2 §5: pdf.js cannot WRITE PDFs, so pdf-lib assembles the
 * Hybrid PDF export:
 *   - each original PDF page is embedded via `copyPages` (its content stream
 *     and resources travel as-is → original vectors preserved, "XObject"
 *     path in the design doc);
 *   - the ink/stroke layer is overlaid: vector strokes become PDF path
 *     operators (polylines via `drawLine`) or, when vector conversion is too
 *     heavy / disabled, a transparent raster (PNG) overlay — the documented
 *     fallback;
 *   - deterministic stroke math stays in Rust/WASM (Invariant 2): this
 *     service only receives already-computed polylines/rasters.
 *
 * CLEAN SEAM for the storage slices: PDF bytes are resolved through the
 * `PdfSourceProvider` interface below. Agent 2 owns `pdfIngest.ts` /
 * `pdfTileCache.ts` (TASK-214 Slice 2) — this module deliberately does NOT
 * import them; after their merge, wiring a provider that reads
 * `sources/pdf/<sourceId>.pdf` (OPFS byte-range streaming) is trivial.
 *
 * Coordinates: page inputs use top-left-origin document coordinates (the
 * canvas convention); this service flips Y into the PDF bottom-left origin
 * internally.
 */

import { PDFDocument, rgb } from 'pdf-lib';
import type {
  LayerItem,
  NotebookDocumentMeta,
  PdfLinkedMeta,
} from '../types/editor';
import { getPdfLinkedMeta } from '../types/editor';

/** US Letter in PDF points — default page size when none is given. */
export const DEFAULT_PDF_PAGE_WIDTH = 612;
export const DEFAULT_PDF_PAGE_HEIGHT = 792;

/** Reference to one page of an ingested source PDF. */
export interface HybridPdfSourcePageRef {
  /** Full bytes of the source PDF (resolved via a PdfSourceProvider). */
  bytes: Uint8Array;
  /** 0-based page index within the source PDF. */
  pageIndex: number;
}

/** One computed stroke polyline in top-left-origin page coordinates. */
export interface HybridPdfStrokePolyline {
  points: ReadonlyArray<{ x: number; y: number }>;
  /** '#rrggbb' */
  color: string;
  /** Stroke width in PDF points. */
  width: number;
  /** 0..1 (default 1). */
  opacity?: number;
}

/** Vector stroke overlay for one page (already computed by the engine). */
export interface HybridPdfStrokeOverlay {
  /** Page size in PDF points (top-left origin). */
  width: number;
  height: number;
  polylines: ReadonlyArray<HybridPdfStrokePolyline>;
}

export interface HybridPdfPageInput {
  /** Page size in PDF points (defaults to US Letter). */
  width?: number;
  height?: number;
  /** Original PDF page embedded as XObject (vectors preserved). */
  source?: HybridPdfSourcePageRef | null;
  /** Transparent raster overlay (PNG bytes) drawn above the page content. */
  overlayPng?: Uint8Array | null;
  /** Vector strokes converted to PDF path operators. */
  strokeOverlay?: HybridPdfStrokeOverlay | null;
  /** Force the transparent-raster fallback for this page (skip vector path). */
  rasterFallback?: boolean;
}

export interface HybridPdfExportInput {
  title?: string;
  pages: ReadonlyArray<HybridPdfPageInput>;
}

export interface HybridPdfExportResult {
  bytes: Uint8Array;
  pageCount: number;
  /** Indices of pages whose original-PDF embed failed (blank + overlay fallback). */
  fallbackPageIndices: number[];
}

/**
 * Seam for Slice-2 ingest / LRU tile cache (Agent 2). The export service
 * never touches OPFS directly; it asks a provider for source bytes.
 */
export interface PdfSourceProvider {
  hasSource(sourceId: string): boolean;
  getSourceBytes(sourceId: string): Promise<Uint8Array | null>;
}

/**
 * TASK-214 — OPFS-backed `PdfSourceProvider` factory. Resolves ingested
 * source bytes from `sources/pdf/<sourceId>.pdf` through the storage
 * facade's whole-file reader (`webDocumentStorage.readPdfSourceBytes`, which
 * preserves the TASK-210 degraded-read fallback). The factory stays
 * storage-agnostic: the UI passes the real reader, tests inject a fake.
 */
export function createOpfsPdfSourceProvider(
  readBytes: (sourceId: string) => Promise<Uint8Array | null>
): PdfSourceProvider {
  return {
    // The synchronous hint is optimistic; `getSourceBytes` returning null is
    // the authoritative "unknown source" signal (the size map is async).
    hasSource: () => true,
    getSourceBytes: readBytes,
  };
}

export class HybridPdfExportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'HybridPdfExportError';
  }
}

function normalizeHexColor(raw: string): { r: number; g: number; b: number } {
  const hex = String(raw ?? '').trim().replace(/^#/, '');
  const full =
    /^[0-9a-fA-F]{3}$/.test(hex)
      ? hex.split('').map((c) => c + c).join('')
      : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    return { r: 0, g: 0, b: 0 };
  }
  return {
    r: parseInt(full.slice(0, 2), 16) / 255,
    g: parseInt(full.slice(2, 4), 16) / 255,
    b: parseInt(full.slice(4, 6), 16) / 255,
  };
}

/**
 * Assembles a Hybrid PDF. Pages with a `source` embed the original page
 * (vectors preserved); pages without get a blank page of the requested size.
 * Overlays (raster PNG and/or vector polylines) draw on top in page order.
 */
export async function exportHybridPdf(
  input: HybridPdfExportInput
): Promise<HybridPdfExportResult> {
  if (!input || !Array.isArray(input.pages) || input.pages.length === 0) {
    throw new HybridPdfExportError('Hybrid PDF export requires at least one page');
  }
  // NOTE: `Array.isArray` narrows `input.pages` to `any[]` in the true branch,
  // which would poison every downstream access with `any`. Re-anchor the
  // declared type so the loop body stays fully typed.
  const pages: ReadonlyArray<HybridPdfPageInput> = input.pages;

  const outDoc = await PDFDocument.create();
  if (input.title) {
    outDoc.setTitle(input.title);
  }

  // Cache loaded source documents by bytes identity so repeated pages of the
  // same PDF are parsed once.
  const sourceDocCache = new Map<Uint8Array, PDFDocument | Promise<PDFDocument>>();
  const loadSourceDoc = (bytes: Uint8Array): Promise<PDFDocument> => {
    const cached = sourceDocCache.get(bytes);
    if (cached) {
      return cached instanceof Promise ? cached : Promise.resolve(cached);
    }
    const promise = PDFDocument.load(bytes.slice().buffer as ArrayBuffer, {
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    sourceDocCache.set(bytes, promise);
    return promise;
  };

  const fallbackPageIndices: number[] = [];

  for (let i = 0; i < pages.length; i++) {
    const pageInput = pages[i];
    const width =
      typeof pageInput.width === 'number' && pageInput.width > 0
        ? pageInput.width
        : DEFAULT_PDF_PAGE_WIDTH;
    const height =
      typeof pageInput.height === 'number' && pageInput.height > 0
        ? pageInput.height
        : DEFAULT_PDF_PAGE_HEIGHT;

    let page: import('pdf-lib').PDFPage | null = null;

    // 1. Original PDF page as XObject (vectors preserved).
    if (pageInput.source && pageInput.source.bytes?.byteLength > 0) {
      try {
        const srcDoc = await loadSourceDoc(pageInput.source.bytes);
        const pageCount = srcDoc.getPageCount();
        const idx = Math.max(
          0,
          Math.min(pageCount - 1, Math.floor(pageInput.source.pageIndex || 0))
        );
        const [copied] = await outDoc.copyPages(srcDoc, [idx]);
        if (copied) {
          outDoc.addPage(copied);
          page = outDoc.getPages()[outDoc.getPageCount() - 1];
        }
      } catch {
        page = null; // fall through to blank page
      }
    }

    // 2. Blank page fallback (no source, or embed failed).
    if (!page) {
      if (pageInput.source) fallbackPageIndices.push(i);
      page = outDoc.addPage([width, height]);
    }

    const pageSize = page.getSize();

    // 3. Transparent raster overlay (PNG).
    if (pageInput.overlayPng && pageInput.overlayPng.byteLength > 0) {
      try {
        const img = await outDoc.embedPng(
          pageInput.overlayPng.slice().buffer as ArrayBuffer
        );
        page.drawImage(img, {
          x: 0,
          y: 0,
          width: pageSize.width,
          height: pageSize.height,
        });
      } catch {
        // Overlay embed failure is non-fatal: the base page still exports.
      }
    }

    // 4. Vector stroke overlay → PDF path operators (polylines).
    const strokeOverlay = pageInput.strokeOverlay;
    const polylines = strokeOverlay?.polylines;
    if (
      strokeOverlay &&
      !pageInput.rasterFallback &&
      polylines &&
      polylines.length > 0
    ) {
      const overlayHeight =
        typeof strokeOverlay.height === 'number' && strokeOverlay.height > 0
          ? strokeOverlay.height
          : pageSize.height;
      for (const line of polylines) {
        if (!line || !line.points || line.points.length < 2) continue;
        const color = normalizeHexColor(line.color);
        const thickness =
          typeof line.width === 'number' && line.width > 0 ? line.width : 1;
        const opacity =
          typeof line.opacity === 'number'
            ? Math.max(0, Math.min(1, line.opacity))
            : 1;
        // Flip Y: canvas top-left origin → PDF bottom-left origin.
        const pts = line.points.map((p) => ({
          x: p.x,
          y: overlayHeight - p.y,
        }));
        for (let k = 0; k < pts.length - 1; k++) {
          page.drawLine({
            start: { x: pts[k].x, y: pts[k].y },
            end: { x: pts[k + 1].x, y: pts[k + 1].y },
            thickness,
            color: rgb(color.r, color.g, color.b),
            opacity,
          });
        }
      }
    }
  }

  const bytes = await outDoc.save();
  return {
    bytes: new Uint8Array(bytes),
    pageCount: outDoc.getPageCount(),
    fallbackPageIndices,
  };
}

// ---- Notebook-level convenience (wiring seam for the save/export path) ----

export interface NotebookHybridPdfDeps {
  /** Resolves ingested source bytes (Slice-2 provider; null when unknown). */
  sourceProvider?: PdfSourceProvider | null;
  /**
   * Captures the transparent ink raster of a notebook page as PNG bytes
   * (canvas capture lives in the UI/engine layer; null = no overlay).
   */
  capturePageInkRaster?: (
    pageIndex: number
  ) => Uint8Array | null | Promise<Uint8Array | null>;
  /** Computes vector stroke polylines for a page (engine math; Invariant 2). */
  computePageStrokeOverlay?: (
    pageIndex: number
  ) => HybridPdfStrokeOverlay | null | Promise<HybridPdfStrokeOverlay | null>;
}

/**
 * Maps a notebook document (pages + PdfLinked layers) onto Hybrid PDF page
 * inputs. Pages whose bottom-most opaque PdfLinked layer references a known
 * source embed that original PDF page; everything else exports as a blank
 * page with the captured ink overlay. This is the single call site the
 * save/export path uses once Slice 1/2 are merged.
 */
export async function buildNotebookHybridPdfInput(
  notebook: NotebookDocumentMeta,
  layersByPage: ReadonlyArray<ReadonlyArray<LayerItem>>,
  deps: NotebookHybridPdfDeps = {}
): Promise<HybridPdfExportInput> {
  const pages: HybridPdfPageInput[] = [];

  for (let i = 0; i < notebook.pages.length; i++) {
    const pageMeta = notebook.pages[i];
    const width = pageMeta.dimensions?.width || DEFAULT_PDF_PAGE_WIDTH;
    const height = pageMeta.dimensions?.height || DEFAULT_PDF_PAGE_HEIGHT;

    // Bottom-most opaque full-page PdfLinked layer = the page background
    // (DESIGN.md §2.3). Layers arrive bottom-first in the engine's stack.
    let sourceRef: HybridPdfSourcePageRef | null = null;
    const pageLayers = layersByPage[i] ?? [];
    for (const layer of pageLayers) {
      const meta: PdfLinkedMeta | null = getPdfLinkedMeta(layer);
      if (!meta) continue;
      if (meta.renderBg !== 'opaque' || meta.cropRect != null) continue;
      const bytes = deps.sourceProvider
        ? await deps.sourceProvider.getSourceBytes(meta.sourceId)
        : null;
      if (bytes && bytes.byteLength > 0) {
        sourceRef = { bytes, pageIndex: meta.pageIndex };
        break;
      }
    }

    const overlayPng = deps.capturePageInkRaster
      ? await deps.capturePageInkRaster(i)
      : null;
    const strokeOverlay = deps.computePageStrokeOverlay
      ? await deps.computePageStrokeOverlay(i)
      : null;

    pages.push({
      width,
      height,
      source: sourceRef,
      overlayPng: overlayPng && overlayPng.byteLength > 0 ? overlayPng : null,
      strokeOverlay,
    });
  }

  return { title: notebook.name, pages };
}

/** Exports a notebook document as a Hybrid PDF (convenience wrapper). */
export async function exportNotebookHybridPdf(
  notebook: NotebookDocumentMeta,
  layersByPage: ReadonlyArray<ReadonlyArray<LayerItem>>,
  deps: NotebookHybridPdfDeps = {}
): Promise<HybridPdfExportResult> {
  const input = await buildNotebookHybridPdfInput(notebook, layersByPage, deps);
  return exportHybridPdf(input);
}