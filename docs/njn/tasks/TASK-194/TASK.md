# TASK-194 — AndroidWindow surface target + first real stroke (InkStudio fork)

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c`, branch `main`). The `krita/` checkout (`pen-pdf`)
is read-only and must stay untouched. No writes to the upstream GitHub repository.
**Risk:** High Risk (engine surface lifecycle on a new platform).

## Why

TASK-193 proved on the Pad that `ink-engine` cross-compiles for Android unchanged and a
standalone wgpu Vulkan surface from `ANativeWindow` configures successfully, with raw stylus
samples reach­ing Rust. It did **not** drive the real engine brush pipeline: `ink-engine`'s
`SurfaceTarget` has Windows (DirectComposition) and Linux (Wayland raw handle / X11 external
frame) variants, but no Android variant. This task adds that variant in the forked engine and
proves the first real stroke: physical stylus → MotionEvent (incl. historical points) →
engine ring → GPU brush → presented frame on the Pad. Pure Native scope: Kotlin `SurfaceView`
+ Rust only; no Tauri/WebView, no PDF, no Xiaomi PenEngine in this task.

## Scope

1. Add an Android `SurfaceTarget` variant to the forked `crates/ink-engine` mirroring the
   Linux `RawWindow` seam (raw `ANativeWindow*` handles stored as `usize`), including surface
   creation via the wgpu AndroidNdk handle path and a resize/reconfigure path.
2. **Surface lifecycle:** support `surfaceChanged` (resize/rotate) and `surfaceDestroyed`
   (drop & recreate) without panicking: app switch, screen off/on, and rotation must be safe.
   Re-creating the engine/surface on return-to-foreground is acceptable if the seam requires it;
   panicking or wedging is not.
3. **Coordinate mapping 1:1:** map MotionEvent coordinates (including historical samples) to
   physical surface pixels (3200×1934 class) and into the engine viewport so the stroke lands
   under the pen tip with no offset. Document the mapping (surface size, view size, any density
   or inset correction) in the task evidence.
4. Drive the engine through its real public API (`EngineHandle` + input producers/rings) from
   the Android host (Kotlin → JNI → Rust bridge feeding the tablet ring), with pressure and
   tilt from the stylus event. Render a visible stroke on a real document layer.
5. Keep changes inside the fork workspace (`inkstudio-spike/crates/ink-engine`,
   `inkstudio-spike/android-spike/`). Do not modify the upstream remote; do not touch `krita/`.

## Acceptance criteria

1. Android variant compiles for `aarch64-linux-android` in the fork; the change is recorded as
   a committable diff against upstream `fb04150` (file list + stat).
2. First real stroke visible on the Pad from physical stylus input (pressure/tilt live), with
   screenshot + logcat evidence saved under `evidence/`.
3. Background→foreground cycle (and rotate or screen off/on if the device allows) followed by
   continued drawing without crash; logcat shows the lifecycle path taken (recreate or resume).
4. Coordinate mapping documented and verified: a deliberate stroke at known screen positions
   lands at the expected pixels (screenshot evidence), no visible offset.
5. `krita/` and the outer product tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-194/**` (git status before/after). Upstream repo untouched.

## Write scope

`TASKS.md`, `docs/tasks/TASK-194/**`, and inside the fork workspace:
`inkstudio-spike/crates/ink-engine/**`, `inkstudio-spike/android-spike/**`.
No other paths. `krita/` is read-only.

## Claim and planning

Claimed by Command Code on 2026-12-13, continuing TASK-193's spike workspace and findings.
Environment confirmed at claim time: Xiaomi Pad 8 on Wi-Fi ADB (`192.168.51.161:5555`),
Android SDK/NDK at `~/toolchain/android-sdk` (NDK 27.3.13750724), Rust target
`aarch64-linux-android` installed, spike APK (`app.inkstudio.spike`) already proven to launch
with a configured wgpu surface. No overlapping writer on this scope.
