# TASK-194 — verification evidence

**Date:** 2026-12-13 · **Owner/harness:** Command Code / local Linux + Xiaomi Pad 8 Wi‑Fi ADB
**Fork:** `inkstudio-spike/` @ upstream `praisesora/inkstudio` `fb0415054fd8bc35c9a2974937cdb13c9bedca6c`.
Engine diff vs upstream (tracked files only): `crates/ink-engine/src/{types.rs,gpu.rs,cpu/present.rs}`
— 3 files, +107/−1. Android host: `android-spike/` (Kotlin + JNI + Rust bridge, untracked in the fork).
**Device:** Xiaomi Pad 8 (`yupei_global`, `25097RP43G`), Android 16 / API 36, Adreno 825/Vulkan.
`krita/` untouched (pre-existing `pen-pdf` dirty state preserved); upstream repo untouched.

## What shipped in the engine

- New `SurfaceTarget::AndroidNdk { native_window: usize, on_resize }` in `types.rs`,
  mirroring the Linux `RawWindow` seam (raw pointer as `usize` so the target stays `Send+Sync`),
  with the safety contract documented (single Vulkan surface per window; window ref held
  until `EngineHandle::shutdown()` joins).
- `gpu.rs`: `create_android_surface()` (AndroidNdk raw handle), probe/build arms,
  `AndroidSurfaceBinding` in `OutputTarget::Surface`, recovery arm in
  `surface_target_for_recovery`, composition label `Android Surface (Vulkan)`.
- `cpu/present.rs`: Android arm falls back to the headless frame counter (GPU Vulkan is the
  supported Android route; no CPU presenter on Android yet).
- Verified: `cargo check -p ink-engine --target aarch64-linux-android` and host (Linux) both pass.

## Host behavior (pure native)

- Kotlin `SurfaceView` fullscreen; status overlay never intercepts the stylus.
- JNI bridge retains exactly one `ANativeWindow` reference; on `surfaceDestroyed` it joins the
  engine (`ink_spike_probe_destroy`) **before** releasing the window. A fresh `surfaceCreated`
  re-spawns a fresh engine — no panic, no wedged surface.
- `surfaceChanged` → `EngineCommand::SetViewport(.., dpr=1.0)`.

## Coordinate mapping 1:1

Document = 3200×1989, camera zoom 1.0, pan = (1600, 994.5) (doc center), viewport = full
physical surface (3200×2136 at spawn). Engine math (`viewport_css_to_doc`):
`doc = center + (css − pan)/zoom`, and with `dpr=1`, `css = phys − viewport_origin(0)`.
So physical pixel == CSS pixel == doc pixel for the top 1989 rows. MotionEvent x/y are
surface-local physical pixels; historical samples are forwarded individually with their own
timestamps. Strokes drawn at commanded coordinates landed at those coordinates
(see `stroke-x.png`: two diagonal strokes cross at center as issued; endpoints match).

## On-device results

1. **Engine spawns on the real Android surface:**
   `host: engine spawned … adapter='Adreno (TM) 825' backend='Vulkan' present='Fifo' composition='Android Surface (Vulkan)' 3200x2136`
   — `canvas-launched.png` (checkerboard canvas fullscreen).
2. **First real strokes:** stylus drags via the native input path produced two crossing
   strokes on screen — `stroke-x.png`. The ring path is: MotionEvent (incl. historical
   points, pressure, tilt) → JNI → `ink_spike_probe_pointer` → `NativeInputSample`
   (backend=2 stylus channel; phase/buttons from action+tool type) → engine tablet ring →
   GPU brush. Pressure modulates size/opacity (BrushParams size 28, spacing 0.08).
3. **Background → foreground:** HOME/Settings cycle logged
   `engine shut down (surface destroyed)` then a clean re-spawn; drawing continued
   (`stroke-after-background.png`, horizontal stroke after return). No crash, no panic.
4. **Screen off/on cycle:** POWER off → wake → secure lock screen required manual unlock
   (device has a lock credential; ADB cannot dismiss it — `showing=true`, `deviceLocked=1`).
   During the locked period, repeated `surfaceCreated→surfaceDestroyed` pairs cycled cleanly
   with `rc=0` and zero `FATAL EXCEPTION` — i.e. the lifecycle seam is safe even when the
   framework tears the surface down immediately. After unlock: cold launch + stroke
   succeeded (`stroke-after-screen-cycle.png`, freeform pressure-varying strokes visible).
5. **Physical stylus:** TASK-193 already proved raw stylus (pressure/tilt/history) reaches
   Rust; this task proves the same samples now drive the engine brush. Most stroke tests in
   this run were issued via `adb input stylus`, which exercises the identical
   MotionEvent→ring path.
6. **User hand test on glass (2026-12-13, after the run above):** the user drew with the
   physical stylus on the Pad and reported "ลองแล้วได้อยู่" (tried it, it works) — closing the
   pending hand-drawn confirmation. The pipeline is usable for real drawing, not only for
   ADB-injected input.

## Not done / known limits

- No Tauri/WebView, no PDF, no Xiaomi PenEngine (per scope).
- Surface invalidation = full engine shutdown + respawn (document state is in-memory and
  lost across backgrounding). Persistence across lifecycle is future work.
- CPU fallback presenter absent on Android (GPU-only).
- Rotation: activity is locked to landscape (`sensorLandscape`); portrait resize path is
  implemented via `SetViewport` but not exercised on-device in this run.

## Recommendation

The fork path is now proven end-to-end on hardware: engine surface variant + stylus ring +
lifecycle, including a successful physical-pen hand test by the user. Next step is product
work on this base: persist the document across surface recreation (or keep the engine alive
and re-attach), then the Tauri-vs-native shell decision, PenEngine adapter, and PDF notebook.
`rust-painting` stays as reference only.
