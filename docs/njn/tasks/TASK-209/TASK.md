# TASK-209 — OPFS-based local persistence for the web build (storage adapter)

**Status:** Done 2026-12-17 · **Owner:** Command Code (Hermes Agent) · **Harness:** local Linux shell
**Repo/branch:** `inkstudio-spike/` @ `wasm-spike` (TS-only; `ink-engine` brush/render pipeline untouched)
**Board entry:** top of [TASKS.md](../../../TASKS.md)

## Goal

Give the web build real local persistence with a clean storage adapter boundary:

- **Native builds keep their `std::fs` paths** (`crates/ink-engine/src/io/ink_format.rs`, Tauri
  commands) — zero changes there.
- **Web build** persists through a new adapter (`src/utils/webStorage/`):
  - **IndexedDB catalog** — lightweight index only: `docId`, `title`, `updatedAt`,
    `schemaVersion`, thumbnail, meta. Never heavy bytes.
  - **OPFS via a dedicated worker** (`src/workers/opfs-storage.worker.ts`,
    `createSyncAccessHandle()` — worker-only by spec) holding the heavy per-document data:
    `source.pdf` (byte-range reads via `readRange(docId, offset, length)` — large PDFs never
    load whole), document manifest + vectorStrokes (**existing ink-v2 JSON / INKW binary
    formats, no schema redesign**), raster tile chunks (existing tile binary records), and an
    **append-only recovery WAL** (existing INKW framing).

## Audit findings (what existed before)

- `.ink` = ZIP (ink-v2 manifest + tile binaries); serializer/parser pure in-memory, disk wrapper
  `#[cfg(not(target_arch = "wasm32"))]` (`ink_format.rs`).
- Recovery WAL: JS `recoveryService.ts` (INKW frames, CRC32, 25-stroke/30 s-idle checkpoints) +
  Rust `io/wal.rs`. **All persistence gated `isTauriEnvironment()` — web was a complete no-op.**
- TASK-208 stubbed every Storage/IO command in `crates/ink-wasm/src/commands.rs`
  ("full OPFS persistence lands in TASK-209"); web `.ink` save threw, open was a stub.
- IndexedDB existed only for recent-docs metadata / brushes / timelapse frames.
- Design notes: `docs/tasks/TASK-207/parity-spec.md` §5 (OPFS constraints), `public/_headers`
  (COOP/COEP intentionally off — **not needed** for OPFS/Worker/Locks, only for SharedArrayBuffer;
  headers left untouched).
- `not-just-note`: no checkout in the workspace; its docs are product-line (Krita fork) references
  with no storage contract relevant here.

## Design

### Files added / changed

| File | Change |
|---|---|
| `src/utils/webStorage/types.ts` | new — constants, layout, error taxonomy (`WebStorageError`, `WebStorageLockConflictError`), path sanitizers |
| `src/utils/webStorage/walFormat.ts` | new — INKW framing **moved verbatim** from recoveryService (single source of truth) |
| `src/utils/webStorage/opfsCore.ts` | new — OPFS document store core (injectable deps → Node-testable): files, byte ranges, WAL, pointer-swap checkpoints, Web Lock sessions, delete, bundle files |
| `src/utils/webStorage/catalog.ts` | new — IndexedDB catalog CRUD (best-effort; OPFS bytes are the source of truth) |
| `src/utils/webStorage/opfsClient.ts` | new — main-thread RPC client (asyncCompression worker convention + respawn-on-crash + typed error codes) |
| `src/utils/webStorage/bundleFormat.ts` | new — INKB raw backup bundle (per-file CRC32 + total CRC) |
| `src/utils/webStorage/webDocumentStorage.ts` | new — facade/adapter boundary (`saveDocument`/`loadDocument`/`deleteDocument`/`readPdfRange`/WAL API/`exportBundle`/`importBundle`/`init`/`getEstimate`) |
| `src/utils/webStorage/index.ts` | new — public barrel |
| `src/workers/opfs-storage.worker.ts` | new — thin worker shell (real OPFS root + Web Locks in, RPC out) |
| `src/services/recoveryService.ts` | WAL frame helpers → re-export from `walFormat.ts` (format unchanged; all import sites keep working) |
| `src/main.tsx` | gated web-only init: lazy `import('./utils/webStorage')` → `webDocumentStorage.init()` (persist request); Tauri excluded; never blocks boot |
| `src/utils/webStorage/__tests__/` | new — fakes (OPFS handles w/ real ownership semantics, Web Locks, minimal IndexedDB) + 5 suites, 57 tests |

