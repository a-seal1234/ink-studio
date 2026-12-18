# TASK-200 verification — Focus Pen Pro shortcuts (Pad injection)

Device: Xiaomi Pad 8 (`yupei`, 3200×2136, Adreno 825/Vulkan), Wi-Fi ADB.
Build: debug APK from `inkstudio-spike` (upstream `fb04150` + TASK-194..200
diffs, uncommitted on `main`). Reference (read-only): shipped Krita fork
PenEngineClient/MainActivity/MainActivity dispatchKeyEvent + main-repo docs
`PEN-SETTINGS.md` / `KRITA-PEN-INTEGRATION.md` / `XIAOMI-SERVICE-REVERSE.md` /
`AAR-AND-DISTRIBUTION.md`. No vendor code/AAR shipped; `krita/` untouched;
upstream repo untouched.

## What shipped

1. **Barrel buttons:** `MainActivity.forwardStylus` reads
   `MotionEvent.buttonState` (BUTTON_STYLUS_PRIMARY=32 / SECONDARY=64) and
   forwards it (historical + current samples) through the C++ bridge into
   Rust `pointer()`, which maps to engine bits 2/4 (bit0 tip, bit3 eraser
   unchanged). Existing engine remapping (eyedropper/pan/temp-eraser via
   `ModifierKeyBindings`) now works on Android with no engine changes.
2. **PenEngineClient.kt:** self-written client mirroring the measured
   protocol — bind `com.xiaomi.touchservice.pencilengine.PencilEngineManagerService`,
   `linkToDeath`, register callback **with package name first** (tx4), then
   enable feature 1 (posture/roll) + feature 2 (touch film) (tx3). Fail-soft
   (log once) off Xiaomi. Binder callbacks marshaled to the main thread.
3. **Gesture keys:** `dispatchKeyEvent` captures 194 (squeeze) / 195
   (double-press) / 196-197 (slide up/down), forwards to JNI → Rust →
   Tauri events (`native-engine://stylus-gesture` / `stylus-rotation`), and
   consumes the key (WebView/Qt never double-handles). React defaults:
   squeeze→pipette, double-press→eraser toggle, slide→brush-size step
   (`stepBrushSizePreset`). Repeats (held squeeze) ignored in Rust log and
   React handler.
4. **Barrel rotation:** `onGenericMotionEvent` → `PenEngineClient.handleMotionEvent`
   decodes `axis17 × 360` (source `0x01000010`, ACTION_MOVE) to degrees
   −180..180 → JNI → Rust → Tauri event → React ref (telemetry seam; brush
   angle consumption is a follow-up).

## Evidence on Pad

- Cold launch log (pid 15462): `InkPenEngine: bind requested bound=true` →
  `registered=true` → `feature(1,1) requested` → `feature(2,1) requested`
  (same contract as the shipped Krita client on this Pad).
- Injected keys (live, pid 16313): Kotlin
  `InkOverlay196: pen gesture#13 key=195 act=0 repeat=0` (+UP `act=1`) and
  Rust `[native_engine] Android pen gesture key=195 action=0 repeat=0`;
  same shape for 196 (`#15/#16`) and 197 (`#17/#18`, then `#21-24`).
- Screen results: 195 double-press toggled Eraser→Brush (status bar
  `Eraser` → `Brush`; see `11-final-keys.png` vs `10-after-keys.png`).
  196 slide-up stepped Size 40→50px (`12-size-up.png`); two 197 slide-downs
  stepped 50→40→30px (`13-size-down.png` Tool Property + Brush Size badge).
- Boot/quirk note: first relaunches after install showed a black screen
  (window INVISIBLE, engine detached to CPU-compat splash guard) until the
  display was force-woken (`svc power stayon`, WAKEUP, keyguard dismiss,
  long `screen_off_timeout`); after that, cold launch draws normally and
  a live workspace screenshot follows (`09-wake-bright.png`,
  `10-after-keys.png`). This is a Pad power-state quirk, not PenEngine:
  `registered=true` fired on every cold launch including the black ones.

## Limits / owed

- Gesture evidence is ADB key injection (works because the ROM routes
  injected keys through the same `dispatchKeyEvent`); physical Focus Pen
  Pro squeeze/slide/double-tap glass pass still owed before calling the
  vendor gestures "hand-verified".
- Barrel-button evidence is wiring-complete (buttonState reaches Rust
  bits 1/2); physical held-button sampling still owed — `adb shell input`
  cannot synthesize stylus buttonState.
- Barrel rotation is decoded and forwarded as a Tauri event/ref; no brush
  consumes it yet (follow-up: rotation-sensitive brush angle/twist).
- Guest-web multiplayer question answered separately in the handoff:
  host-served page on Android is not recommended (WebRTC secure-context,
  background-kill, off-LAN reachability); the viable shape is public HTTPS
  guest page (existing Vite build/GitHub Pages) with the in-app hub.
