# TASK-210 — Wire webDocumentStorage into the live web app

**Status:** Claimed 2026-12-17 (Step 1 audit complete; Step 2 awaiting go-ahead on the ink-wasm IO surface)
**Owner:** Command Code · **Harness:** local Linux shell
**Branches:** outer `perfectnote` `main` @ `3a4028a`; fork `inkstudio-spike/` `wasm-spike` @ `501a259`
**Predecessor:** TASK-209 (OPFS storage adapter, `9db9379` + `501a259`) — adapter is done and tested; this task wires it into the live app.

## Scope (from user, 2026-12-17)

1. Web catalog UI wired to `webDocumentStorage` — list, create, open, rename, delete, quota warning ≥80%.
2. Autosave + `recoveryService` web branch — strokes/layer mutations → OPFS WAL, clean checkpointing on web.
3. Multi-tab lock conflict surfaced clearly (read-only notice, never silent failure/crash).
4. Manual backup export/import trigger hooked to the existing INKB bundle helpers.
5. NOT in scope: Hybrid PDF Export, HWR.

Constraints: keep native/Tauri paths untouched; do not modify core `ink-engine` brush/render pipeline logic.

---

## Step 1 audit (2026-12-17)

### A. Current web document lifecycle (what works, what's dead)

| Flow | Today on web | Evidence |
|---|---|---|
| **Create** | ✅ Works — `handleCreateNewCanvas` (`DocumentLifecycleManager.tsx:454`) builds a `DocumentTab` + engine doc via `native_engine_create_document` (real command, `commands.rs:486`). No persistence registration. |
| **Open `.ink`** | ❌ Dead — `promptOpenFile` (`:1663`) → `handleProcessFile` (`:942`) → `openFile` (`imageLoader.ts:14`) → `openNativeDocumentBytes` → `getTauriInvoke()` routes to `webInvoke` on web (`nativeEngineBridge.ts:897-905`) → dispatch hits the **no-op stub** `native_engine_open_file_bytes` (`commands.rs:739-770`, comment: "full OPFS persistence lands in TASK-209"). |
| **Save `.ink`** | ❌ Dead — `handleSaveDocumentById` (`:1807`): `isNativeCanvasActive()` false on web → falls to `promptSaveAs` (`fileActions.ts:302`) → non-Tauri → `fallbackToDownload` → `serializeDocument(data, '.ink')` → **throws** "Use native Rust saveNativeInkDocument" (`fileActions.ts:189-191`). |
| **Save images (PNG/JPG/WebP)** | ❌ Dead on web — `exportImage` → `exportNativeDocumentImage` → native-only ("requires the Windows desktop Rust engine", `fileActions.ts:113`). |
| **Rename** | ⚠️ Store-only — `handleRenameDocument` (`:1648`) updates the document store + timelapse name; no catalog/persistence update. |
| **Delete/close** | ⚠️ Store-only — `closeDocumentImmediate` (`:1362`) closes sessions (`documentStore.closeSession`, `recoveryService.closeSession`) but nothing is persisted or deleted from any catalog. |
| **Recent documents list** | localStorage/IndexedDB metadata only (`recentDocumentsManager.ts`, DB `InkStudioRecentDocsDB`) rendered by `WelcomeScreen.tsx:188` (`loadRecentDocuments`). Pure display metadata — no document bytes anywhere. |

**Conclusion:** on web today, a document exists only in the WASM engine + React store for the lifetime of the tab. Both `.ink` open and save are dead ends (stub / throw). The TASK-209 adapter has no live caller yet.

### B. recoveryService gating map (`src/services/recoveryService.ts`)

