# TASK-198 — Pad UX/Input fixes: viewport DPR offset, immersive mode, palm rejection + stylus-only

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194..197 diffs, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays read-only; preserve its existing dirty state.
No writes to the upstream GitHub repository.
**Risk:** Medium-High (input routing + window insets on real hardware; drawing must not regress).
**Depends on:** TASK-197 (Vulkan canvas + Focus Mode proven on Pad; Tauri v2 = Full GO).

## Why

Real use on the Pad after TASK-197 exposed three UX/input defects to fix before the
PDF Notebook work begins:

1. **Canvas offset/DPR mismatch:** the Nav minimap shows the canvas and strokes
   correctly, but on the main stage the white canvas is shifted up-left, mostly hidden
   behind the Sub Tool panel. The CSS-px → physical-px conversion of the canvas rect
   and/or pan/zoom between React and the engine disagrees somewhere in the pipe, so
   the rendered canvas position ≠ the Nav viewport frame ≠ the pen tip.
2. **System bars overlay the app menu:** the Android status bar (clock/battery) sits on
   top of the `File / Edit / Select` menu bar. Need true immersive fullscreen.
3. **No palm rejection / finger drawing control:** palm touches and single-finger
   drags on the canvas can draw unwanted strokes. Need TOOL_TYPE_PALM + FLAG_CANCELED
   drops, a Stylus-only setting (default on for Android) that blocks single-finger
   drawing on the canvas while keeping finger UI taps and two-finger pan/zoom, and a
   short stylus lockout after pen hover/lift.

## Scope

1. **Viewport/DPR audit & fix:** trace `canvasRect (left, top, width, height)` and
   pan/zoom from React (CSS px, `getBoundingClientRect`, `computePhysicalPixelRect`,
   `getEffectivePhysicalDpr`) through the `native_engine_set_viewport` IPC into
   `android_host::set_viewport` and the engine camera/viewport handling
   (`SetViewport`, `ViewportRect.dpr`). Make multiply/divide by DPR consistent end to
   end so the canvas lands exactly in the cutout, matching the Nav frame and the pen
   tip 1:1 on the 3200×2136 surface. Check the same pipe for the occluded-rects path
   if it shares the conversion.
2. **Immersive mode:** in `MainActivity`, `WindowCompat.setDecorFitsSystemWindows(window,
   false)` + `WindowInsetsControllerCompat` hiding `systemBars()` with
   `BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`, re-applied in `onWindowFocusChanged`.
3. **Settings switch:** React Settings gains `Stylus-only drawing (Disable finger
   drawing)`, default `true` on Android, persisted; state sent via a Tauri command to
   an Android-side flag in `MainActivity` (survives config changes; re-applied on start).
4. **Palm rejection + lockout in `dispatchTouchEvent`:**
   - Always drop `TOOL_TYPE_PALM` and events with `FLAG_CANCELED`, everywhere.
   - `stylusOnly = true`: inside the canvas cutout, forward only
     `TOOL_TYPE_STYLUS`/`TOOL_TYPE_ERASER` to ink-engine; block single-finger drawing
     there, but two-finger pan/zoom must still work and finger taps on React UI
     outside the canvas stay untouched.
   - Stylus lockout ~200–250 ms while the pen hovers or right after it lifts, so a
     trailing palm contact cannot disturb canvas gestures.

Out of scope: PDF Notebook crate, PenEngine/barrel features, desktop behavior changes
(beyond keeping the viewport conversion correct on existing platforms).

## Acceptance criteria

1. White canvas centered in the cutout matching the Nav minimap frame; stylus taps at
   4 corners + center land exactly at the pen tip 1:1 (screenshot + log evidence).
2. Android status bar hidden in immersive mode; app menu bar (`File / Edit / Select`)
   unobstructed (screenshot).
3. With Stylus-only on: palm rest / single-finger drag on canvas draws nothing; finger
   UI taps and two-finger pan/zoom still work; turning the switch off restores finger
   drawing (screenshots/logcat).
4. No regression: normal stylus drawing and Focus Mode still work; HOME cycle clean.
5. Boundaries: `krita/` untouched; outer tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-198/**`; upstream repo untouched.

## Write scope

`TASKS.md`, `docs/tasks/TASK-198/**`, and inside the fork:
`inkstudio-spike/src-tauri/**`, `inkstudio-spike/src/**`,
`inkstudio-spike/crates/ink-engine/**` (only if the viewport seam requires it),
`inkstudio-spike/android-spike/**`. No `krita/` writes, no upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13 (user declared TASK-197 Full GO for Tauri v2
and opened this UX/input round before the PDF Notebook). Pad on Wi-Fi ADB confirmed;
TASK-197 build still installed/running at claim time.
