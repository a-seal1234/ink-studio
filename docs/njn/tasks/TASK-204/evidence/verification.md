# TASK-204 verification — barrel roll + hover end-to-end (physical pen, Pad 8)

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Focus Pen Pro physical pen,
Wi-Fi ADB. Build: debug APK from `inkstudio-spike` (upstream `fb04150` +
TASK-194..204 diffs, uncommitted on `main`). Reference (read-only): Krita
fork `PenEngineClient.java` / `KisStylusRotationProvider.cpp` /
`kis_painting_information_builder.cpp`. `krita/` untouched; upstream repo
untouched.

## Why TASK-203 wasn't enough (user-confirmed, physical pen)

"เหมือนจะยังไม่ได้ barrelroll และ hover ทั้งคู่" — with real hardware both
still appeared dead. TASK-203's log windows had captured zero pen lines,
so its wiring claims were never runtime-proven. This task re-proved the
whole chain with live logcat and fixed the structural breaks found:

1. **Hover was structurally dead:** React forwards hover as phase-0
   WebView pen samples (`pushNativePenSamples`), but the Android
   `push_webview_pen_samples` in `tablet_input.rs` was a stub returning
   `false` — every sample discarded. And `android_host::pointer()`
   dropped phases 0/4. No engine-bound hover path existed.
2. **Roll interpolation extrapolated forward:** TASK-203 stamped
   `latest + delta*t` (t growing *after* the latest stamp), running
   ahead of the physical pen. Krita reads the latest stored value at
   dab time; the correct interpolation is prev→latest clamped inside
   the interval.
3. **DOM twist is always 0 on Android WebView:** the React bridge reads
   `PointerEvent.twist`, which Android never populates from the vendor
   posture stream — bridge strokes could never roll.

## Fix

- `android_host/mod.rs`:
  - `current_sample_twist` now interpolates **between** the last two
    stamps (wrapped shortest-path delta, clamped to the interval);
    made `pub` for the bridge.
- Proof logging (throttled): rotation arrivals
    (`Android pen rotation IN #n deg=…`), stamped twist on samples
    (`Android sample twist stamp #m twist=… phase=…`).
  - `pointer()` no longer drops phases 0/4 (they enter the ring;
    engine treats 0=hover, 4=leave).
  - Re-exported `current_sample_twist` + `ANDROID_WININK_PRODUCER`
    through `native_engine` for `tablet_input`.
- `tablet_input.rs` (Android impl): implemented
  `push_webview_pen_samples` for real — pushes into the same stashed
  winink ring producer the JNI path uses; hover/leave always forward;
  contact forwards as the WebView fallback; **twist stamped from the
  host rotation store** (DOM twist only as pre-stream fallback);
  throttled bridge proof log (`Android webview-pen bridge #n
  first_phase=…`). No WinTab/WinInk arbitration needed on Android.
- Kotlin unchanged this round except what TASK-203 already shipped
  (dispatch interception + float decode + standard hover fall-through
  with lockout arming).

## Evidence on Pad (physical pen, 120 s live logcat window)

- Cold launch: rotation stream already flowing
  (`InkPenEngine: rotation raw=… seq=61…241` within seconds, PenEngine
  registered; `03-workspace.png`).
- **Roll arrivals (Rust):** 33 throttled lines ⇒ first sampled
  `Android pen rotation IN #3660 deg=-42.00`, last `#3780 deg=94.00`
  → **≥3,780 posture events reached Rust** in the window.
- **Twist stamped on samples:** 90 throttled lines ⇒ up to
  `Android sample twist stamp #15480 twist=287.00 phase=2` — non-zero
  interpolated twist on real contact samples (phase 2 moves).
- **Hover bridge:** `Android webview-pen bridge #360 first_phase=0`
  and `#480 first_phase=0` (len=1) — phase-0 hover samples from the
  WebView standard path reach the ring producer (both throttled
  counters ⇒ hundreds of hover samples in-window). Preview ring
  visible over canvas (`03-workspace.png` centre; user drove the pen).
- Drawing works throughout (new chalk strokes in `04-after-test.png`);
  **no** `UnsatisfiedLinkError` / `nativeStylusRotation failed` lines
  for our app in the window (only unrelated system `NoSuchMethod`
  noise from other pids).

Build notes: first `cargo check` failed on `crate::android_host`
path (module lives under `native_engine`); fixed via re-export, second
check passes. APK build/install pass.

## Limits / owed

- **Feel judgment is the user's:** logs prove delivery + stamping +
  hover-ring arrival; whether the roll now *feels* as smooth as Krita
  (and whether the Twist-mode dab rotation reads continuous while
  drawing with a flat/chisel brush in Twist angle mode) needs the
  user's hand on it — say so in the handoff rather than claiming feel.
- If twist direction reads mirrored on glass, flip the one line in
  `current_sample_twist` (negate delta); if roll still feels steppy,
  measure ROM inter-event gaps from the raw `rotation raw=` cadence
  before adding filtering.
- Brush-angle-mode dependency is unchanged: only brushes set to
  Angle Dynamics = Twist follow roll (by design, same as desktop/CSP).