- `isTauriEnvironment()` (`:280`) checks `window.__TAURI_INTERNALS__ / __TAURI__ / isTauri`.
- Every persistence method early-returns on web: `initSession` (`:518`), WAL dispatch (`:552`, `:572`), stroke/layer logging (`:606`, `:645`), idle-checkpoint timers (`:697`, `:710`), `checkForCrashedSessions` (`:778`, `:802`), `loadSessionData` (`:817`), `closeSession` (`:837`), `markCleanSaved` (`:869`).
- Wiring point: `DocumentLifecycleManager.tsx:2833` — `recoveryService.initSession(activeDocumentId, manifestProvider)`; the provider already returns the full React-side manifest (name, dims, colorMode, layers, rulers, animation, timelapse, workTime). **All WAL/checkpoint data is React-side — no engine bytes needed for the recovery web branch.**
- INKW framing is shared: `webStorage/walFormat.ts` (moved verbatim in TASK-209; recoveryService re-exports it). The web branch writes the same frames via `webDocumentStorage.appendWalEntry` (explicit flush per entry) and checkpoints via `saveDocument`/`checkpoint`.

### C. Engine IO surface (the decision point)

**Already wasm32-safe (no engine changes needed):**
- `io/mod.rs` exports `serialize_ink_document`, `parse_ink_document`, `SerializedInkResult`, and the WAL codecs on **all** targets — only `write_ink_document_to_file` is `cfg(not(wasm32))` (`io/mod.rs:16-17`).
- `DocumentManager` lives in `ink-engine` (`document/manager.rs:316`) and is shared with ink-wasm via `EngineHandle::documents()` (`commands.rs:4-5, 65`). `Document::clone_cow_snapshot` exists (`document/doc.rs:2459`).
- `native_engine_create_document` etc. are real commands on web already.

**Stubbed (reserved for this work):** `commands.rs:739-770` — `native_engine_save_ink`, `native_engine_save_ink_incremental`, `native_engine_save_ink_with_dialog`, `native_engine_open_file_bytes` (+ preview/collab natives) return safe no-op defaults, with the comment "full OPFS persistence lands in TASK-209".

**No engine→JS tile readback exists** (only `ingest_dirty_rect` JS→engine). So raster pixels cannot reach OPFS today, and OPFS tiles cannot reach the engine.

**Two thin bindings would close the gap (additive dispatch commands, zero core render/brush changes):**
1. `native_engine_serialize_ink(docId) → { bytes }` — `docs.read()` → `get_document` → `clone_cow_snapshot()` → `serialize_ink_document(&snap, 1, None)` (scratch=None on wasm; TASK-207 already disabled L3 scratch there) → transferable bytes. Mirrors `native_docs.rs:634-647`.
2. `native_engine_open_ink_bytes(docId, name, bytes, maxHistory) → DocumentMetaSnapshot` — `parse_ink_document(bytes, docId, name, maxHistory)` → insert into `DocumentManager` → snapshot + layer metas (same shape native `native_engine_open_file_bytes` returns). Mirrors `native_docs.rs:298` (`hydrate_assembled_document`) / `:522`.

Implementing these makes the **existing React bridge calls work on web unchanged** (`openNativeDocumentBytes`, `saveNativeInkDocument` already route through `webInvoke` → `dispatch`).

### D. Where `writePdf` will receive a File/Blob later

No PDF import flow exists in the app yet (only `webStorage` references PDF). Future hook point: `handleProcessFile` / `fileDropImport.ts` for `.pdf` drops → `webDocumentStorage.writePdf(docId, bytes)`. Minimal future refactor (not now): accept `Blob | File` directly and stream via `File.slice()` for large files instead of `arrayBuffer()` — the OPFS side already stores `source.pdf` with byte-range reads.

### E. Minimal files to touch (Step 2 plan)

