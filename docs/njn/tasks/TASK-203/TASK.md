# TASK-203 — Roll smoothness parity with Krita + standard Android hover path

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone +
TASK-194..202 diffs, uncommitted on `main`). `krita/` stays **read-only** (smoothness
reference). No writes to the upstream GitHub repository.
**Risk:** Low–medium (sample stamping in the Android host; hover path change is a
Kotlin-side forward/release decision already proven by TASK-199 routing).
**Depends on:** TASK-200 (PenEngineClient stream), TASK-201 (twist stamp),
TASK-202 (dispatch interception + nav Hover wiring).

## User reports (physical pen, post-TASK-202)

1. **Barrel roll now arrives, but is not as smooth as on Krita.** The stream
   reaches Rust (>4,100 decoded events in the TASK-202 window), so this is a
   feel/jitter problem in our pipeline, not delivery.
2. **Hover: "use Android's standard way instead."** Replace our bolted-on
   hover handling (Kotlin forward-into-engine + nav Hover pushes) with the
   platform-standard path.

## Roll smoothness — suspects to verify against Krita's implementation

Krita reference path (read-only): `PenEngineClient.handleMotionEvent`
(axis17×360) → JNI `stylusRotation` → `KisStylusRotationProvider`
(−180..180 store, 1 s MAX_AGE, feed to `KisDynamicSensorRotation`) — per-event
push to the brush engine, rotation applied by the brush sensor at dab time.

Our path: Kotlin `main.post {}` per event (Binder/HANDLER marshaling) →
JNI → Rust stores latest int degrees → **step-stamped** onto every pointer
sample (`rem_euclid(360)`), relying on the stabilizer's 6 ms circular EMA.

Differences to check:
- **Quantization:** Kotlin `(axis * 360f).toInt()` truncates to whole
  degrees; rapid circling steps visible at low speed.
- **No per-sample interpolation:** posture events arrive on their own
  cadence (independent of pointer samples); stamping "latest" makes twist
  piecewise-constant between posture events, then the stabilizer EMA can
  only smooth it, not interpolate. Krita's value is read at dab generation
  with the same latest-value semantics — but check whether their JNI
  marshalling/thread differs (ours posts via Handler to main; Krita's
  JNIWrappers call is direct from the posting thread) and whether the
  brush engine there consumes rotation with its own time-based filtering.
- **Thread/timing:** `main.post` queues behind UI work; if the main looper
  is busy (WebView rendering), rotation lands late/steps. Measure from the
  TASK-202 log: degrees arrive in bursts per seq; compare arrival cadence
  vs pointer samples.
- **Wrap handling:** engine stabilizer wraps across 0/360 correctly; verify
  our −180..180 → 0..360 wrap doesn't create a 180° jump artifact at the
  seam if the raw stream itself wraps −180↔180 (it does by construction).

Fix direction (choose after measuring): keep degrees as float end-to-end
(no int truncation), timestamp posture events, and in `pointer()` stamp a
circular interpolation between the previous and latest posture values at
the sample timestamp — i.e. do the smoothing in the host with real event
times, not just the stabilizer EMA. If measurement shows the burstiness is
in the ROM stream itself, mirror that honestly (document, tune EMA).

## Hover — standard Android path

Android's standard hover: `ACTION_HOVER_ENTER/MOVE/EXIT` delivered as
`TYPE` touch events to the focused view; the OS/browser renders the
pointer/cursor natively. Our TASK-202 path intercepts stylus hover in
Kotlin `dispatchTouchEvent` and forwards it into the engine ring + nav
Hover. The user asks to use the standard way instead.

Interpretation (confirm in code): **stop consuming stylus hover in Kotlin**
— let `ACTION_HOVER_*` fall through to `super.dispatchTouchEvent`
(WebView/Chromium pointer handling, which is the standard path that
already visibly worked via the pen's BT-Mouse identity in TASK-202), and
remove the Rust-side hover phase mapping/nav pushes if they become dead.
KEEP the TASK-198 lockout arming (hover observed in Kotlin still arms the
palm lockout — that part is internal state, not event consumption) and
KEEP TASK-199's tool-aware release. Palm/cancel/drop logic unchanged.

If "standard" instead means `View.setOnHoverListener` / pointer-capture
based custom handling, that is still non-standard for a WebView app and
will be called out in the handoff rather than silently built.

## Acceptance criteria

1. Roll feel: with the physical pen, twist changes read smooth (no visible
   stepping/jitter beyond the ROM stream's own cadence) — log evidence of
   float-valued, time-interpolated stamps if that's the fix; Twist-mode
   chisel drag shows continuous dab rotation in a screenshot sequence.
2. Hover uses the standard fall-through: Kotlin no longer forwards hover
   samples into the engine ring/nav (code + log evidence: hover actions
   reach `super`/WebView; visible preview still follows the pen); Rust
   hover arms removed or demonstrably inert.
3. No regression: drawing (act 0/1/2 samples), gestures 194–197, palm
   rejection + lockout, TASK-199 routing, TASK-202 roll delivery all still
   work (Pad spot-checks).
4. `cargo check` (Android) + debug APK build/install pass; PenEngine
   `registered=true` on launch.
5. Boundaries: `krita/` read-only; outer tree unchanged except `TASKS.md`
   and `docs/tasks/TASK-203/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-203/**`, fork:
`inkstudio-spike/src-tauri/src/android_host/mod.rs`,
`.../com/inkstudio/app/MainActivity.kt`,
`.../com/inkstudio/app/PenEngineClient.kt`,
`.../cpp/native-lib.cpp` (only if degrees go float end-to-end).
No engine/React changes expected.

## Claim

Claimed by Command Code on 2026-12-14 at the user's request after the
TASK-202 physical-pen pass. Smoothness suspects above are hypotheses to
verify, not conclusions.
