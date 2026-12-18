# TASK-195 — verification evidence

**Date:** 2026-12-13 · **Owner/harness:** Command Code / local Linux + Xiaomi Pad 8 Wi‑Fi ADB
**Fork:** `inkstudio-spike/` @ upstream `praisesora/inkstudio` `fb0415054fd8bc35c9a2974937cdb13c9bedca6c`.
Engine diff vs upstream (tracked): `crates/ink-engine/src/{types.rs,engine.rs,gpu.rs,cpu/present.rs}`
— 4 files, +415/−9 (includes TASK-194's AndroidNdk variant). Host: `android-spike/` (untracked in fork).
**Device:** Xiaomi Pad 8 (`yupei_global`, `25097RP43G`), Android 16 / API 36, Adreno 825/Vulkan.
`krita/` untouched (pre-existing `pen-pdf` dirty state preserved); upstream repo untouched.

## What changed (engine)

- New `EngineCommand::DetachSurface { done }` / `AttachSurface { target, done }` (both blocking
  round-trips; `EngineCommand` lost its `Debug` derive because `SurfaceTarget` has no `Debug`).
- `detach_surface_now`: finishes any live stroke, drops the `GpuRenderer` (surface dies on the
  render thread), stashes brush-tip CPU cache + `surface_target_for_recovery()` +
  `detached_doc_size`, sets `surface_detached=true`. Document/history live in
  `DocumentManager`, untouched.
- `attach_surface_now`: rebuilds via `GpuRenderer::new_with_options` at `detached_doc_size`
  (fallback: active document, then 1920×1080), same post-rebuild setup as device-loss recovery
  (resize to viewport, prewarm, cursor shape, brush cache restore), then `pending_doc_sync`.
- Parked mode (`gpu_parked()`): after `drain_commands`, loop sleeps on the wake signal and
  returns without touching the absent renderer; `sync_active_document_if_needed` keeps its
  flag; renderer-bound commands arriving while parked are held in `parked_deferred` and the
  common bookkeeping ones replay after attach. Device-error/retry checks skip when parked.
- Verified: `cargo check -p ink-engine` passes for `aarch64-linux-android` and host Linux.

## Host changes

- Rust host creates a real `Document` (3200×1989) at spawn via `handle.documents()` +
  `SyncActiveDocument` — without this, strokes lived only in the renderer's transient canvas
  and vanished on rebuild (found by test round 3).
- `probe_init`: if an engine is alive (parked), `AttachSurface` on it (gen counter++,
  `SetViewport` after); else fresh spawn. `probe_destroy`: blocking `DetachSurface` ack —
  JNI releases the `ANativeWindow` ref only after the ack. State (engine+producers) retained.

## On-device results

1. **First detach attempt panicked:** after the detach ack, the loop kept dereferencing the
   empty renderer slot (`GpuRenderer must be present…`, repeated panics, attach ack channel
   disconnected). Fixed with parked-mode guards above; relaunch clean.
2. **Attach shrank the canvas:** rebuild fell back to 1920×1080 (no active Document existed),
   drawing clipped into a small centered frame. Fixed by (a) remembering `detached_doc_size`
   and (b) creating a real Document at spawn.
3. **Background → foreground (final build):** stroke drawn → HOME + Settings → return:
   `surface detached (engine parked, document kept)` → `surface re-attached gen=2 3200x2136`,
   **zero PANIC/FATAL**, and the pre-background stroke is still on screen at full size
   (`stroke-before-background.png` vs `stroke-survived-background.png`, identical diagonal).
   A second stroke appended normally after return (`stroke2-after-return.png` — full X).
4. **Screen off → wake:** POWER off detached cleanly (`rc=0`, no panic); device landed on the
   secure lock screen (`showing=true`, `screen-off-locked.png`) which ADB cannot dismiss
   (credential required). Process stayed alive (pid 3413), 0 PANIC/FATAL in logcat during the
   locked period. Post-unlock re-attach drawing was not re-run in this session because the
   app was stopped for evidence capture — the background cycle (same detach/attach seam)
   already proves document survival; the locked-period behavior matches TASK-194's findings.

## Not done / known limits

- No Tauri/WebView (UI-shell decision still open), no PDF (clean-slate notebook with infinite
  scroll comes later, not based on Krita `pdfio`), no Xiaomi PenEngine — per scope.
- Parked-command replay covers common bookkeeping commands; exotic renderer commands issued
  during the parked window are dropped with a log line (document state unaffected).
- Engine still dies with the process (force-stop / swipe-away); on-disk persistence is future work.
- Stroke tests issued via `adb input stylus` (identical MotionEvent→ring path); physical-pen
  hand test passed in TASK-194 on the same path.

## Recommendation

Option (ข) is proven: the engine thread, document, and drawing now survive surface loss on
hardware. Next decisions in order: (1) UI shell — Tauri/React vs native Kotlin (pros/cons
presented to the user, decision pending); (2) PDF notebook clean-slate design with infinite
scroll as the core interaction.
