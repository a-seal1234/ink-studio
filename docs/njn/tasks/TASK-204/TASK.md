# TASK-204 — Barrel roll + hover still dead on Pad: end-to-end repair with proof logs

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone +
TASK-194..203 diffs, uncommitted on `main`). `krita/` stays **read-only**.
**Risk:** Medium (input paths on brush + non-brush tools; must not break TASK-199 routing,
TASK-198 palm/lockout, or drawing).
**Depends on:** TASK-200 (PenEngine stream), TASK-201 (twist stamp), TASK-202 (dispatch
interception), TASK-203 (float/interpolation + standard-hover fall-through).

## User report (physical pen, post-TASK-203)

"เหมือนจะยังไม่ได้ barrel roll และ hover ทั้งคู่" — with the real pen,
neither barrel roll nor hover preview works. TASK-203 honestly recorded
that its two log windows captured zero pen lines, so the "wired" claim was
never glass-proven. This task re-proves from the wire up and fixes
whatever is actually broken.

## Findings before claiming (code read, this session)

1. **Roll delivery exists but is fragile:** Kotlin decodes in
   `dispatchGenericMotionEvent` → `handleMotionEvent` (source 0x01000010,
   axis 17, float since TASK-203) → `main.post` → JNI float → Rust
   `stylus_rotation` stores two timestamped stamps → `pointer()` stamps
   `current_sample_twist(now)` (circular interpolation) into
   `NativeInputSample.twist`. Engine consumes twist only for
   Twist-mode brushes (`resolve_dab_angle_rad`: `Twist => twist_deg`),
   after `transform_screen_tilt_twist_to_doc`. Gaps to verify/fix:
   - The TASK-203 interpolation **extrapolates forward** from the latest
     stamp (`latest + delta * t` where t grows after the latest stamp):
     with steady rolling this advances past the measured angle and can
     read as ahead-of-pen or reversed-feeling. Krita instead reads the
     **latest stored value directly at dab time** (no extrapolation).
     Fix candidate: interpolate **between** prev→latest at sample time
     (clamped to that interval), i.e. lag-by-one-interval smoothing, or
     simply stamp latest — decide by smoothness goal, but remove the
     forward extrapolation.
   - No proof log on the Rust side: if `stylus_rotation` never fires at
     runtime (e.g. JNI signature mismatch after the float change,
     exception swallowed in Kotlin try/catch), nothing shows it. Add
     throttled Rust log + Kotlin failure counter visibility.
   - WebView pen path (non-fast-path tools, and the fallback bridge in
     React) builds `twist` from `PointerEvent.twist`, which Android
     WebView does not populate from the vendor stream (always 0) — so
     DOM-path strokes can never roll. The bridge path must source twist
     from the host store, not the DOM event. (Check how desktop does it:
     WinTab/WinInk native packets carry twist; DOM is fallback only.)
2. **Hover is structurally dead on Android (two doors closed):**
   - Kotlin: hover now falls through to `super` (WebView) — good — but
   - React: `handleCanvasPointerMove` only forwards hover into the
     engine when `isNativeOwned && pointer is pen && !inContact &&
     buttons===0`, via `scheduleNativeWebviewPenHover` → phase 0 →
     `pushNativePenSamples`, **and**
   - Rust Android stub: `android_impl::push_webview_pen_samples`
     unconditionally returns `false` (line ~6560) — every WebView pen
     sample incl. hover is discarded on Android. The Windows/Linux
     impls run arbitration and push into the ring; Android has none.
   - Plus `android_host::pointer()` drops phases 0/4 defensively
     (TASK-203), so the JNI path can't carry hover either.
   Net: hover preview has no engine-bound path at all on Android; only
   the DOM cursor (if any) can move. Fix: implement the Android
   `push_webview_pen_samples` (accept hover/leave + contact samples into
   the same winink ring the JNI path uses — the ring producer is already
   stashed in `android_host`; tablet_input needs access to it, mirroring
   `attach_engine_rings_android`), and stop dropping phase 0/4 in
   `pointer()` (push them; engine already handles phase 0 as hover per
   tablet_input.rs:25 and phase 4 as leave). Keep Kotlin fall-through
   (standard Android delivery to WebView = where React gets the events).