**React-side (no engine changes — can proceed immediately):**
- `src/components/WelcomeScreen.tsx` — web catalog section (list from `webDocumentStorage.listDocuments()`, create/open/rename/delete handlers, quota banner ≥80% via `getEstimate()`).
- `src/components/DocumentLifecycleManager.tsx` — web save branch (→ `saveDocument` with manifest+strokes+thumbnail), close → checkpoint + `closeDocument`, rename → catalog title, create → catalog entry; lock-conflict read-only notice.
- `src/services/recoveryService.ts` — web branch for `initSession`/WAL dispatch/checkpoint/`checkForCrashedSessions`/`loadSessionData`/`closeSession`/`markCleanSaved` via `webDocumentStorage` (INKW frames + manifest checkpoints; all React-side data).
- `src/utils/webStorage/webDocumentStorage.ts` — small additions if needed (e.g. `renameDocument` → catalog title update).
- New UI: quota-warning banner + read-only lock-conflict notice + backup export/import trigger (settings/catalog menu) → `exportBundle`/`importBundle` + file picker.
- i18n keys for new strings (en/es/ja dictionaries).

**Engine IO surface (needs go-ahead):**
- `crates/ink-wasm/src/commands.rs` — replace the reserved no-op stubs with the two real bindings above (~2 commands; reuse `serialize_ink_document`/`parse_ink_document`/`DocumentManager`; no core logic changes).
- `src/utils/nativeEngineBridge.ts` — likely zero changes (webInvoke already routes to dispatch); verify return-shape mapping only.

**Never touched:** `ink-engine` core (render/brush/compositor), `src-tauri/` native paths, `public/_headers`, `scripts/build-cloudflare.sh`, `vite.config.ts`, `krita/`, `basalt`.

### F. Decision point for the user

- **Option A (recommended):** implement the two thin ink-wasm bindings → full-fidelity web open/save (raster pixels via existing `.ink` ZIP format — no schema redesign; `document.ink` stored alongside the manifest/strokes/tiles layout). Existing React bridge calls start working on web unchanged.
- **Option B:** defer engine bindings; TASK-210 ships catalog UI + recovery WAL branch + lock notice + backup (React-side only). Opening a catalog doc restores layer metadata + vector strokes but **loses raster pixels** — degraded fidelity for a drawing app.

**Awaiting user go-ahead before Step 2.**

## Acceptance criteria (draft)

- [ ] Web catalog: list/create/open/rename/delete round-trips through `webDocumentStorage`; quota warning at ≥80%.
- [ ] Recovery web branch: strokes/layer mutations land in the OPFS INKW WAL (flushed); checkpoint + WAL replay restores a session after simulated crash; native path byte-identical.
- [ ] Second tab opening the same doc shows a read-only notice (no crash, no silent failure).
- [ ] Backup export → INKB file → import restores the document (incl. after catalog wipe).
- [ ] Gates: tsc, vitest (new + existing), `INK_WEB_TARGET=1 vite build`, `cargo check` desktop + wasm32 (if bindings land).
- [ ] Native/Tauri paths untouched; `_headers`/build config byte-identical.

---

## Step 2 implementation — Option A (2026-12-17, in progress)

User chose **Option A** (two thin `ink-wasm` dispatch bindings + wire `webDocumentStorage` into the live web app). Guardrails: (1) atomic `.ink`+WAL via the `CURRENT` pointer commit point, (2) open/render fidelity + docId-collision safety, (3) web autosave/crash (WAL to OPFS + best-effort checkpoint), (4) UI wiring + lock/backup edge cases. **Not committed** (per user).

### Shipped & verified

**Rust bindings (`crates/ink-wasm/`)** — additive dispatch, zero core render/brush changes:
- `src/storage.rs` (new): pure-Rust `serialize_ink_from_manager(&DocumentManager, docId)` / `open_ink_bytes_from_manager(...)` — no wasm types, so the round-trip is unit-testable on desktop. `serialize_ink` mirrors `native_docs.rs:634-647` (`serialize_ink_document(&snap, 1, None)`; scratch=None on wasm32 since TASK-207). `open_ink_bytes` parses via `parse_ink_document` → `insert_and_activate` (open = replace, so docId collisions are clean) → sends `SyncActiveDocument` + `InvalidateCompositorCache` + `RequestRepaint` so raster pixels actually display.
- `src/commands.rs` + `src/inner.rs`: `serialize_ink(docId)` / `open_ink_bytes(docId, fileName, maxHistory, bytes)` wasm-bindgen wrappers.
- **Tests:** `cargo test -p ink-wasm` **6/6** — 3 new (`serialize_then_open_round_trips_layers_and_raster_pixels` proves byte-exact raster tile pixels + layer round-trip; `open_replaces_colliding_doc_id_cleanly`; `serialize_missing_doc_errors`) + 3 pre-existing. `cargo check` desktop workspace + `wasm32-unknown-unknown` green.
- wasm pkg rebuilt (`npm run build:wasm:web`); `serialize_ink`/`open_ink_bytes` present in `src/wasm-pkg/ink_wasm.js` glue.

