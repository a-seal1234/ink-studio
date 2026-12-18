# TASK-196 — Spike: Tauri v2 transparent WebView overlay on Android

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194/195 diffs, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays read-only; preserve its existing dirty state.
No writes to the upstream GitHub repository.
**Risk:** High Risk (third-party mobile shell feasibility; compositing unknown).

## Why

TASK-194/195 proved the forked `ink-engine` draws on the Pad through a native `SurfaceView`
host, with the document surviving surface loss. The open product decision is the UI shell:
keep the upstream **Tauri v2 + React** UI (shared across Linux/Android, keeps Vector layers
and Browser Guest Collaboration for free) vs drop it for **Jetpack Compose** (native Android
UI, but the whole React UI and its features would be rewritten/discarded). Before deciding,
spike the Tauri path on real hardware: does a transparent Tauri WebView overlaid on the
proven wgpu `SurfaceView` work — touches on React controls working, stylus passing through
the transparent area into the engine with full fidelity, and correct Z-order across
background/foreground?

## Scope

1. Run `tauri android init` in the fork (generates `gen/android`) and bring up a minimal
   Tauri Android app whose WebView has a **transparent background**, layered **above** the
   existing native `SurfaceView` host from TASK-194/195 (same engine, same stylus ring).
2. **Passthrough:** React buttons (e.g. color change / Undo) must work; stylus draws in the
   transparent canvas area must reach `ink-engine` complete (pressure, tilt, historical
   points, no perceptible latency regression) — the WebView must not swallow pen events.
3. **Lifecycle:** background/foreground cycles keep WebView↔SurfaceView Z-order correct
   (no blank/black slab, no occluded canvas), no crash, drawing continues after return.
4. Keep everything inside the fork workspace (`inkstudio-spike/src-tauri`, `src/`,
   `android-spike/`). Reuse the TASK-194/195 native host code; do not regress it.
   No `krita/` writes, no upstream-repo writes. No PDF/PenEngine work in this spike.

## Acceptance criteria

1. Tauri Android project builds (`tauri android build` debug APK) and installs/launches on
   the Xiaomi Pad 8; screenshot evidence.
2. React test controls respond (color/Undo or equivalent visible state change), logcat/screen evidence.
3. Stylus stroke drawn in the transparent region appears on the engine canvas with pressure
   variation; logcat shows samples reaching the engine (no WebView theft, no crash).
4. Background→foreground cycle: Z-order correct after return, drawing continues, no crash.
5. **Go/No-Go verdict recorded:** Tauri-overlay proven (→ adopt Tauri v2, then plan the
   clean-slate PDF notebook crate: sliding-window page cache, SQLite WAL dirty-tile save,
   f64 camera vs jitter at extreme zoom, reuse existing Vector layers) **or** blocked
   (→ fall back to Jetpack Compose immediately). Evidence linked either way.
6. `krita/` and the outer product tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-196/**` (git status before/after).

## Write scope

`TASKS.md`, `docs/tasks/TASK-196/**`, and inside the fork:
`inkstudio-spike/src-tauri/**`, `inkstudio-spike/src/**`, `inkstudio-spike/android-spike/**`,
`inkstudio-spike/crates/ink-engine/**` (only if the overlay seam requires it).
No `krita/` writes, no upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13, continuing TASK-193→195. Environment confirmed at
claim time: Xiaomi Pad 8 on Wi-Fi ADB, Android SDK (API 35/36) + NDK 27.3 at
`~/toolchain/android-sdk`, JDK 17, Node 26, fork at `fb04150` + TASK-194/195 diffs.
No overlapping writer on this scope.
