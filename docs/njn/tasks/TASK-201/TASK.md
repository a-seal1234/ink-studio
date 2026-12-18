# TASK-201 — Barrel roll → brush twist on Android (Focus Pen Pro posture stream into engine samples)

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194..200 diffs, uncommitted on `main`).
The `krita/` checkout stays **read-only** (reference for the measured vendor protocol).
No writes to the upstream GitHub repository, no upstream KDE/Krita writes.
**Risk:** Low (one static + one sample field in the Android host; engine already consumes twist).
**Depends on:** TASK-200 (PenEngineClient decodes axis17×360 and forwards degrees to Rust).

## Why

TASK-200 wired the vendor posture stream end-to-end (Kotlin → C++ → Rust →
Tauri event `native-engine://stylus-rotation` → React ref) but deliberately
stopped short of consuming it: Rust samples hardcode `twist: 0.0`, so no
brush can react to barrel roll on Android.

The engine already does everything downstream:

- `brush/dynamics.rs` — when a brush's `custom_tip_angle_dynamics == Twist`,
  dab angle = `pt.twist + base_angle` (radians).
- `stroke/stabilizer.rs` — twist is circular-Ema smoothed (6 ms, wraps across
  0/360), so raw posture degrees are safe to feed directly.
- `engine.rs::transform_sample_tilt_twist` — twist is transformed into
  document space under camera rotation/flip for Twist-mode brushes and
  Twist cursor-rotation source; the trust guard (`sample.twist.abs() > 1e-4`,
  Twist-mode brush, or Twist cursor source) already exists.
- `natural_paint/bristle_ribbon.rs` reads `pt.twist` directly for ribbon brushes.
- Brush Studio already exposes **Angle Dynamics = Twist** (and remembers it
  per brush), and the CSP parser maps twist sensors to this mode.

So the whole job is: keep the latest decoded degrees in the Android host and
stamp them onto every `NativeInputSample.twist`. Brushes set to Twist mode
then rotate their tip with the physical pen roll; all other brushes are
unaffected (their dab angle ignores twist).

## Scope

1. **Sign/range mapping:** confirm from the Krita reference docs/code
   (`docs/PEN-SETTINGS.md`, `docs/KRITA-PEN-INTEGRATION.md`,
   `docs/XIAOMI-SERVICE-REVERSE.md`, Krita fork `PenEngineClient.java` /
   `MainActivity.java` / JNI wrappers) what range the posture stream reports
   and which sign the shipped product uses, then match the engine's expected
   twist convention (degrees, normalise into the stabilizer's 0..360 wrap
   space). Document the chosen mapping + flip point in code.
2. **Rust host:** replace the dead `LAST: AtomicBool` placeholder in
   `stylus_rotation()` with a real last-value store (degrees + has-value
   flag). In `pointer()`, stamp the stored value (normalised) as
   `sample.twist`; before any posture event arrives, keep `0.0` (identical
   to today). Keep the React Tauri event emit unchanged (telemetry seam).
3. **No engine/React changes expected.** If the mapping needs a home other
   than `android_host`, keep it there anyway — the posture source is
   Android/Xiaomi-only.

Out of scope: changing brush presets to default to Twist mode (user choice
in Brush Studio); cursor-preview rotation on the DOM path; desktop pen
twist (already arrives via WinInk); the LAN-host/socket multiplayer
question (answered in the handoff only).

## Acceptance criteria

1. Android `cargo check` + `tsc` (unaffected) pass; debug APK builds and
   installs; app launches with PenEngine `registered=true` as before.
2. Rotation path is live in the log: barrel-roll stream (physical pen, or
   the best injection available) reaches Rust and is stored/emitted — log
   evidence. Physical-roll glass pass with a Twist-mode chisel/flat brush
   is the definitive check and may remain owed if the pen is not in hand;
   say so explicitly rather than claiming it.
3. No regression: normal drawing, TASK-198/199 routing + palm/stylus-only,
   TASK-200 gestures/barrel buttons still behave (launch + gesture inject
   spot-check).
4. Boundaries: `krita/` read-only; outer tree unchanged except `TASKS.md`
   and `docs/tasks/TASK-201/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-201/**`, and in the fork only
`inkstudio-spike/src-tauri/src/android_host/mod.rs` (plus follow-on Kotlin/
C++ edits only if the degrees value needs a different carrier — expected
none).

## Claim and planning

Claimed by Command Code on 2026-12-14 at the user's request ("ไปทำมาเลย").
Engine-side twist consumption verified by reading `brush/dynamics.rs`
(angle mode `Twist` → `(pt.twist).to_radians() + base_angle`), the
stabilizer's twist smoothing, and `engine.rs` transform guard before
claiming. Reference implementation read (not modified) from the Krita fork
and main-repo pen docs.