**Untouched:** `crates/ink-engine/**`, `crates/ink-wasm/**`, `src-tauri/**`, `public/_headers`,
`scripts/build-cloudflare.sh`, `vite.config.ts`, all native save/load paths.

### OPFS layout (per document, under `<root>/inkstudio/docs/<docId>/`)

```
CURRENT                 pointer {"schemaVersion","manifest","seq","updatedAt"}
manifest-NNNNNN.json    ink-v2 manifest JSON (existing schema, opaque bytes)
doc-meta.json           {"title","meta","schemaVersion"} — travels with the bundle
strokes.json            vector strokes JSON (existing format)
tiles/<key>.bin         raster tile records (existing binary tile format)
source.pdf              byte-range readable
wal.bin                 append-only INKW frames
thumbnail.png           optional preview
```

### Reliability decisions

- **Atomic checkpoint without atomic rename** (OPFS has none): write new manifest to its own
  file → flush → flip `CURRENT` pointer (the only commit point) → flush → compact (drop
  superseded manifests, optionally truncate WAL). Crash before the flip → previous pointer
  valid; crash mid-manifest → unreferenced partial file; load-time fallback scan picks the
  newest manifest that actually parses; torn `CURRENT` → same fallback.
- **WAL**: every `appendWalEntry` formats an INKW frame and **flushes explicitly**; replay =
  `parseWalFrames` (torn tail discarded, valid frames kept); compaction = checkpoint with
  `truncateWal`.
- **Multi-tab guard**: one Web Lock (`inkstudio-opfs:<docId>`, `ifAvailable`) per document write
  session; handles opened only inside the session. Second tab → `WebStorageLockConflictError`
  (clean degradation, reads still work via the async fallback path) instead of
  `NoModificationAllowedError`. Tab close/worker death auto-releases the lock.
  **Pitfall learned:** never `await` the `locks.request()` promise — it stays pending for the
  whole session by design; acquisition is signalled separately (first test run deadlocked 31
  tests on exactly this).
- **Persistence/quota**: `navigator.storage.persist()` on init + lazily on first write
  (once); `navigator.storage.estimate()` exposed with a `warn` flag at ≥80% usage.
- **Escape hatch**: `exportBundle`/`importBundle` (INKB, CRC-verified) — users are not trapped
  if site data is cleared; `doc-meta.json` keeps title/meta inside the bundle.
- **COOP/COEP stays off** — no SharedArrayBuffer is used; `_headers` untouched.

## Verification (2026-12-17)

- `npx tsc --noEmit` — 0 errors.
- `npx vitest run` — **131 files / 987 tests passed** (930 pre-existing + 57 new; no regressions;
  `recovery.test.ts` green through the re-export move).
- New coverage (the four required flows + extras): create/open/save/delete round-trip; PDF
  byte-range slicing (exact/clamped/past-EOF/degraded-mode); WAL replay after simulated
  uncheckpointed write incl. torn-tail discard + compaction; multi-tab lock conflict + recovery
  after close; tab-death takeover; torn-pointer fallback; bundle corruption rejection; catalog
  CRUD/ordering; persistence/quota behavior.
- `INK_WEB_TARGET=1 npx vite build` — green; `opfs-storage.worker-*.js` + `webStorage-*.js`
  chunks emitted (worker bundling verified).
- `cargo check --workspace --exclude ink-wasm-spike` — OK (pre-existing warnings only).
- `cargo check -p ink-wasm --target wasm32-unknown-unknown` — OK.
- `git diff --stat public/_headers scripts/build-cloudflare.sh vite.config.ts` — empty (untouched).

## Follow-ups (not in this task)

1. **Hybrid PDF Export** hooks into this adapter (`writePdf`/`readPdfRange`/`getPdfSize` ready).
2. **Document lifecycle wiring**: open-from-catalog UI, autosave-to-OPFS, and `.ink`
   save/load byte extraction from the WASM engine (needs a thin `ink-wasm` binding over
   `serialize_ink_document`/`parse_ink_document` — engine io surface, deliberately out of
   TASK-209 scope).
3. **recoveryService web branch**: route `initSession`/WAL append/checkpoint through the
   adapter (the adapter's WAL API is ready; the native flow stays as-is).
4. L3 scratch paging via OPFS (parity-spec §5) — engine-side, future phase.
5. Real-device smoke test (Pad 8 Chrome): fakes prove the logic; real OPFS/Web Locks behavior
   deserves one on-device pass.