**Storage `.ink` snapshot tied into the pointer commit point (guardrail 1):**
- `types.ts`: `snapshot-NNNNNN.ink` generation naming (`snapshotFileName`/`parseSnapshotSeq`); `WebDocumentPayload.inkBytes`, `LoadedWebDocument.inkBytes`/`snapshotFile`, `StoragePointer.snapshot`, `CheckpointResult.snapshotFile`.
- `opfsCore.ts` `checkpoint()`: write generation-numbered `snapshot-NNNNNN.ink` → `flush()` → swap `CURRENT` pointer (now references the snapshot) → compaction deletes superseded manifests **and** snapshots. Metadata-only checkpoint (no `inkBytes`) drops the snapshot reference. The `.ink` is never overwritten independently of WAL truncation/seq advancement.
- `opfsClient.ts` + worker: `checkpoint` RPC passes `snapshotBytes` (structured clone, no transfer). `webDocumentStorage.saveDocument` forwards `payload.inkBytes`; `loadDocument` resolves the snapshot (pointer ref → fallback derive from manifest seq) and returns `inkBytes`. Added `renameDocument(docId, title)` (doc-meta.json + catalog, no seq change).

**recoveryService web branch (guardrail 3):**
- `dispatchWalEntryAsync` web branch → `webDocumentStorage.appendWalEntry` (INKW frame, explicit flush per entry).
- Gates (`logStrokeDelta`/`logLayerMutation`/`notifyNativeStrokeCommitted`/`resetIdleCheckpointTimer`/`triggerCheckpoint`/`setDrawingActive`) now allow web via `canWriteRecovery()` = native OR active web OPFS branch.
- `triggerCheckpoint` web branch → `triggerWebCheckpoint`: best-effort `webSerializeInk` raster snapshot + manifest + strokes → `saveDocument(truncateWal)`.
- `initSession` web branch ensures the OPFS doc exists + installs `visibilitychange`(hidden)/`pagehide` best-effort checkpoint hooks.
- `loadSessionData` web branch: loads manifest + inflates uncheckpointed WAL frames → `RecoveryReplayData` (base_snapshot=null; raster lives in the `.ink` snapshot). `checkForCrashedSessions` web: catalog docs with uncheckpointed WAL (not the active session). `discardCrashedSession`/`discardAllCrashedSessions` web: truncate WAL (revert to last checkpoint). `closeSession` web: release the OPFS write lock.

**Live-app wiring (guardrail 4, data path):**
- `nativeEngineBridge.openNativeDocumentBytes` web branch: `.ink` → `webOpenInkBytes` (raw bytes borrowed as `&[u8]`, no JSON bloat); other formats keep the dispatch path.
- `DocumentLifecycleManager.handleSaveDocumentById` web branch: OPFS save (manifest with transient layer fields stripped + best-effort `webSerializeInk` snapshot + `truncateWal`); `WebStorageLockConflictError` → read-only toast, never a crash. `handleRenameDocument` web branch: `renameDocument` (doc-meta.json + catalog in sync).

**Gates:** `tsc --noEmit` 0 errors · `vitest run` **131 files / 988 tests passed** · `INK_WEB_TARGET=1 vite build` green (with rebuilt wasm pkg) · `cargo check` desktop + wasm32 green · `cargo test -p ink-wasm` 6/6.

