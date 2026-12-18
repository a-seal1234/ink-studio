# TASK-195 — Engine survives surface loss (detach/attach, no respawn)

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194 AndroidNdk variant, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays read-only; preserve its existing dirty state.
No writes to the upstream GitHub repository.
**Risk:** High Risk (render-thread lifecycle inside the forked engine).

## Why

TASK-194 proved the forked `ink-engine` draws on the Pad through a real Android surface,
but the host lifecycle is **shutdown + respawn**: `surfaceDestroyed` joins and kills the
engine thread, so the in-memory document (the user's drawing) is lost every time the app
is backgrounded, the screen turns off, or the surface is recreated. The user chose option
(ข): keep the engine alive across surface loss — detach the surface, pause rendering,
re-attach on the next `surfaceCreated`, document intact. (Option (ก), save-to-disk before
death, was rejected for this round.)

## Scope

1. Add engine commands (e.g. `DetachSurface` / `AttachSurface(target)`) handled on the
   render thread: detach drops the `wgpu::Surface` + swapchain **without** joining the
   thread or dropping document/history/GPU tile state; attach creates a fresh surface on
   the new window, reconfigures, and resumes presenting.
2. While detached: input rings keep accepting samples without panicking; the loop must not
   busy-spin, must not present to a dead surface, and must not lose the document.
3. Reuse the existing device-rebuild recovery seam (`surface_target_for_recovery`) wherever
   possible instead of inventing a parallel path; record any new seam in evidence.
4. Android host: `onSurfaceDestroyed` → detach (release the `ANativeWindow` ref only after
   detach is acknowledged/joined on the render thread); `onSurfaceCreated` → attach with the
   fresh window. `onSurfaceChanged` keeps the TASK-194 `SetViewport` resize path.
5. Keep changes inside `inkstudio-spike/crates/ink-engine/**` and
   `inkstudio-spike/android-spike/**`. Pure Native scope stands: no Tauri/WebView, no PDF,
   no Xiaomi PenEngine in this task. (UI-shell choice remains open, user is still deciding;
   PDF notebook will be a clean-slate build later, not based on Krita `pdfio`.)

## Acceptance criteria

1. Engine diff vs upstream recorded (file list + stat); `cargo check` passes for
   `aarch64-linux-android` and host Linux.
2. On-device: draw a stroke → background the app (HOME/other app) → return → the **same
   drawing is still on screen** and further strokes append to it. Screenshot evidence.
3. Screen off → unlock → return: same document intact, drawing continues, no crash/panic
   in logcat (secure lock screen may need one manual unlock by the user).
4. No panic, no wedged/black surface after ≥2 detach/attach cycles; logcat shows the
   detach/attach path taken.
5. `krita/` and the outer product tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-195/**` (git status before/after).

## Write scope

`TASKS.md`, `docs/tasks/TASK-195/**`, `inkstudio-spike/crates/ink-engine/**`,
`inkstudio-spike/android-spike/**`. No `krita/` writes, no upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13, continuing TASK-194 (user hand test on glass passed).
Environment confirmed at claim time: Xiaomi Pad 8 on Wi-Fi ADB, Android SDK/NDK installed,
fork at `fb04150` + TASK-194 diff (+107/−1, uncommitted). No overlapping writer on this scope.
