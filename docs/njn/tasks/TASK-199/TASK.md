# TASK-199 — Pad real-use bugs: canvas scale in Non-Focus, stylus routing for Lasso/Liquify, heavy-brush smoothness

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`) via Wi-Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone at
`fb0415054fd8bc35c9a2974937cdb13c9bedca6c` + TASK-194..198 diffs, uncommitted on `main`).
The `krita/` checkout (`pen-pdf`) stays read-only; preserve its existing dirty state.
No writes to the upstream GitHub repository.
**Risk:** Medium-High (render projection + input routing on real hardware; normal drawing must not regress).
**Depends on:** TASK-198 (viewport/DPR offset, immersive, palm/stylus-only proven on Pad).

## Why

Real use on the Pad after TASK-198 exposed three defects to finish before the
PDF Notebook work begins:

1. **Canvas scale distorted in Non-Focus Mode:** in Focus Mode proportions look
   correct (cutout == fullscreen 3200×2136), but in Non-Focus Mode the canvas is
   squeezed wrong (a circle on the main stage is not round vs the Nav minimap).
   Suspect the engine render path uses mismatched sizes for the swapchain
   surface, `render_pass.set_viewport`, `set_scissor_rect` and the
   projection/camera matrix: the fullscreen SurfaceView's buffer is
   3200×2136 while the cutout is smaller, so something stretches/scales
   inconsistently (or the viewport/scissor are set in one unit while the
   camera math uses another).
2. **Lasso shows no preview while dragging; Liquify/Effects unusable:** Kotlin
   `dispatchTouchEvent` intercepts every `TOOL_TYPE_STYLUS`/`ERASER` event and
   forwards it into the ink-engine brush ring. Tools that need WebView
   `PointerEvent`s (Lasso/Selection preview, Transform, Liquify, filter modals)
   therefore never receive pen events. Need tool-aware routing: sync the current
   tool/mode from React down to Kotlin/Rust; fast-path straight into the engine
   only for normal draw/erase tools (Brush/Eraser and equivalents), and let
   stylus events fall through to the WebView for Lasso/Selection/Transform/
   Liquify/Effects so previews and handlers work.
3. **Some brushes stutter while dragging (heavy brushes: Sumi Ink Wash,
   Texture, large Blending on Adreno 825 Vulkan):** profile two suspects —
   (a) GPU readback during an active stroke to update the Nav minimap / layer
   thumbnails too often (defer to pen-up or throttle if so); (b) stylus ring
   consumption in the render loop: whether all historical points of one vsync
   frame are batched into one GPU submit (good) or submitted per point (bad),
   plus any per-sample log spam on the hot path.

## Scope

1. **Scale audit & fix:** trace `SurfaceView` buffer size (3200×2136) vs the
   React cutout viewport (physical px, DPR 2.75) through `android_host`
   `set_viewport` into the engine render path (`acquire_frame_target`/
   `resize_surface`, `set_viewport`/`set_scissor_rect` on render passes,
   projection/camera uniforms). Make one consistent physical-px size
   `(cutout_w, cutout_h)` drive swapchain config, viewport, scissor and
   projection in both Focus and Non-Focus (or resize/offset the SurfaceView
   LayoutParams to the cutout if that is the cleaner seam — evaluate the
   SurfaceView-through-WebView compositing consequences first). Verify the
   pen-coordinate conversion stays 1:1 in both modes (TASK-198 margin
   subtraction must keep holding).
2. **Tool-aware stylus routing:** add a tool/mode sync channel React → Rust →
   Kotlin (existing precedents: `native_engine_set_viewport` cutout mirror,
   `native_engine_set_stylus_only`). Define the fast-path tool set from the
   app's actual tool list (brush/eraser-family tools that the engine ring
   handles natively; everything else — lasso/select/transform/liquify/
   effects/modals — releases the stylus to the WebView). Kotlin gating uses
   the synced mode; Rust ring guard mirrors it as defense in depth. Palm/
   cancel rejection and the hover lockout from TASK-198 stay in force on both
   paths.
3. **Brush profiling & fix:** reproduce stutter with Sumi Ink Wash / Texture /
   large Blending strokes on the Pad; capture frame-time/log evidence before
   and after. Check (a) readback/minimap/thumbnail updates during active
   strokes and (b) ring drain batching + hot-path logging in
   `dispatchTouchEvent`/`forwardStylus`/JNI. Fix what the evidence indicts
   (defer/throttle readbacks mid-stroke; batch submits; drop per-sample logs).

Out of scope: PDF Notebook crate, PenEngine features, desktop behavior changes
(beyond keeping shared engine paths correct), new brushes.

## Acceptance criteria

1. **Non-Focus scale:** a drawn circle on the main stage is round and matches
   the Nav minimap proportions exactly; pen tip lands 1:1 (screenshot + log).
2. **Lasso/Liquify:** dragging Lasso with the pen shows the dashed preview
   following the tip; Liquify/Effects open and deform the image with the pen.
3. **Brush smoothness:** fast Texture / Sumi Ink Wash strokes on the Pad no
   longer hitch; before/after frame-time or log evidence attached.
4. No regression: normal brush/eraser drawing, Focus Mode, stylus-only/palm
   behavior, HOME cycle all still work.
5. Boundaries: `krita/` untouched; outer tree unchanged except `TASKS.md` and
   `docs/tasks/TASK-199/**`; upstream repo untouched.

## Write scope

`TASKS.md`, `docs/tasks/TASK-199/**`, and inside the fork:
`inkstudio-spike/src-tauri/**`, `inkstudio-spike/src/**`,
`inkstudio-spike/crates/ink-engine/**` (only where the render/input seams
require it), `inkstudio-spike/android-spike/**`. No `krita/` writes, no
upstream-repo writes.

## Claim and planning

Claimed by Command Code on 2026-12-13 after real-use testing on the Pad
post-TASK-198. Pad reconnect pending at claim time (ADB daemon restart);
TASK-198 build remains installed on the device.