### Honest crash-behavior note (guardrail 3)

Raster tiles are snapshotted **at checkpoint** (idle debounce / stroke threshold / `visibilitychange` / `pagehide`), **not per-stroke**. The WAL carries vector strokes + layer mutations (flushed per entry). Therefore an **abrupt kill mid-raster-stroke recovers up to the last checkpoint's raster plus any WAL'd vector/layer metadata** — in-progress raster strokes since the last checkpoint are not individually durable. This is inherent to the snapshot-at-checkpoint design and is documented here rather than papered over.

### Completion status (2026-12-17)

**Part 1 — committed on `wasm-spike` @ `792e05e`** (core data path + edge-case fixes + tests):
- Rust `serialize_ink`/`open_ink_bytes` bindings, storage `.ink` snapshot tied into the `CURRENT` pointer commit point, `recoveryService` web branch, `nativeEngineBridge` web `.ink` open, `DocumentLifecycleManager` web save/rename.
- **Edge-case fixes (Part 1 step 1):** (1) the checkpoint now SKIPS entirely when the best-effort raster serialize fails — the WAL is never truncated and the last good snapshot is never deleted (previously a metadata-only checkpoint would truncate the WAL and `deleteSupersededSnapshots(null)` would destroy the raster); (2) rename verified to write `doc-meta.json` BEFORE the catalog, so a lock conflict throws before the catalog update (catalog + doc-meta stay in sync); (3) `open_ink_bytes` is engine-level — the OPFS write lock is a separate write-side layer (acquired on write, released on `closeDocument`/`closeSession`), so replacing a docId neither leaks nor orphans a lock.
- **Tests added:** `.ink` snapshot atomicity (pointer swap, compaction, crash-before-swap, failed snapshot write leaves WAL + pointer intact) and web WAL replay on reopen (uncheckpointed entries replay on top of the committed manifest; discard truncates the WAL).

**Part 2 — committed on `wasm-spike` @ `78e583c`** (UI wiring + pre-commit inspection fixes):
- `handleRestoreCrashedSession` **web branch**: replays the committed manifest + uncheckpointed WAL via `recoveryService.loadSessionData` (+ a `replayWebWalEntries` helper), hydrates the engine from the `.ink` snapshot via `open_ink_bytes` (falls back to React-side layers when no snapshot). No Tauri stub on this path.
- **WelcomeScreen catalog UI** (web only): saved-documents list, create (reuses `onNewDocument`), open (`onOpenSavedDocument` → `handleOpenSavedDocument` → `handleProcessFile`), rename, delete, quota-warning banner at ≥80% (`getEstimate().warn`), INKB backup export/import trigger.
- **Open wiring:** `handleOpenSavedDocument` (DocumentLifecycleManager) → App → AppShell → WelcomeScreen `onOpenSavedDocument`.
- **i18n:** es + ja keys added for the catalog / lock-conflict / save-deferred / quota / backup strings (English uses source keys directly; es/ja fall back to the key when a translation is missing). `Rename`/`Delete` are left to `common.ts` to avoid cross-domain value conflicts.
- **Pre-commit inspection fixes:** (1) `handleOpenSavedDocument` switches to an already-open doc instead of re-opening — `handleProcessFile` would otherwise mint a new docId for an open id and create a duplicate catalog entry; (2) `checkpoint()`'s `deleteSupersededSnapshots` now returns early when `keepFile===null`, so a future metadata-only checkpoint cannot destroy the last good raster (+ test); (3) verified `handleProcessFile` preserves the passed `docId`, the OPFS write lock releases on document *close* not switch (correct), and `SyncActiveDocument` has no React handler so the restore replay is not clobbered by engine sync.

**Gates (both parts):** `tsc --noEmit` 0 · `vitest run` 131 files / 996 tests · `INK_WEB_TARGET=1 vite build` green · `cargo test -p ink-wasm` 6/6 + `cargo check` desktop+wasm32 green (Part 1; Part 2 changed no Rust).

