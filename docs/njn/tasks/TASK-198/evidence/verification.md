# TASK-198 — Verification evidence (Xiaomi Pad 8 `yupei`, Android 16)

Device: Xiaomi Pad 8 (`yupei`), Wi-Fi ADB `192.168.51.161:5555`, physical
3200×2136, density 440 dpi (DPR 2.75). App package `com.inkstudio.app`.
Build: `npx tauri android build --debug --target aarch64 --apk` (Rust
`cargo check --target aarch64-linux-android` pass; React `tsc --noEmit`
pass). Installed with `adb install -r`. `krita/` untouched; upstream repo
untouched.

## 1. Viewport/DPR offset fix — PASS

Root cause: the ink-engine treats `ViewportRect` as **surface-local**
(`acquire_frame_target` resizes the swapchain to `width_px × height_px`;
camera/present assume the surface origin is the cutout origin). Desktop
hosts satisfy this by moving/resizing the actual window+surface to the
cutout. Android's `SurfaceView` is always fullscreen and cannot move, so
`android_host` forwarding React's window-physical rect verbatim rendered
the canvas shifted up-left by exactly `(x_px, y_px)` — behind the Sub Tool
panel — while the Nav minimap (CSS-space camera) was correct. Additionally,
spawn/re-attach/`surface_changed` hard-reset the viewport to fullscreen
`3200×2136, dpr=1`.

Fix (android_host only): send the engine a surface-local rect (`0,0`,
cutout size clamped to the surface, **DPR forwarded unchanged** — React
already multiplied CSS px by it), subtract the cutout origin from JNI
pointer coords, and never reset to fullscreen. Log after fix:

```
Android viewport cutout x=693 y=178 1803x1881 dpr=2.75 visible=true -> engine 1803x1881 @0,0 equiv_vis=true (surface 3200x2136)
```

Screenshot `task198-evidence/09-gpu-retry2.png`: white canvas centered in
the cutout (not hidden behind the left panel), strokes match the Nav frame.
Stylus inject swipe 900,700 → 1700,1000 drew a diagonal stroke ending
exactly at the injected end point (Nav + stage agree); log shows samples
reaching the engine (`stylus#70 ... (1700,1000) ->engine`).

## 2. Immersive mode — PASS

`WindowCompat.setDecorFitsSystemWindows(window, false)` +
`WindowInsetsControllerCompat` hide `systemBars()` with
`BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`, re-applied in
`onWindowFocusChanged`. `dumpsys window` confirms
`bhv=SHOW_TRANSIENT_BARS_BY_SWIPE`, no given insets; screenshots show no
Android status bar over `File / Edit / Select` (stage top starts at the app
menu).

## 3. Palm rejection + Stylus-only — PASS (finger-drag evidence)

- Kotlin `dispatchTouchEvent`: drops `TOOL_TYPE_PALM` (value 5; hidden from
  this compileSdk's public surface) and `FLAG_CANCELED` everywhere; keeps a
  per-pointer palm set; ~250 ms lockout armed on stylus hover-enter/move,
  hover-exit and stroke lift; finger DOWN inside the canvas during lockout
  is dropped.
- React Settings: new persisted `stylusOnlyDrawing` (default `true` on
  Android via `isAndroidRuntime()` at load, `false` in shared defaults),
  switch in Performance tab gated to Android, synced at startup/on change
  via `native_engine_set_stylus_only` → Android flag (Kotlin) + Rust ring
  guard; `shouldRejectTouchDrawingStroke` treats it as the hard drawing
  gate (two-finger nav and finger UI taps unaffected).
- Note: an early cutout-wide Kotlin block also ate taps on React overlays
  floating over the canvas (CPU toast, dialogs) — moved the drawing
  decision to React where overlays vs canvas are distinguishable; Kotlin
  keeps only palm/cancel/lockout duties.
- Finger drag on canvas with the switch ON (default): **no stroke**
  (`10-finger-on.png` identical to before; no new ink in stage or Nav).
  Stylus inject immediately after drew normally at the correct position
  (`11-stylus-inject.png`). Physical-pen glass pass for palm/lockout still
  owed (ADB injection only).

## Regression checks

- Focus Mode pill visible bottom-left; entering/exiting Focus not re-run
  exhaustively this round (covered by TASK-197; viewport conversion now
  goes through the same `effective_engine_viewport`, Focus rect = full
  surface clamps to itself).
- Restore-session dialog works with finger now that the pre-document cutout
  defaults to empty (no canvas block before a document exists).
- One mid-test excursion to CPU Compatibility Mode was caused by the earlier
  process death (guard), recovered via "Try Graphics Card" → Vulkan/Adreno
  restart (new pid, first frame presented, canvas visible). Not a TASK-198
  regression.

## Changed files (fork)

- `src-tauri/src/android_host/mod.rs` — engine-local viewport conversion,
  margin-subtracted pointer coords, no fullscreen resets, stylus-only flag
  + ring guard, JNI callbacks to Kotlin (cutout/stylus-only) via dlsym.
- `src-tauri/src/lib.rs`, `src-tauri/src/native_engine.rs`,
  `src-tauri/Cargo.toml` — `native_engine_set_stylus_only` command +
  Android `libc` dep.
- `src/types/settings.ts`, `src/utils/nativeEngineBridge.ts`,
  `src/components/AppShell.tsx`,
  `src/components/canvasArea/useCanvasPointerHandlers.ts`,
  `src/components/PerformanceSettingsTab.tsx` — setting, bridge, sync
  effect, drawing gate, Android-only switch.
- `src-tauri/gen/android/.../MainActivity.kt`, `.../cpp/native-lib.cpp`,
  `.../app/build.gradle.kts` — immersive mode, palm/cancel/lockout dispatch,
  JNI getters/setters, core-ktx dep.
