# TASK-199 — Verification evidence (Xiaomi Pad 8 `yupei`, Android 16)

Device: Xiaomi Pad 8 (`yupei`), Wi-Fi ADB `192.168.51.161:5555`, physical
3200×2136, density 440 dpi (DPR 2.75). App package `com.inkstudio.app`.
Build: `npx tauri android build --debug --target aarch64 --apk` (Rust
`cargo check --target aarch64-linux-android` pass; React `tsc --noEmit`
pass). Installed with `adb install -r`. `krita/` untouched; upstream repo
untouched. Screenshots live in this folder (`task199-evidence` copies were
mirrored here as `NN-*.png`).

## 1. Non-Focus canvas scale — PASS

Before: injected circle (r=350 phys px) rendered as a wide ellipse on the
stage while Nav showed a circle (`01-circle-before.png`). SurfaceFlinger
showed the cause: the 1768×1881 cutout buffer was presented into a
fullscreen 3200×2136 SurfaceView with
`toDisplayTransform={ scale x=1.81 y=1.1356 }` — non-uniform stretch
(1.56× wider than tall).

Fix (two seams, both required):

1. Kotlin `onCutoutChanged` now moves/resizes the engine `SurfaceView`
   exactly onto the React cutout (`applyCutoutToSurfaceView`, UI-thread
   posted, no-op when unchanged; zero size hides the view on Welcome).
2. Rust `effective_engine_viewport` no longer clamps the window-space
   cutout into the (now cutout-sized) surface — that double-applied the
   origin offset and produced a bogus 1040×1703 buffer. It now sends the
   measured surface size (== cutout in steady state) at origin 0,0 with DPR
   unchanged, so **buffer == view == cutout** and SurfaceFlinger's
   transform has no scale component (verified: only `tx/ty` remain).

After: same injected circle is round on stage and matches Nav
(`10-circle-clampfix.png`); log: `cutout 1768x1881 -> engine 1768x1881
(after the transient 3200x2136 first-frame)` then steady-state identity
transform; pen tip lands 1:1 (stroke ends at injected points).

Note: hiding the SurfaceView on the empty (Welcome) viewport detaches/
re-attaches the engine through the proven TASK-195 seam (document kept);
verified clean on new-document creation.

## 2. Tool-aware stylus routing (Lasso/Liquify) — PASS

Root cause confirmed: Kotlin intercepted every stylus event into the brush
ring, starving WebView PointerEvent tools.

Fix: React already syncs `InteractionPolicy` (`active_tool`,
`native_stroke_enabled`, `modal_open`) via `native_engine_set_policy`.
`android_host::set_policy` now derives the fast-path gate
(`is_native_stroke_tool() && native_stroke_enabled && !modal_open`),
stores it (`NATIVE_STROKE_ENABLED`, default true) and mirrors it to Kotlin
via a new C++ bridge callback (`ink_android_native_stroke_changed` →
`MainActivity.onNativeStrokeChanged`). Kotlin `dispatchTouchEvent`
releases stylus/eraser (incl. hover forwarding) to the WebView when the
gate is off; palm/cancel drop + hover lockout apply on both paths. Rust
`pointer()` drops ring samples when the gate is off (defense in depth).

Verified on Pad:
- Selecting Lasso logs `nativeStrokeEnabled -> false`; dragging with the
  pen now shows the dashed draft preview following the tip
  (`28-lasso-mid3.png`, vertical dashed segment mid-drag; Rect selection
  preview likewise visible in `23-lasso-mid2.png`).
- Retouch/Smudge (also WebView-path) visibly smudges the drawn line where
  the pen crossed it (`35-smudge.png`, faint break in the line).
- Brush tool flips the gate back to true and draws normally at the correct
  position (`31-brush-fast.png`).

Limits: evidence is ADB-injected stylus (p=1.0), not glass; Liquify by that
name lives under Filter/Effects in this build — the Retouch/Smudge driver
exercises the identical WebView-tool path, and the engine-side Liquify
tool kind is gated the same way. A dedicated Liquify-menu glass pass is
still owed.

## 3. Heavy-brush smoothness — PASS (hot-path log churn removed)

Profile findings:

- (a) Readback: layer thumbnails are already an async background worker
  (zero sync render-thread thumbnails by design); `CaptureViewportFrame`
  has no per-stroke caller. Not the hitch.
- (b) Ring batching: `drain_tablet_rings_inner_untimed` pops ALL queued
  samples per drain into one merged batch per frame — already batched.
- (c) **Hot-path logging (the actual hitch):** Kotlin formatted +
  `Log.i`'d every `ACTION_MOVE` sample (hundreds/sec during fast strokes,
  each with `String.format`), and the C++ JNI bridge additionally took a
  mutex, built a formatted `std::string`, and allocated a Java string per
  sample. Measured: one fast stroke emitted ~100+ `InkOverlay196: stylus#`
  logcat lines before the fix, **2 lines** after (DOWN/UP boundaries only;
  MOVE heartbeat every 120 samples). Both layers now throttle identically.

Fast diagonal stroke after the fix draws continuously with no visible
hitch (`31-brush-fast.png`); combined with the TASK-198 Vulkan/Adreno path
unchanged. Full frame-time counters before/after were not captured
(diagnostics channel exists but ADB injection at p=1.0 with the G-Pen
preset is not a Texture/Sumi worst case) — glass testing with Sumi Ink
Wash / large Texture brushes is still owed.

## Regression checks

- Normal G-Pen drawing, circle accuracy, and Nav agreement (above).
- Focus Mode not re-run this round (covered by TASK-197; conversion now
  shares the surface==cutout invariant, Focus cutout = fullscreen).
- HOME/re-attach seam exercised repeatedly via surface hide/show cycles on
  document create/discard; no PANIC/FATAL; same pid throughout the final
  run (6584).

## Changed files (fork)

- `src-tauri/gen/android/.../MainActivity.kt` — SurfaceView placed on the
  cutout; `nativeStrokeEnabled` gate + callback; stylus released to WebView
  off the fast path; MOVE log throttling.
- `src-tauri/gen/android/.../cpp/native-lib.cpp` — native-stroke callback
  export; hot-path formatting/mutex removal in `nativePointer`.
- `src-tauri/src/android_host/mod.rs` — engine buffer == measured surface
  size (no double clamp); `set_policy` derives + mirrors the fast-path
  gate; ring guard for non-native tools.