3. **Krita reference** (read-only): same posture decode
   (`onGenericMotionEvent`, axis 17 ×360 → int → JNI → qreal provider →
   `rotationFor(event)` at paint-info build). Krita has no WebView and
   no arbitration layer, which is why their path is short. Ours must
   make the arbitration layer pass samples instead of dropping them.

## Fix plan

1. **Roll:** remove forward extrapolation; stamp interpolated value
   between prev/latest within their interval (fallback latest). Add
   throttled Rust-side proof log in `stylus_rotation` (value + stamp
   count) and surface Kotlin JNI failures (log once per failure burst,
   not swallowed silently). Ensure the WebView-bridge path
   (`push_webview_pen_samples` Android impl, see 2) stamps twist from
   the host rotation store instead of the DOM event.
2. **Hover:** implement Android `push_webview_pen_samples`:
   - accept samples when engine attached; arbitration minimal for
     Android (no WinTab/WinInk competitors): accept hover(0)/leave(4)
     always; accept contact (1/2/3) only when the fast-path gate is
     open (mirror `NATIVE_STROKE_ENABLED` semantics — actually the JNI
     path already owns contact on fast-path tools; the bridge is the
     fallback for when WebView got the pen. Keep it simple and
     consistent with TASK-199: if `!nativeStrokeEnabled`, bridge owns
     contact; if enabled, JNI owns contact and bridge hover still
     forwards for preview).
   - push into the stashed winink ring producer (share via
     `crate::tablet_input` attach, same pattern as
     `attach_engine_rings_android`).
   - remove the phase 0/4 drop in `pointer()` (push normally).
3. **Proof:** Pad session with the physical pen while logcat captures:
   roll → Kotlin `rotation raw=` (fractional) + Rust stamp log + a
   stamped sample carrying non-zero twist (throttled sample log);
   hover → phase-0 samples reach the ring (log) and the preview ring
   visibly follows the pen over the canvas; Twist-mode brush drag shows
   continuous dab rotation. Screenshots for hover + rolled stroke.

## Acceptance criteria

1. **Roll:** with the pen rolling (hover or drawing), logcat shows the
   full chain Kotlin → Rust store → non-zero `sample.twist`; a Twist-mode
   brush's dab visibly rotates while drawing (screenshot).
2. **Hover:** pen floating over the canvas moves the brush preview ring
   (screenshot + phase-0 ring log); pen leaving hides it.
3. **No regression:** drawing, gestures 194–197, palm rejection +
   lockout, TASK-199 tool routing (Lasso/Liquify still get pen in
   WebView tools), TASK-198 stylus-only — spot-checked on Pad.
4. `cargo check` (Android) + debug APK build/install pass; PenEngine
   `registered=true`; no JNI signature errors in log.
5. Boundaries: `krita/` read-only; outer tree unchanged except
   `TASKS.md` and `docs/tasks/TASK-204/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-204/**`, fork:
`inkstudio-spike/src-tauri/src/android_host/mod.rs`,
`inkstudio-spike/src-tauri/src/tablet_input.rs` (Android impl only),
`.../com/inkstudio/app/MainActivity.kt` / `PenEngineClient.kt` (logging
only if needed), `.../cpp/native-lib.cpp` (only if signature fix needed).
React only if the bridge twist source requires it (prefer host-side).

## Claim

Claimed by Command Code on 2026-12-14 at the user's physical-pen report.
Findings above are from code reads this session (Kotlin dispatch, Rust
stamp/interpolation, Android `push_webview_pen_samples` stub returning
false, engine twist consumption, Krita reference) — not yet runtime-proven;
Acceptance is written against runtime proof for exactly that reason.
