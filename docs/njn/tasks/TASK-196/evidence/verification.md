# TASK-196 verification — Tauri v2 transparent WebView overlay spike

Device: Xiaomi Pad 8 (`yupei_global`, Android 16, Adreno 825 Vulkan), Wi-Fi ADB.
Fork: `inkstudio-spike/` @ upstream `fb04150` + TASK-194/195 diffs + this spike's diffs (uncommitted).
APK: `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` (153 MB, debug).

## What was built

1. **Android window config** (`src-tauri/tauri.android.conf.json`, merged by Tauri CLI):
   single `main` window, `transparent: true`, `maximized: true`, `backgroundColor: #00000000`,
   `visible: true`. Verified in the APK asset: `[('main', True, True, [0,0,0,0])]` — splash gone.
   (Root cause of the original crash: tao Android is 1 Activity = 1 window; the desktop
   splash+main pair made the second `Window::new` fail with `NoAvailableActivity` →
   `Failed to setup app: runtime error: failed to create window` → SIGABRT in
   `stop_unwind`. Evidence: `task196-launch-panic.log`, `task196-launch1.png` = launcher.)
2. **Overlay** (`MainActivity.kt`): wry calls `setContentView(webview)` directly, so the
   Activity intercepts the first `setContentView(WebView)` call, creates the TASK-195
   `SurfaceView` (translucent, non-focusable), reparents the WebView into a `FrameLayout`
   above it, and calls `super.setContentView(root)` once. The Rust `on_webview_created`
   hook runs after this and is untouched.
3. **JNI bridge** (`cpp/native-lib.cpp` + `CMakeLists.txt`, symbols bound to
   `com.inkstudio.app.MainActivity`): thin ANativeWindow acquire/release around the
   proven Rust host ABI (`libink_spike.so`, staged into `jniLibs/arm64-v8a/`; APK
   `DT_NEEDED` for `libinkoverlay.so` is the bare `libink_spike.so`). Rust remains the
   sole Vulkan surface owner. Detach-on-destroy semantics from TASK-195 preserved.
4. **Stylus passthrough**: `dispatchTouchEvent` intercepts `TOOL_TYPE_STYLUS`/`ERASER`
   BEFORE the WebView, forwards every sample (pressure, tilt, orientation, historical
   points, tool size) to `ink_spike_probe_pointer`, and consumes the event. Finger/mouse
   fall through to `super` (React handling unchanged).

## Results per acceptance criterion

1. **Builds, installs, launches** — PASS. `tauri android build --debug --target aarch64`
   exit 0 (`task196-android-build6.log`); `adb install -r` Success; cold launch OK,
   process alive (pid 28346). Screenshot: `task196-overlay-launch.png` (Welcome screen).
2. **React controls respond (finger)** — PASS. Tap "New Canvas" opened the New Canvas
   dialog (`task196-after-newcanvas-tap.png`); tap "Create Canvas" opened the full
   Studio workspace with tool panels (`task196-after-create-canvas2.png`). Finger events
   reach Chromium normally; the SurfaceView never steals them.
3. **Stylus reaches engine (passthrough)** — PASS at the ring, **stroke not visible on
   screen**. `adb input stylus swipe` + `motionevent` sequences produced 73 logged
   forwardings (`task196-stylus-inject.log`), e.g.
   `stylus#1 ready=true act=0 id=0 x=1200 y=900 p=1.000 ... ->engine`, each ending in the
   Rust host counter (`ptr#N stylus#N ... ->engine`). No WebView theft (events consumed
   in `dispatchTouchEvent`), no crash. BUT the screenshot after drawing
   (`task196-after-stylus-inject.png`) shows no visible stroke in the canvas area.
   Root cause identified, not a compositing failure:
   - The injected strokes land in the TASK-195 host's own hardcoded document
     (3200×1989, identity camera), NOT in the React app's `native_engine`
     document (1920×1080). Two separate engines/documents exist in this spike.
   - React still paints `body { background-color: var(--ui-bg-void) }`
     (`src/index.css:175`); the transparent cutout only applies under
     `:root[data-native-canvas="true"]` (`src/index.css:689-700`), which React sets
     only when `cachedNativeActive` is true — set from the Rust
     `native-engine://ready` event (`src/utils/nativeEngineBridge.ts:926,3248`).
     On Android the Rust host never emits that event and the React engine shows
     "Initializing DirectX 12 graphics engine..." forever. So the WebView's opaque
     body background covers the area where the underlying stroke would show.
   - Pixel check of `task196-after-stylus-inject.png`: canvas area ≈ (9,10,5) void
     color, stroke path ≈ (20,22,16) panel color — no stroke pixels.
   - SurfaceFlinger lists both layers correctly (`SurfaceView[...]#30126` under the
     activity window `#30119`); Z-order itself is fine.
4. **Lifecycle** — PASS. HOME → relaunch: log shows `surface detached (engine parked rc=0)`
   then `surface re-attached gen=2 3200x2136`, same pid 28346, no PANIC/FATAL
   (`task196-lifecycle.log`); screenshot after relaunch unchanged and correct
   (`task196-after-lifecycle.png`).
5. **Go/No-Go** — see verdict below.
6. **Boundaries** — `krita/` untouched by this spike (status shows only pre-existing
   local changes); upstream repo untouched; all writes inside `inkstudio-spike/`
   plus `TASKS.md` / `docs/tasks/TASK-196/**`.

## Verdict: CONDITIONAL GO for Tauri v2 (not Jetpack), with one named blocker

The three spike questions answer as follows:
- **Transparent overlay compositing works**: a transparent Tauri WebView sits over the
  proven wgpu SurfaceView, engine spawns underneath on the same process, Z-order correct.
- **Stylus passthrough works**: pen events bypass Chromium entirely and reach the Rust
  ring with full fidelity; finger input still drives React. This was the main risk and
  it is resolved — no event theft, no latency cliff observable in logs.
- **Lifecycle works**: detach/park/re-attach survives HOME cycles under the WebView.

The blocker to a full GO is **app-level, not platform-level**: the React app's own
`native_engine` never activates on Android, so (a) its body background stays opaque and
hides the canvas underneath, and (b) the visible stroke would need to come from the
React engine's document, while our injected strokes go to the spike host's document.
Fixing that is the next task, not a reason to drop Tauri: wire the Android host into
the existing `native_engine` commands (`native_engine://ready` + viewport/camera sync)
or, more cleanly, teach the fork's host to emit the same ready/cutout signals the
desktop DirectComposition path uses. Jetpack Compose would throw away the React UI,
Vector layers and Browser Guest Collaboration that this spike just proved can run —
the evidence does not justify that cost.

## Limits honestly stated

- Stylus test used `adb input stylus` injection, not a physical pen on glass this time;
  pressure/tilt values are the injector's (p=1.000, tilt=0.00). The forwarding path is
  identical code to TASK-194/195's glass-proven host, but a physical-pen pass is still
  owed before calling drawing "proven on glass" for the overlay build.
- The underlying stroke visibility is blocked by the React opaque background +
  inactive native-canvas mode described above; do not read the screenshots as
  "drawing works visually" — they prove UI/dock rendering and engine spawn only.
- Screen-off/post-unlock redraw for the overlay build was not re-run (HOME cycle proven;
  same TASK-195 seam).
