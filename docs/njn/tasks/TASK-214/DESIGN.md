# TASK-214 — Phase 2A: PDF Core MVP — Technical Design Spec

**Status:** Design spec only (docs-only; **no code** in this document's task). Guides the TASK-214 implementation.
**Owner:** Command Code (overnight autonomous run, docs-only bonus) · **Date:** 2026-12-18
**Related:** [ROADMAP](../../ROADMAP.md) Stage 2 + its 3 architectural decisions; [PDFIO-DESIGN](../../PDFIO-DESIGN.md), [PDFIO-NOTEBOOK-OPS](../../PDFIO-NOTEBOOK-OPS.md), [PDFIO-STATUS](../../PDFIO-STATUS.md); TASK-209/210 OPFS storage adapter.

## 0. Scope (Phase 2A)

Ingest a PDF into a **notebook**, compose pages from it, render them, and export a **Hybrid PDF** (original base + ink). Notebook *operations* (insert/reorder/merge) are Phase 2B (TASK-215); stretch features are Phase 2C (TASK-216). Invariants bind: **1-click New Blank Note stays primary** (notebook creation must never slow or bury it) and **no AI bloat**.

## 1. Document model — `kind` + Page Composition

Extend the existing `.ink` ZIP `manifest.json` with **optional** fields. Absent fields ⇒ legacy behavior, so v1 documents load unchanged (100% backward-compatible).

```jsonc
{
  "v": 2,
  "kind": "notebook",                 // optional; absent ⇒ "canvas" (legacy single-page)
  "pages": [                          // optional; absent ⇒ one implicit blank page (legacy canvas)
    { "id": "p1", "type": "pdfPage", "sourceId": "src-abc", "pageIndex": 0,
      "ink": "layers/p1.json" },
    { "id": "p2", "type": "blank", "template": "grid", "ink": "layers/p2.json" }
  ],
  "sources": [
    { "id": "src-abc", "kind": "pdf", "path": "sources/pdf/src-abc.pdf",
      "sha256": "<hex>", "pageCount": 12, "title": "Lecture 3" }
  ]
}
```

- **Page types:** `blank` / `template` (blank/grid/ruled/dot) and `pdfPage(sourceId, pageIndex)`. A new blank note is simply `{ kind:"canvas" }` (or a 1-page blank composition) — Invariant 1.
- **`ink`:** per-page vector-stroke layer path (reuses the existing strokes-JSON format).
- **`sources[]`:** ingested PDF metadata; `path` points into OPFS `sources/pdf/` (see §2), kept **outside** snapshots/WAL.
- **Migration:** a v1 manifest (no `kind`/`pages`) is treated as `{ kind:"canvas", pages:[{type:"blank"}] }` on load; writing upgrades to v2 only on save-as/export.

## 2. OPFS layout for PDF sources

Per-document directory (extends the TASK-209/210 layout):

```
<root>/inkstudio/docs/<docId>/
  CURRENT                     -> pointer { manifest, seq, updatedAt }   (commit point)
  manifest-NNNNNN.json        -> generation manifests (Page Composition)
  snapshot-NNNNNN.ink         -> best-effort raster snapshot
  wal.inkw                    -> append-only WAL
  layers/<pageId>.json        -> per-page vector strokes (existing format)
  tiles/…                     -> raster tiles (existing)
  sources/pdf/<sourceId>.pdf  -> ingested PDF  ← OUTSIDE snapshots/WAL
  doc-meta.json               -> display metadata
```

- **Why outside snapshots/WAL:** autosave/checkpoint must never re-zip a multi-MB PDF on every save. `sources/pdf/` is referenced by `sources[].path`, not bundled into `snapshot-*.ink` or the WAL.
- **On `.ink` export / save-as:** bundle `sources/pdf/<sourceId>.pdf` into the ZIP with **STORE (level 0)** (PDFs are already compressed; DEFLATE wastes CPU for no gain). Live OPFS editing keeps the PDF as a loose file.
- **Ingest:** chunked `File.slice` writes (TASK-210 pattern) into `sources/pdf/<sourceId>.pdf`; record `sha256` + `pageCount` in `sources[]`.
- **Render:** byte-range streaming (`readRange`, with the TASK-210 degraded-read fallback when the write lock is held) feeds the PDF renderer page-by-page → WebGPU tiles.

## 3. PDF library recommendation (Web/WASM + Hybrid Export)

| Need | Recommendation | Why |
|---|---|---|
| Render / ingest / text+vector extract | **pdf.js (Mozilla)** | Renders pages to canvas (→ WebGPU tiles); extracts text + vector paths (feeds Stage-3 invisible-text layer / HWR); supports HTTP **range requests** (fits OPFS byte-range streaming); mature, Apache/BSD. |
| Hybrid PDF **write** | **pdf-lib (MIT)** | pdf.js cannot write PDFs. pdf-lib assembles the export: embed each original PDF page as an XObject (preserves original vectors), overlay the stroke layer, add a transparent raster for effects. |

- **Hybrid Export structure:** original PDF page content (XObject, vectors preserved) + vector strokes (converted to PDF path operators via pdf-lib content stream; **transparent-raster fallback** if vector conversion is too heavy for a page) + optional transparent raster overlay. Deterministic stroke math stays in Rust/WASM (Invariant 2).
- **Rejected alternative:** mupdf (WASM) — faster/smaller render but **AGPL** (license risk for a proprietary app) + smaller JS ecosystem. Keep as a perf fallback option only.
- **WASM note:** pdf.js/pdf-lib are JS (run fine alongside the Rust/WASM engine); no need to port them to wasm32. Heavy deterministic math (stroke geometry, math eval) remains in Rust.

## 4. New Canvas dialog UX changes

- **Mode switcher** at the top of the existing New Canvas dialog: **Canvas** (current behavior, unchanged) vs **Notebook**.
- **Notebook presets:** Blank / Grid / Ruled / Dot (page template for non-PDF pages).
- **Optional "Start from PDF":** file picker → chunked ingest → creates a notebook whose first pages are `pdfPage`s of the source.
- **WelcomeScreen:** 1-click **Quick-Start** that creates a blank notebook/canvas without opening the dialog (Invariant 1 — must not add steps/latency to the blank-note path).
- **Workspace chrome adapts by `kind`:** notebook shows page navigation/thumbnails; canvas keeps the current single-page chrome.

## 5. Out of scope (later phases)

- Phase 2B (TASK-215): non-destructive page ops (insert blank/grid between PDF slides, reorder/hide, merge PDFs without duplicating sources).
- Phase 2C (TASK-216): break-out margin, vector pull, live slide-deck swap.
- Share-to-Note ingest (Web Share Target / File Handling / Tauri intents) is recorded in the ROADMAP as a Stage 2A/2B decision but lands after the core ingest path.

## 6. Constraints for implementation

- Do **not** modify core `ink-engine` render/brush logic or `src-tauri/` native paths (web-first feature).
- Reuse existing document formats (strokes JSON, tiles, `.ink` ZIP) — no schema redesign beyond the additive `kind`/`pages`/`sources` fields.
- Keep the lock/conflict + degraded-read behavior from TASK-209/210 for PDF byte-range reads.
- Gates per commit: `tsc --noEmit`, `vitest run`, `cargo test -p ink-wasm`, `INK_WEB_TARGET=1 vite build`.