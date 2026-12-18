# TASK-202 — Barrel roll never arrives: intercept at dispatchGenericMotionEvent

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone +
TASK-194..201 diffs, uncommitted on `main`). `krita/` stays **read-only**.
**Risk:** Low–medium (input dispatch on the Android host; wrong interception would eat
events, so the fix must observe-and-forward, never swallow non-posture events).
**Depends on:** TASK-200 (PenEngineClient + onGenericMotionEvent wiring), TASK-201 (twist stamp).

## Symptom (reported by user with the physical pen in hand)

Barrel roll has no effect on brushes. Confirmed by live logcat during the
report: physical slide gestures produced `pen gesture#7 key=196` +
`Android pen gesture key=196` (20:21:46 and 20:21:47), i.e. keys 194–197
work with the real pen — but there is **zero** rotation log/activity.

## Root-cause hypothesis

The posture stream (`MotionEvent`, source `0x01000010`, axis 17,
`ACTION_MOVE`) is decoded in `MainActivity.onGenericMotionEvent`. In the
Krita reference that works because Krita's `onGenericMotionEvent` is fed
directly (Qt surface). In Ink Studio the hierarchy is
`Activity → FrameLayout → WebView (focused)`: by Android's input dispatch
rules, generic motion goes to the **focused view** (`WebView` →
`dispatchGenericMotionEvent` → `onGenericMotionEvent` on the view) and only
falls through to the Activity's `onGenericMotionEvent` if unhandled —
Chromium's WebView handles the stream, so the Activity callback never
fires. `docs/QT-PROBE-FINDINGS.md:37` already recorded on this device that
the vendor source reaches `dispatchGenericMotionEvent` (the Activity-level
dispatch), which is the correct interception point here.

## Fix

1. Override `dispatchGenericMotionEvent` in `MainActivity`: offer every
   event to `PenEngineClient.handleMotionEvent` first (posture stream →
   decode/store/emit, return `true`/consume as today), otherwise call
   `super.dispatchGenericMotionEvent(event)` unchanged (WebView/SurfaceView
   keep receiving everything else exactly as before).
2. Keep `onGenericMotionEvent` as-is (harmless fallback, same handler).
3. Add throttled proof logging on the Kotlin side (e.g. rotation decode
   count/value every ~20th event, mirroring the Krita `[pen] rotation raw`
   cadence) so the physical-roll test is visible in logcat without
   flooding the hot path.

## Hover preview missing (folded in — user report)

Hover preview (brush ring / tip circle while the pen floats above the
glass) is also gone. Two causes, both in the Android host:

1. The engine drives the hover cursor primarily from
   `NativeNavEvent::Hover/HoverLeave` (desktop hosts push these);
   `attach_input` instead parks the nav producer in a keepalive static —
   nothing on Android ever pushes, so the cursor/preview never follows a
   hovering pen on the fast path.
2. Hover actions (ENTER=7, MOVE=8, EXIT=9) hit the `_ =>` arm of
   `pointer()`'s action match and are stamped `phase=2` (move) with
   pressure 0 — the engine reads them as out-of-contact moves, not
   hover; correct mapping is phase 0 (hover), with EXIT as phase 4
   (leave) per the engine's phase convention (tablet_input.rs:886).

Fix (in scope): stash the nav producer in `attach_input`; in `pointer()`
push `Hover` (cutout-local coords, same origin math as samples) for
ENTER/MOVE and `HoverLeave` for EXIT, and map 7/8 → phase 0, 9 → phase 4.
WebView-path hover (non-stroke tools) keeps falling through in Kotlin as
TASK-199 designed.

Out of scope: interpreting/applying twist beyond TASK-201's stamp; any
engine/React changes; gesture keys (already proven with the real pen).

## Acceptance criteria

1. With the physical pen rolling over the canvas (or hovering), logcat
   shows decoded rotation values arriving at the Activity and reaching Rust
   (`nativeStylusRotation` / `LAST_ROTATION_DEG` updated); count increments
   while rolling, stops when still.
2. No input regression: drawing, gestures 194–197, palm/stylus-only,
   TASK-199 tool routing all still work (spot-check on Pad).
3. Android debug APK builds/installs; app launches with PenEngine
   `registered=true`.
4. Boundaries: `krita/` read-only; outer tree unchanged except `TASKS.md`
   and `docs/tasks/TASK-202/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-202/**`, fork:
`inkstudio-spike/src-tauri/gen/android/app/src/main/java/com/inkstudio/app/MainActivity.kt`
(and `PenEngineClient.kt` only if the proof log lives there).

## Claim

Claimed by Command Code on 2026-12-14 after the user's physical-pen report.
Evidence before claiming: live logcat showing real-pen gesture keys with
zero rotation lines; code read of both Activities (ours + Krita reference).
