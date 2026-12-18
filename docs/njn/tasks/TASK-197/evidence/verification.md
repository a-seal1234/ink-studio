# TASK-197 verification — unlock Vulkan/Android canvas + tablet Focus Mode

Device: Xiaomi Pad 8 (`yupei_global`, Android 16, Adreno 825 Vulkan), Wi-Fi ADB.
Fork: `inkstudio-spike/` @ upstream `fb04150` + TASK-194/195/196/197 diffs (uncommitted).
APK: `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` (debug, arm64).

## What was wrong (audit findings)

TASK-196's blocker was five stacked Android exclusions, all now fixed:

1. `native_engine.rs`: Android fell into the `not(windows|linux)` stub host
   (`is_active() = false`, every command a no-op) — there was no Android host at all.
2. `lib.rs` setup: the whole engine-init block sits under `#[cfg(desktop)]`
   (splash/updater), which never compiles on mobile, so `init_for_main_window`
   was never called on Android. The first build with an Android branch *inside*
   that block still never ran it (verified on device: surface stashed, no ready).
3. `crates/ink-engine/Cargo.toml`: wgpu `vulkan` feature was gated to Linux only;
   Android got no backend feature → wgpu panicked
   ("No wgpu backend feature … enabled") → CPU renderer fallback.
4. `tablet_input.rs`: no Android impl for `attach_engine_rings` (Linux/Windows only).
5. Two engines: the TASK-196 overlay spawned the spike host's own hardcoded
   3200×1989 document, separate from the React app's `native_engine` document,
   so strokes could not appear in the visible canvas even with the cutout open.

## What changed

- **New `src-tauri/src/android_host/mod.rs`** (mirrors `linux_host` API exactly):
  records init params, spawns the real engine on
  `SurfaceTarget::AndroidNdk` when the overlay `SurfaceView` surface arrives
  (stashing the surface if it beats Tauri setup — a real race seen on device),
  attaches its `DocumentManager` as the app document store, replays queued
  startup commands, sets active, emits `native-engine://ready`. Surface loss
  detaches/parks keeping the document (TASK-195 semantics); next surface
  re-attaches. C ABI (`ink_android_*`) replaces the spike lib entirely.
- **`native_engine.rs`**: Android now routes to `android_host` (stub kept for
  other non-desktop OSes). **`lib.rs`**: Android init call placed outside the
  `#[cfg(desktop)]` block. **`tablet_input.rs`**: Android status-only attach
  (SPSC winink ring is owned directly by `android_host::pointer`).
- **`crates/ink-engine/Cargo.toml`**: `[target.'cfg(target_os = "android")']`
  enables wgpu `vulkan` (+ ash/libc, same as Linux).
- **JNI bridge** (`cpp/native-lib.cpp`): resolves `ink_android_*` from the
  loaded `libtauri_app_lib.so` via dlsym; no second engine lib is linked or
  staged any more (old `libink_spike.so` removed from APK `jniLibs`).
- **Focus Mode (tablet)**: the app already had full Focus Mode
  (`palettesHidden` + `FocusModeOverlay` with exit pill, tool rail, brush HUD,
  quick dock, color wheel). Added: an Android-only floating **Focus** pill
  (bottom-left, `DockWorkspace.tsx`, detected via userAgent — tablets have no
  Tab key) and a larger touch target (min-h-11) on the existing **Exit Focus**
  pill. No behavior change on desktop.
- **Rect sync**: no new plumbing needed — `useNativeEngineViewport` already
  measures `main.canvas-viewport` on every layout change and calls
  `setNativeViewport`; `android_host::set_viewport` forwards the rect verbatim
  to the engine (now with a log line). Focus toggles therefore resize the
  engine viewport automatically; verified on device (below).

## Results per acceptance criterion

1. **No DX12 wait, real Vulkan canvas visible** — PASS. Launch log:
   `Android engine ready (adapter='Adreno (TM) 825', backend='Vulkan',
   present='Fifo', composition='Android Surface (Vulkan)',
   surface=3200x2136)` + `First frame presented` (`task197-launch4.log`).
   Create Canvas shows the white canvas from the engine under the WebView with
   no "Initializing DirectX 12" text (`task197-canvas-open2.png`); Rust log:
   `Android viewport rect -> x=693 y=178 1803x1881 dpr=2.75 visible=true`.
2. **Stylus stroke visible on screen** — PASS (injected). `adb input stylus`
   strokes appear on the canvas with pressure-varying width, in the React
   document (Navigator thumbnail + `Untitled*` dirty marker update,
   `task197-drawn.png`); Kotlin log shows samples forwarded
   (`stylus#… ->engine`, tilt/pressure present from the injector).
3. **Focus Mode full-screen + edge drawing** — PASS. Tapping the floating
   Focus pill hides docks/layers/menus; only HUD floaters + Exit Focus pill
   remain (`task197-focus-real.png`); Rust log confirms rect expansion:
   `Android viewport rect -> x=0 y=0 3200x2136 dpr=2.75 visible=true`
   (`task197-focus2.log`). Stylus swipes in the left/right edge strips (where
   panels were) land on the canvas (`task197-focus-real-drawn.png` — new
   strokes reach the left canvas edge).
4. **Exit Focus restores UI** — PASS. Tapping Exit Focus brings back the full
   dock layout with all strokes intact (`task197-focus-exit.png`), no distortion.
5. **Lifecycle / no crash** — PASS. HOME→return: `Android surface detached
   (engine parked, document kept)` → `Android surface re-attached 3200x2136
   (document kept)`, same pid, no PANIC/FATAL (`task197-lifecycle.log`,
   `task197-after-lifecycle.png`).
6. **Boundaries** — `krita/` untouched (only its pre-existing local changes);
   upstream repo untouched; writes confined to the fork + `TASKS.md` +
   `docs/tasks/TASK-197/**`.

## Limits honestly stated

- Stylus evidence is `adb input stylus` injection (pressure/tilt from the
  injector), not a physical pen on glass this round. The forwarding path is
  the TASK-194/195 glass-proven route, but a physical-pen pass is still owed
  before calling pen drawing "proven on glass" for this build.
- Screen-off/post-unlock redraw was not re-run under the overlay (HOME cycle
  proven; same TASK-195 seam). Rotation was not exercised.
- The Recovery/WAL IPC warning seen in console (`Expected raw binary IPC
  request body`) appears on Android for layer-mutation journaling; it does
  not block drawing (recovery dialog dismissed cleanly at launch) but is
  worth a look if on-disk crash recovery becomes a requirement.
- Engine spawn log still prints the generic "[ink-engine] DX12 …" wording on
  the CPU-fallback path only; on the Vulkan path the Android host's own
  ready line is authoritative.
