# TASK-193 — verification evidence

**Date:** 2026-12-13 · **Owner/harness:** Command Code / local Linux + Xiaomi Pad 8 Wi‑Fi ADB
**Upstream:** `praisesora/inkstudio` @ `fb0415054fd8bc35c9a2974937cdb13c9bedca6c` (`fb04150 menu view fix`).
Spike workspace: `inkstudio-spike/` (outer repo, untracked). **No tracked upstream file was modified:** `git -C inkstudio-spike diff` is empty; the only addition is the untracked `android-spike/` directory.
**Device:** Xiaomi Pad 8 (`yupei_global`, model `25097RP43G`), Android 16 / API 36, `arm64-v8a`, Adreno GPU (`ro.hardware.vulkan=adreno`), ADB `192.168.51.161:5555`.

## What was proven (on-device, this run)

1. **`ink-engine` cross-compiles for Android unchanged.**
   `cargo check -p ink-engine --target aarch64-linux-android` passed with zero source edits.
   The engine crate is portable at the type level; it has no Android surface variant yet,
   but nothing in it blocks Android compilation.

2. **A wgpu Vulkan surface from `ANativeWindow` works on the Pad.**
   Minimal shell (`android-spike/app`, Kotlin `SurfaceView` + thin JNI) hands the
   `ANativeWindow*` to the Rust probe (`android-spike/rust/src/lib.rs`, which links
   `ink-engine`). The probe uses the safe `create_surface` path with a
   `HasWindowHandle`/`HasDisplayHandle` shim and got:
   `probe rc=0 [probe: surface CONFIGURED adapter=Adreno (TM) 825 (IntegratedGpu) backend=Vulkan format=Rgba8UnormSrgb 3200x1934 …]`
   (`surface.configure(...)` succeeded; wgpu presents on configure).
   Screenshot: `spike-surface-presented.png` (app foreground, status `surface 3200x1989`, no crash notification).

3. **Raw stylus samples reach Rust.**
   The Kotlin shell forwards every `MotionEvent`, including `getHistorical*` samples, into
   `ink_spike_probe_pointer`. After physical stylus input (`adb shell input stylus …` drove
   the same path), logcat shows e.g.
   `ptr=1696 stylus=1419 last=[act=1 id=0 tool=2 (442,17) p=0.016 tilt=0.73 …]`
   (`tool=2` = stylus, pressure and tilt live). Screenshot: `spike-stylus-events.png`.
   Full log: `logcat-inkstudiospike.txt`.

4. **Failures found and fixed along the way (all spike-local):**
   - C++ shim created its own `VkSurfaceKHR` first → `ERROR_NATIVE_WINDOW_IN_USE_KHR`
     panic in wgpu-hal. Fixed by deleting C++ Vulkan; Rust is sole surface owner.
   - `DT_NEEDED` recorded an absolute host path → `UnsatisfiedLinkError`. Fixed by
     stamping `SONAME=libink_spike.so` on the Rust `.so` at link time
     (`rustflags = ["-C", "link-arg=-Wl,-soname,libink_spike.so"]`) and importing it via CMake.
   - Missing Kotlin plugin, `find_package(vulkan)` (NDK ships no config), missing
     `vulkan_android.h`/`libandroid.so`, `MotionEvent.getDisplayId()` not existing.
     All resolved; see spike workspace git history of the shell files.

## What this does NOT prove

- **No drawing yet.** The probe configures a surface; it does not drive the real
  `ink-engine` brush pipeline (its `SurfaceTarget` has no Android variant). Wiring the
  engine's render loop to this window + ring is the next step, not done here.
- **No Tauri/React on Android.** The shell is a native Kotlin app. Tauri Android
  (`tauri android init`) is untested; its WebView is a separate compositing problem
  (upstream host uses DirectComposition/Wayland subsurface tricks that do not exist on Android).
- **No PDF notebook.** Upstream has none; nothing here reads a PDF. This remains the
  largest product gap vs the Krita `pdfio` track.
- **No Xiaomi PenEngine.** Only stock Android stylus (pressure/tilt/history) was proven.
  Barrel rotation / gesture buttons need the vendor path from the Krita patches, reimplemented
  against this shell.
- **No engine-feel evidence on tablet.** Brush latency/feel on Adreno is still unknown.

## Repository state after the spike

- Outer repo: `TASKS.md` claim + `docs/tasks/TASK-193/**` only (plus pre-existing dirty state, untouched).
- `krita/` (`pen-pdf`, ahead 1, pre-existing modifications in `CMakeLists.txt`,
  `KisWelcomePageWidget.*`, `PdfIoPlugin.action`, …): **not touched** by this spike.
- Upstream GitHub repo: no writes of any kind.
- The spike app was force-stopped after evidence capture.

## Recommendation

**GO for forking InkStudio as the tablet base, with eyes open.** The two things that
kill most ports — "does the engine even compile for Android" and "can wgpu present to a
Pad window" — are now proven on the target hardware, and the engine's decoupled
surface-target design (`RawWindow`-style) is exactly the seam an Android variant needs.
The remaining work is product work, not feasibility risk: Android surface variant inside
`ink-engine`, Tauri-vs-native shell decision, PenEngine adapter, and the PDF notebook.
`rust-painting` remains useful as a reference for document/storage semantics, but as a
user-facing UI it is not competitive; the fork path the user asked for is justified.

Suggested next claim (separate task): add an `AndroidWindow` `SurfaceTarget` variant to
the forked `ink-engine` mirroring the Linux `RawWindow` one, drive one real brush stroke
through the engine ring from the stylus path above, and only then decide Tauri Android
vs native shell for the UI.
