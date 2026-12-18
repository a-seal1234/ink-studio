# TASK-200 — Xiaomi Focus Pen Pro shortcuts on Android (barrel buttons, vendor gestures, barrel rotation)

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194..199 diffs, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays **read-only**; its shipped implementation is the
reference only. No writes to the upstream GitHub repository, no upstream KDE/Krita writes.
**Risk:** Medium (new vendor-service client on the Pad ROM; must fail soft off Xiaomi hardware).
**Depends on:** TASK-199 (tool-aware stylus routing + log-throttled fast path proven on Pad).

## Why

The Focus Pen Pro is the primary input on the Pad, but Ink Studio Android only
receives tip contact today — the pen's shortcut surface is unused:

1. **Barrel buttons:** the engine already remaps stylus buttons to actions
   (`ModifierKeyBindings.stylus_button1/2`, buttons bit 1/2 → eyedropper/pan/
   temp-eraser/...), but the Android path never sends button state:
   `MainActivity.forwardStylus` doesn't read `event.buttonState` and
   `android_host::pointer` hardcodes `buttons` from the action phase.
2. **Vendor gestures:** the shipped Krita fork (see `docs/PEN-SETTINGS.md`,
   `docs/KRITA-PEN-INTEGRATION.md`, `docs/XIAOMI-SERVICE-REVERSE.md`,
   `docs/AAR-AND-DISTRIBUTION.md`, `krita/packaging/android/apk/src/org/krita/android/PenEngineClient.java`)
   proved on this exact Pad: bind
   `com.xiaomi.touchservice.pencilengine.PencilEngineManagerService`,
   register our callback **with the package name** (transact 4) *before*
   enabling feature 1 (posture/roll) and feature 2 (touch film), then
   gesture keys 194 (squeeze), 195 (double press), 196/197 (slide up/down)
   arrive at `dispatchKeyEvent`, and barrel rotation arrives as
   `MotionEvent` source `0x01000010`, `ACTION_MOVE`, axis 17 × 360 = degrees.
   No vendor AAR/code is shipped — a small self-written Binder client is the
   whole integration, exactly as Krita ships it.

Goal: make the pen's shortcuts usable in Ink Studio Android — barrel buttons
through the existing engine remapping, and the four vendor gestures plus
barrel rotation mapped onto Ink Studio actions (eraser toggle, brush size,
eyedropper, popup palette, undo, ...), remappable where the app already has
a settings surface for it.

## Scope

1. **Barrel buttons end-to-end:** `forwardStylus` reads
   `event.buttonState` (BUTTON_STYLUS_PRIMARY/SECONDARY) → JNI → Rust
   `pointer()` merges bits 1/2 into the sample `buttons` (bit 0 tip, bit 3
   eraser unchanged). Verify against the engine's existing barrel handling
   (`is_native_stroke_tool` gating in TASK-199 stays: buttons only matter on
   the fast path; off-path they fall through to the WebView as before).
2. **Vendor gesture client:** Kotlin `PenEngineClient` in the Ink Studio
   `MainActivity` (protocol constants in one small file, mirroring Krita's
   measured contract): bind service, `DeathRecipient`, register callback
   **with package name first** (tx 4), then enable feature 1 + 2 (tx 3).
   Fail soft (log once, no-op) when the service is absent. Marshals
   callbacks to the main thread.
3. **Gesture keys → actions:** capture key codes 194–197 in
   `dispatchKeyEvent` (ignore squeeze repeats), forward via JNI to Rust →
   Tauri event → React handlers. Default mapping (remappable in Settings
   alongside the existing modifier-key bindings where practical):
   squeeze → popup/quick palette or eyedropper, double press → temp eraser
   toggle, slide up/down → brush size +/−. Consume the key (don't forward
   to Qt/WebView) to avoid double handling, per the Krita contract.
4. **Barrel rotation:** decode `axis17 * 360` from source `0x01000010`
   MOVE events in Kotlin, forward degrees to Rust/React; wire to the brush
   angle/twist input the engine already accepts (`tight` rotation source)
   if the seam is small, otherwise surface it as a pointer-stat/event for
   the next step. Stream-down = rotation unknown (never fake 0).

Out of scope: shipping/loading any Xiaomi vendor code or AAR; PenEngine
prediction/auth/color-pick features; desktop pen behavior; the web-host
question (answered in the handoff, separate future task).

## Acceptance criteria

1. Holding a barrel button while dragging applies the mapped engine action
   (e.g. temp eraser erases, pan pans) — log + screenshot evidence; with the
   button unmapped (`none`), painting is unaffected.
2. `adb shell input keyevent` injection of 194–197 (and the physical pen
   when available) triggers the mapped actions with exactly one log/event
   per press (squeeze repeats ignored); no `Unhandled key code` noise.
3. Barrel rotation stream decodes degrees in the −180..180 range while the
   pen rolls (log evidence); absent on non-Xiaomi devices = clean no-op.
4. No regression: normal drawing, TASK-199 routing (fast-path/WebView
   split), palm/stylus-only behavior, HOME cycle all still work.
5. Boundaries: `krita/` read-only; no vendor code/artifacts added anywhere;
   outer tree unchanged except `TASKS.md` and `docs/tasks/TASK-200/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-200/**`, and inside the fork:
`inkstudio-spike/src-tauri/**`, `inkstudio-spike/src/**`,
`inkstudio-spike/crates/ink-engine/**` (only if a seam demands it — expected
none). No `krita/` writes, no upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13. Reference implementation read (not
modified) from the Krita fork at `krita/packaging/android/apk/src/org/krita/android/`
plus `docs/PEN-SETTINGS.md` / `docs/KRITA-PEN-INTEGRATION.md` /
`docs/XIAOMI-SERVICE-REVERSE.md` / `docs/AAR-AND-DISTRIBUTION.md` in the main
repo; upstream InkStudio has no Xiaomi pen code. Pad enumerates Focus Pen Pro
as Pen + BT Mouse + BT Keyboard devices.
