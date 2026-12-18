# TASK-203 verification — roll smoothness + standard Android hover

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Wi-Fi ADB. Build: debug APK from
`inkstudio-spike` (upstream `fb04150` + TASK-194..203 diffs, uncommitted on
`main`). Reference (read-only): Krita fork `PenEngineClient.java` /
`KisStylusRotationProvider.cpp` / `kis_painting_information_builder.cpp`.
`krita/` untouched; upstream repo untouched.

## What changed

### Roll smoothness (vs Krita)

Compared paths:

- **Krita:** `axis17*360` → `(int)` cast → `mMain.post` → JNI →
  `KisStylusRotationProvider` stores −180..180 as `qreal` → read latest
  value at dab creation (`rotationFor(event)` in the painting-information
  builder, stroke and hover). No stabilizer/event-time filtering on twist:
  the latest value is consumed directly per dab.
- **Ours (pre-203):** same int decode + `main.post`, then Rust stamped the
  latest *integer* degrees piecewise-constant onto every pointer sample,
  and the engine stabilizer applied its 6 ms circular EMA on top. Two
  step sources (int quantization at the source; latest-value stamping
  between posture events) plus EMA-only smoothing = the "less smooth
  than Krita" feel the user reported.

Fix (TASK-203):

- `PenEngineClient.kt`: degrees are now **float** end-to-end
  (`axisValue * 360f`, no `.toInt()`); `Listener.onStylusRotation(Float)`.
- `MainActivity.kt`: `nativeStylusRotation(Float)`, float listener/field.
- `native-lib.cpp`: `stylus_rotation_fn(float)`, JNI export `jfloat`.
- `android_host/mod.rs`: `RotationStamp { deg: f32, at_ms }` keeps the
  last **two** posture stamps; `current_sample_twist(now_ms)` wraps to
  0..360 and **circularly interpolates** along the shortest-path delta
  between the two stamps, extrapolated from the latest stamp by elapsed
  time (capped at one inter-posture interval so a stalled stream cannot
  run away). `pointer()` stamps it with the sample's own timestamp.
  `StylusRotationPayload.degrees` is now `f32`. The engine stabilizer's
  EMA is untouched (it now only cleans noise, as designed).

### Hover → standard Android path

- `MainActivity.dispatchTouchEvent`: hover ENTER/MOVE/EXIT are now
  **observe-only** — arm/clear the TASK-198 palm lockout (internal state),
  then always `return super.dispatchTouchEvent(event)`. No
  `forwardStylus` consumption for hover on any tool path.
- `android_host/mod.rs`: `pointer()` drops phases 0/4 defensively
  (hover actions still map to 0/4 so they can never become phantom
  stroke moves); the TASK-202 nav Hover/HoverLeave pushes are removed
  and `ANDROID_NAV_PRODUCER` is keepalive-only again.

## Evidence on Pad

- `cargo check --target aarch64-linux-android --lib`: pass (after fixing
  one f32/f64 slip in the interpolation `t` cast).
- Debug APK build + `adb install -r`: pass.
- Cold launch: `InkPenEngine bind bound=true → registered=true →
  feature(1,1)/(2,1) requested`; Restore dialog draws, workspace restores
  normally (`02-restored.png`, `04-after.png`).
- Regression spot-check: injected key 195 still pairs Kotlin+Rust
  (`pen gesture#1/#2`, tool flipped to Eraser in `04-after.png`).

## Limits / owed (explicit)

- **Physical-pen smoothness/hover glass pass not captured this round.**
  Two background logcat windows (75 s + 90 s) during the test contained
  **zero pen lines** (3,743 and 3,164 total log lines, none from
  `InkPenEngine`/`InkOverlay196`) — i.e. no roll/drag/hover events
  reached the app during those windows, so neither the float rotation
  stream nor the new standard-hover fall-through could be log-proven
  with the pen in hand. The code paths are compile/install/launch
  verified and the injection spot-check is clean; re-run the physical
  pass (roll a Twist-mode brush, hover the canvas) when the pen is in
  hand and confirm: (a) `rotation raw=` lines now carry fractional
  degrees, (b) dab rotation reads continuous, (c) hover ring follows
  via the WebView path with no `act=7/8/9` consumption in Kotlin logs.
- If the feel is still steppier than Krita after that, the remaining
  difference would be the ROM stream cadence itself (Krita consumes the
  same stream) — measure inter-event gaps from the raw log before
  adding more filtering.
