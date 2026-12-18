# TASK-206 — Twist mode still frozen: make roll drive the dab end-to-end

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell + Xiaomi Pad 8 (`yupei`, Focus Pen Pro) Wi‑Fi ADB.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`; fork workspace
`/media/DATA/project/perfectnote/inkstudio-spike` (upstream `praisesora/inkstudio` clone +
TASK-194..205 diffs, uncommitted on `main`). `krita/` stays **read-only**.
**Risk:** Medium (engine interpolation + Android host stamping; must not break
Direction/Tilt/None brushes or the just-restored hover).
**Depends on:** TASK-201 (twist stamp), TASK-204 (roll delivery + bridge),
TASK-205 (mode-sync proof + coords fix; hover back per user).

## User report (physical pen, post-TASK-205)

- **Hover is back** (works again after TASK-205 coords fix). ✔ regression-free.
- **Twist mode is completely frozen** ("twist แล้วมันนิ่งสนิท") — even with
  Angle Dynamics = Twist, rolling the pen does not rotate the dab/stroke
  at all. Earlier rounds proved delivery (rotation IN, twist stamps on
  samples, mode sync to engine); the visible dab still does not move.
- Ask: "เราจะเปิด engine ไปขอของ mi มาได้แล้วใช่ไหม" — can we now go ask
  Xiaomi's service for posture directly from the engine side? (Answer in
  handoff: we already bind `PencilEngineManagerService` from Kotlin and
  enable posture feature 1; there is no extra "engine-side request" —
  the remaining break is downstream of delivery.)

## Comparison: Krita (reference, read-only) vs ours

| Stage | Krita | Ours |
|---|---|---|
| Bind vendor service | `PenEngineClient.bind()` → `bindService(PencilEngineManagerService, BIND_AUTO_CREATE)` | Same (`PenEngineClient.kt` bind) ✔ |
| Register callback **with package name** (tx4) | Yes — required before enabling, else ROM delivers nothing | Yes (`registerWithPackage`) ✔ |
| Enable features (tx3) | posture(1)=1, touch film(2)=1 | Same ✔ |
| Decode posture | `handleMotionEvent`: source `0x01000010`, `ACTION_MOVE`, axis17 ×360 → int degrees | Same source/axis, float (TASK-203) ✔ |
| Marshal to native | `mMain.post` → JNI `stylusRotation(int)` | `main.post` → JNI `nativeStylusRotation(float)` → Rust `stylus_rotation` ✔ |
| Store | `KisStylusRotationProvider.setRotation`: normalize to **−180..180**, hasValue+age timer | Host keeps last-2 timestamped stamps (`RotationStamp`), interpolates prev→latest at sample time, `rem_euclid(360)` |
| Consume | `rotationFor(event)` returns **stored latest value directly** at paint-info build (per pointer event, dab time) | Engine: sample.twist → `transform_screen_tilt_twist_to_doc` → stabilizer circular EMA (tau 6 ms) → StrokePoint → spline `interpolate_angle_deg` → `resolve_dab_angle_rad_independent`: Twist ⇒ `pt.twist` |
| Fallback | `event->rotation()` (Qt tilt orientation) when no vendor value yet | `unwrap_or(0.0)` before first posture event |

Conclusion from the read: **the Xiaomi-service side is already
equivalent** (same bind/register/enable/decode). The freeze must be in
our downstream additions Krita doesn't have: (a) host interpolation,
(b) doc-transform, (c) stabilizer EMA + spline interpolation, or
(d) the Twist-mode strokes in the test never actually ran while samples
carried changing twist (TASK-205 capture had zero contact samples in
the Twist windows). This task instruments the dab itself — log the
`angle_rad` actually used for Twist-mode dabs — so "frozen" stops
being a guess.

## Suspects to verify/fix (in order)

1. **Segment resampling linear twist interpolation**
   (`engine.rs sample_segments_to_points` /
   `sample_segments_for_natural_paint`):
   `twist: seg.p0.twist + (seg.p3.twist - seg.p0.twist) * tf` — plain
   linear, **not wrap-aware**. Crossing 359°→1° sweeps backwards through
   ~180°, and more subtly any fast roll inside one segment gets
   averaged. Spline path (`interpolate_angle_deg`) is wrap-aware;
   these resamplers are not. Fix: wrap-aware delta there too.
2. **Host interpolation lag:** `current_sample_twist` interpolates
   prev→latest clamped to the interval; with posture cadence slower
   than pointer samples this lags one interval behind the pen (by
   design in TASK-204). If the pen rolls while stationary-ish (few
   pointer samples), twist barely reaches samples. Krita reads latest
   directly. Consider: stamp **latest** (no interpolation) in the host
   and let the engine stabilizer EMA (tau 6 ms) do the smoothing —
   matching Krita semantics — keep interpolation only if logs show
   steppiness. Decide by measurement, not taste.
3. **Doc-transform sign/offset:** `doc_twist = handedness *
   (twist - camera_rotation)`. With camera rotation 0 and no flips this
   is identity; verify no double-transform (samples entering stroke
   pipeline may already be doc-space for tilt — twist transform is
   gated by `transform_twist`; ensure Android backend-2 samples take
   the same path as desktop WinInk).
4. **Stabilizer EMA under stationary/moved gating:** twist is smoothed
   (tau 6 ms) even when the sample doesn't emit (should_emit=false
   paths return early with `initial_point` growth etc.) — verify twist
   still advances pos_twist/dab angle when rolling in place (hover
   cursor rotation uses `transform_sample_tilt_twist` ✔, dab path uses
   the stabilized sample ✔ — confirm no path drops twist to 0, e.g.
   corner convergence midpoints set `twist: sample.twist` ✔).
5. **Test validity:** TASK-205's Twist windows had no contact samples.
   This task's acceptance requires an actual Twist-mode drag while
   rolling, with dab-angle telemetry in log.

## Fix plan

1. Add throttled dab-telemetry proof in Twist mode: log
   `(angle_mode, pt.twist, angle_rad)` for emitted dabs (engine side,
   gated to Twist mode to avoid spam on other brushes).
2. Make segment resamplers wrap-aware for twist (reuse
   `interpolate_angle_deg` semantics).
3. Decide host stamping by measurement: if dab telemetry shows twist
   arriving piecewise-constant/steppy, keep interpolation; if it shows
   lag/freeze, switch host to stamp-latest (Krita semantics) and rely
   on stabilizer EMA. Document the choice with numbers.
4. Re-run the physical test properly: Twist-mode flat brush, close
   Brush Studio, draw straight line while rolling slowly; capture
   dab telemetry + screenshot; confirm dab rotation is roll-driven
   (independent of path direction) and continuous.
5. Regression spot-check: Direction brush still follows path, Tilt
   unchanged, hover preview still follows (TASK-205 win), gestures,
   palm/lockout, routing.

## Acceptance criteria

1. **Twist drives dab (visible):** Twist-mode flat brush, straight
   drag + slow roll ⇒ screenshot/telemetry showing dab angle tracking
   roll (telemetry log lines with changing `pt.twist`/`angle_rad`
   inside the Twist window; stroke visibly rotates independent of
   path direction).
2. **No freeze:** dab telemetry proves twist is non-constant while
   rolling; if it was frozen, the fix names the exact stage that was
   eating it (host interp / resampler / EMA / transform / test setup).
3. **Hover stays back:** pen floating over canvas shows/moves the ring
   (screenshot or user confirmation this round).
4. `cargo check` (Android) + APK build/install pass; PenEngine
   `registered=true`; mode-sync + dab-telemetry lines in log.
5. Boundaries: `krita/` read-only; outer tree unchanged except
   `TASKS.md` and `docs/tasks/TASK-206/**`.

## Write scope

`TASKS.md`, `docs/tasks/TASK-206/**`, fork:
`crates/ink-engine/src/**` (resampler wrap fix + telemetry log only if
needed), `src-tauri/src/android_host/mod.rs` (stamping decision),
`src-tauri/src/tablet_input.rs` (only if bridge twist path implicated).

## Claim

Claimed by Command Code on 2026-12-14 at the user's post-TASK-205
report (hover back ✔, Twist frozen). Comparison table above is from
direct reads of both codebases this session; suspects are ordered by
what the reads suggest, acceptance is against dab telemetry + glass.