### HeadlessChrome/156 storage-layer verification + OPFS API fix (2026-12-17)

A real-browser storage-layer smoke pass on **bot-screen (HeadlessChrome/156, SwiftShader WebGPU)** against the vite dev server, using a temporary DEV-only `window.__inkWebStorage` hook (reverted before commit; not part of `5a22d00`), surfaced a genuine integration bug that fake-based unit tests could not catch:

**OPFS API bug — fixed on `wasm-spike` @ `5a22d00`.** `opfsCore`'s structural dir-handle interface (and its test fakes) used `getDirectory()`/`remove()`, but the native OPFS `FileSystemDirectoryHandle` exposes `getDirectoryHandle()`/`removeEntry()`. The storage worker passes the native root handle straight into `OpfsDocumentStore`, so **every real-browser OPFS write died at `root.getDirectory is not a function`** — persistence never worked outside unit tests (the fakes mirrored the wrong names, so 996 tests passed anyway). Fix: rename to the real API + add a compile-time drift guard (`_OpfsDirHandleDriftGuard`) so future API drift fails `tsc` instead of runtime. `OpfsSyncHandleLike`/`OpfsFileHandleLike` audited against the Web Worker lib types (read/write `{at}`, `getSize`, `truncate`, `flush`, `close`; `getFile`/`createSyncAccessHandle`/`remove`) — they match; sync handles are Dedicated Worker-only per spec.

**Verified in HeadlessChrome/156 (storage-layer, via the hook):**
- **Persistence round-trip ✅** — `saveDocument` → OPFS `snapshot-NNNNNN.ink` + `manifest-NNNNNN.json` + `doc-meta.json` + `CURRENT` pointer → `loadDocument` returns the manifest (2 layers) + raster `inkBytes` byte-identical.
- **INKB backup round-trip ✅** — `exportBundle` (magic `INKB`) → `deleteDocument` → `importBundle` restores under the same docId; layers + raster + title (doc-meta) intact.
- **Scenario 3 degraded read ✅ (critical)** — `getFile().slice()` from a second context **succeeded while the worker held a live `SyncAccessHandle`** (no `NoModificationAllowedError`), returning correct data. Web Lock (`inkstudio-opfs:<docId>`) + OPFS confirmed shared cross-tab.
- **Observation:** HeadlessChrome/156's Web Locks `ifAvailable` behaved non-standardly in synthetic probes (acquired a held lock); the app's lock-conflict logic is unit-tested against a spec-compliant fake and real browsers implement `ifAvailable` per spec, so the full 2-tab UI lock-conflict flow is left for real-device verification.

**Kept separate (not covered by this storage-layer pass):** the full **UI smoke** (draw strokes → Save → hard-reload → reopen from the WelcomeScreen catalog via the real UI; rename + reopen-switches) — synthetic pointer events don't render under SwiftShader and menu clicks didn't open, so it needs a real browser; and the **Pad 8 / Android** checks below.

### Remaining — real-device manual verification (Pad 8 / real browser)

- [ ] Full **UI smoke**: draw strokes → Save → hard-reload → reopen from the WelcomeScreen catalog (pixels, layers, title, same `docId`, no duplicate entry); rename + reopen switches instead of duplicating.
- [ ] Full **2-tab UI flow**: Tab 1 holds a doc open (live write `SyncAccessHandle`), Tab 2 opens the same doc → read-only lock-conflict notice surfaces cleanly (no crash). *(Storage-layer degraded read verified in HeadlessChrome; the UI notice + Android WebView remain.)*
- [ ] Actual `pagehide` / `visibilitychange` checkpoint timing on mobile browsers (Android Chrome).
- [ ] Concurrent `getFile()` degraded read on **Android WebView** (Chromium-desktop storage-layer verified; Android remains).

**Never touched:** `ink-engine` core (render/brush/compositor), `src-tauri/`, `public/_headers`, `scripts/build-cloudflare.sh`, `vite.config.ts`, `krita/`, `basalt`.