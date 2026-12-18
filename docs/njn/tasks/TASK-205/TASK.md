# TASK-205 — Roll must drive the dab (Twist mode) + hover preview must show

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone +
TASK-194..204 diffs, uncommitted on `main`). `krita/` stays **read-only**.
**Risk:** Medium (brush-angle semantics + hover/cursor gating; must not break
Direction/Tilt brushes or TASK-199 routing).
**Depends on:** TASK-201 (twist stamp), TASK-204 (roll delivery + Android bridge).

## User report (physical pen, post-TASK-204)

"ยังไม่ได้ที่หมุนมาจาก path ไม่ใช่ จาก barrelroll และ hover ยังไม่ได้นะ" —
the rotation visible on screen comes from the stroke **path/direction**,
not from barrel roll, and hover still doesn't show. TASK-204 proved
delivery (rotation IN, twist stamps, bridge phase-0 arrivals) but never
proved the two visible behaviors. This task targets exactly those.

## Findings before claiming (code read, this session)

1. **Dab angle is mode-gated in the engine:**
   `brush/dynamics.rs::resolve_dab_angle_rad_independent` — `Twist =>
   pt.twist`, `Direction => stroke_angle_rad`, `None => 0`, etc. So a
   brush in Direction/default mode **cannot** show roll no matter how
   well twist is stamped. The visible rotation in the TASK-204
   screenshots is therefore expected Direction-mode behavior unless the
   active brush's `customTipAngleDynamics` actually syncs as `twist`.
   Sync chain to verify/fix: React `BrushSettings.customTipAngleDynamics`
   → `buildNativeBrushConfigPayload` (`customTipAngleDynamics:
   safeBs.customTipAngleDynamics ?? 'none'`) → Tauri command
   `native_engine_set_full_brush` → `NativeBrushConfig`
   (`custom_tip_angle_dynamics`, serde kebab-case enum) → engine
   `SetFullBrushConfig`. Any break (wrong preset loaded on Android,
   sync effect not firing, dual-brush mapping overriding, serde mismatch)
   silently falls back to Direction/None-looking behavior.
2. **Hover preview is multiply gated in the engine:**
   `cursor_suppressed = cursor_over_occluded || is_navigating ||
   policy.modal_open`, and `cursor_local_phys` is only set when the
   point is inside the engine viewport (`contains_phys`) — engine
   viewport on Android is **surface-local @0,0** (TASK-199), while
   bridge samples carry **window/client physical px** (React physX/Y =
   clientX × dpr). Phase-0 samples arriving in window coords can fall
   outside `contains_phys` (cutout-sized rect at 0,0) → cursor cleared.
   Also `NativeNavEvent::Hover` handling skips when
   `active_stroke_backend == 2` (our backend) — i.e. nav-hover is
   ignored while/after backend-2 strokes, and the sample-phase-0 path
   in `drain_tablet` matches `0 => {}` (no cursor update there? verify —
   cursor is set earlier in the sample handler at
   `viewport.contains_phys` branch, which needs the same coord fix).
   Occluded-rects sync (`set_occluded_rects` from React) can also mark
   the whole canvas occluded if rects are stale/window-space.
3. **React hover forwarding gates:**
   `scheduleNativeWebviewPenHover` returns early while
   `now < nativeHwTabletUntilMsRef` (hardware-probe backoff after a
   rejected batch — on Android the bridge now accepts, but the backoff
   is driven by `pushNativePenSamples` result; verify it clears), and
   `handleCanvasPointerMove` only schedules hover when
   `isNativeOwned && pointerType==='pen' && !inContact && buttons===0`.
   The pen's BT-Mouse identity produces `pointerType==='mouse'`
   events, which never enter the pen hover path at all.

## Fix plan

1. **Roll→dab proof path:** log the synced angle mode at the engine
   boundary (throttled: `custom_tip_angle_dynamics` value on
   SetFullBrushConfig) so "brush is in Twist mode in the engine" is
   provable, not assumed. Fix any sync break found. For the acceptance
   test use a brush explicitly set to Twist angle dynamics (Brush
   Studio), flat/chisel tip so rotation is visible independent of path.
2. **Hover coords:** make bridge/Android samples land in the same
   coordinate space the engine tests (`contains_phys`): either convert
   window→surface-local in the Android host (subtract cutout origin,
   like JNI samples already do — note React sends client-physical px;
   JNI path subtracts margin; bridge must do the same) or widen the
   engine test for backend 2. Prefer host-side conversion (single
   source of truth, matches TASK-198/199).
3. **Hover gates:** audit/fix `cursor_suppressed` inputs on Android
   (occluded rects window-space vs surface-local; modal_open flag from
   policy sync; nav-hover backend-2 skip) so a hovering pen over the
   canvas shows the ring. Keep DOM cursor behavior unchanged otherwise.
4. **BT-Mouse hover:** if the pen's hover arrives as mouse pointer
   events, ensure the React/DOM preview path shows the ring for those
   too (or document that engine hover requires pen-identity events and
   the mouse path drives the DOM cursor only). Decide by what the Pad
   actually emits (log pointerType distribution during hover).

## Acceptance criteria

1. **Roll drives dab:** with a Twist-mode flat brush, rolling the pen
   (contact or hover-drag) rotates the dab independent of stroke
   direction — screenshot series or live observation + log showing
   synced mode=`twist` and stamped twist reaching dab resolution.
   Direction-mode brushes unchanged (rotation follows path, by design).
2. **Hover preview shows:** pen floating over canvas shows/moves the
   brush ring following the tip; moving off-canvas/leave hides it
   (screenshot + phase-0-in-viewport log).
3. **No regression:** drawing, gestures, palm/lockout, TASK-199 routing,
   Direction/Tilt brushes, Focus/Welcome states — spot-checked.
4. `cargo check` (Android) + `tsc` (if React touched) + APK
   build/install pass; mode-sync log lines present on Pad.
5. Boundaries: `krita/` read-only; outer tree unchanged except
   `TASKS.md` and `docs/tasks/TASK-205/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-205/**`, fork as needed:
`src-tauri/src/android_host/mod.rs`, `src-tauri/src/tablet_input.rs`
(Android impl), `crates/ink-engine/src/**` (only if a gate/coordinate
fix truly belongs there), `src/**` (only if sync/hover-gate fix belongs
in React). Prefer host-side fixes; keep engine changes minimal and
justified.

## Claim

Claimed by Command Code on 2026-12-14 at the user's post-TASK-204
physical-pen report. Findings are code-read hypotheses with exact
locations; acceptance is written against visible behavior + logs.
