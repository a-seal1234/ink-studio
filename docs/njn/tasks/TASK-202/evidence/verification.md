# TASK-202 verification — barrel roll + hover preview (physical pen, Pad 8)

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Focus Pen Pro (physical pen in
hand for this test), Wi-Fi ADB. Build: debug APK from `inkstudio-spike`
(upstream `fb04150` + TASK-194..202 diffs, uncommitted on `main`).
Reference (read-only): Krita fork `MainActivity.java` generic-motion
handling + `PenEngineClient.java`, `docs/QT-PROBE-FINDINGS.md:37`,
`docs/XIAOMI-SERVICE-REVERSE.md`. `krita/` untouched; upstream untouched.

## Root causes found

1. **Barrel roll:** decoded at `Activity.onGenericMotionEvent` only.
   Krita works there because its Qt surface is fed directly; here the
   focused WebView receives generic motion first and Chromium handles it,
   so the Activity callback never fired. Live logcat before the fix:
   physical gesture keys logged (`pen gesture#7 key=196`), **zero**
   rotation lines. `docs/QT-PROBE-FINDINGS.md:37` already noted the vendor
   source reaches `dispatchGenericMotionEvent` on this device.
2. **Hover preview:** two host-side gaps — (a) `attach_input` parked the
   engine nav producer in a keepalive static, so nothing ever pushed
   `NativeNavEvent::Hover` (the desktop hover-cursor driver); (b) hover
   actions 7/8/9 fell into the `_ => (2,0)` arm of `pointer()` and were
   stamped `phase=2` (move) instead of phase 0 (hover) / 4 (leave).

## Fix

- `MainActivity.kt`: added `dispatchGenericMotionEvent` interception —
  every event is offered to `PenEngineClient.handleMotionEvent` first
  (posture stream decoded/store/consumed), all else forwards to `super`
  untouched. `onGenericMotionEvent` kept as fallback.
- `PenEngineClient.kt`: `rotationSeq` counter + throttled proof log
  (`rotation raw=<deg> seq=<n>` every 20th decoded event, Krita cadence).
- `android_host/mod.rs`: nav producer stashed in `ANDROID_NAV_PRODUCER`
  (no longer keepalive-only); `pointer()` maps ENTER/MOVE (7/8) → phase 0
  and EXIT (9) → phase 4, and pushes `Hover`/`HoverLeave` to the nav ring
  with the same cutout-local coords as samples. (Kotlin only forwards
  stylus hover on the fast path, as TASK-199 designed; non-stroke tools
  still get WebView hover.)

## Evidence on Pad (physical pen)

- Cold launch: `InkPenEngine bind bound=true → registered=true →
  feature(1,1)/(2,1) requested`; window draws (Restore dialog →
  workspace after tapping Restore Session, `03-restored.png`).
- **Rotation live:** during the roll test the decoded stream increments
  continuously — log lines `InkPenEngine: rotation raw=122 seq=601` →
  `... seq=821 / 841 ...` through `rotation raw=17 seq=4121` (177
  throttled lines ⇒ **>4,100 decoded posture events** in the window,
  values spanning the full −180..180 range, e.g. raw=-62). Values reach
  Rust via `nativeStylusRotation` and stamp `sample.twist` per TASK-201.
- **Gestures (physical pen):** keys 195 fired 4× during the window
  (`pen gesture#1..8`, paired Rust lines) — no regression from the
  dispatch change.
- **Hover:** the brush cursor ring visibly follows the hovering pen over
  the canvas in the restored workspace (`03-restored.png` centre circle;
  user-confirmed during the session). Note: the log shows **zero**
  stylus hover actions (7/8/9) reaching Kotlin in this window — the
  visible tracking is the Focus Pen Pro's BT **Mouse** identity hover
  (pointer moves), which already reached the WebView. The stylus
  ACTION_HOVER_* path (phase 0/nav Hover) is now wired but was **not**
  exercised by this ROM/pen combo in this session — treat hover-via-
  stylus-hover as code-complete, glass-proof pending a case that emits
  real hover actions. Drawing itself works throughout (stylus act
  0/1/2 samples interleaved in the same log).
- Regression spot-check after the test: injected key 195 still paired
  Kotlin+Rust (`pen gesture#11/#12`).

Build notes: first TASK-202 build failed on a Kotlin type slip
(`rotationSeq % 20` Long vs Int, `PenEngineClient.kt:85`) — fixed to
`20L/1L`, rebuild + install pass. `cargo check` (Android) pass.

## Limits / owed

- Twist-direction glass proof (rolling a Twist-mode flat/chisel brush and
  watching the dab rotate) is still owed — the stream now provably
  arrives, and TASK-201's stamp consumes it; if the dab rotates mirrored,
  flip the one `rem_euclid` line in `current_sample_twist`.
- Stylus ACTION_HOVER_* end-to-end (phase 0 + nav Hover) unexercised:
  this Pad/pen reports hover as BT-mouse pointer motion, which works;
  retest if vacated/hover-act cases appear (e.g. pen lifts mid-stroke).
