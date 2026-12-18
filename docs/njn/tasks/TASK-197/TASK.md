# TASK-197 — Unlock Vulkan/Android native canvas + tablet Focus Mode

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194/195/196 diffs, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays read-only; preserve its existing dirty state.
No writes to the upstream GitHub repository.
**Risk:** High Risk (cross-platform engine activation + UI mode wiring on real hardware).
**Depends on:** TASK-196 (transparent overlay + stylus passthrough proven; React
`native_engine` still inactive on Android — this task removes that blocker).

## Why

TASK-196 proved the platform pieces on the Pad: transparent Tauri WebView over the
wgpu `SurfaceView`, finger driving React, stylus bypassing Chromium into the Rust ring,
detach/re-attach lifecycle. The remaining blocker was app-level: the frontend's
`native_engine` never activates on Android, so `data-native-canvas` cutout stays off,
the opaque `body` background covers the canvas, and the Studio sits on
"Initializing DirectX 12 graphics engine..." forever. This task makes the forked
engine a first-class native canvas on Vulkan/Android (cutout opens, real canvas shows,
pen draws visibly), and adds a tablet Focus Mode: hide docks/menu/layers, canvas goes
full-screen, with a small floating exit control — and the Android touch dispatch must
track the cutout rect so the pen can draw right up to the edges previously covered
by panels.

## Scope

1. **Unlock canvas (Rust + React):** audit `src-tauri` (`native_engine` status/ready
   path, `#[cfg(target_os = "windows")]` gates, hardcoded `"dx12"` backend checks) and
   the React bridge (`nativeEngineBridge`, AppShell/App). Make `"vulkan"` +
   `target_os = "android"` a valid native graphics engine exactly like DX12 is on
   Windows: status reports active, `native-engine://ready` emits, React sets
   `data-native-canvas="true"`, cutout opens, and the `SurfaceView` (Adreno 825
   Vulkan) canvas is actually visible under the WebView.
2. **Single document truth:** strokes visible on screen must be drawn into the document
   the user sees (the React/native_engine document), not only the TASK-195/196 spike
   host's hardcoded 3200×1989 document. Reconcile the two engines/documents so pen
   input forwarded from Android lands in the active canvas.
3. **Focus Mode (tablet):** add a visible Focus Mode toggle on the UI; when on, hide
   side panels, layer panel, menu bar and non-essential chrome; `data-native-canvas`
   expands full-screen. Keep a small floating exit button (visible while in Focus
   Mode) to return, and if feasible a small floating pill for primary tools
   (pen/eraser/undo). Toggling off must restore the previous UI exactly.
4. **Android rect sync:** whenever Focus Mode toggles or the cutout rect changes, send
   the new rect to the Android side so `dispatchTouchEvent` drawing area matches the
   visible canvas — no dead zones where panels used to be.

Out of scope: PDF notebook crate, PenEngine/barrel features, upstream-sync policy,
desktop behavior changes beyond making the backend check platform-correct.

## Acceptance criteria

1. Studio UI opens on the Pad with **no DX12 wait**: canvas from the Vulkan
   `SurfaceView` is visible, screenshot evidence.
2. Stylus drawn in the canvas area **appears on screen** (visible stroke), logcat shows
   samples reaching the active document's engine.
3. Focus Mode on: panels/menu/layers hidden, canvas full-screen (screenshot);
   stylus draws correctly in the edge strips formerly covered by panels.
4. Focus Mode off via floating exit: previous UI restored without distortion (screenshot).
5. No crash across repeated toggles and a HOME→return cycle; logcat clean of
   PANIC/FATAL.
6. Boundaries: `krita/` and the outer product tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-197/**`; upstream repo untouched.

## Write scope

`TASKS.md`, `docs/tasks/TASK-197/**`, and inside the fork:
`inkstudio-spike/src-tauri/**`, `inkstudio-spike/src/**`,
`inkstudio-spike/crates/ink-engine/**` (only if the activation seam requires it),
`inkstudio-spike/android-spike/**`. No `krita/` writes, no upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13, continuing TASK-193→196. TASK-196 handoff named
this blocker explicitly (React `native_engine` inactive on Android → cutout off →
opaque body). Xiaomi Pad 8 on Wi-Fi ADB confirmed at claim time.
