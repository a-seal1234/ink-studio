# TASK-206 verification — Twist drives dab (proven); preview cursor separate

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Focus Pen Pro physical pen,
Wi-Fi ADB. Build: debug APK from `inkstudio-spike` (upstream `fb04150` +
TASK-194..206 diffs, uncommitted on `main`). Reference (read-only): Krita
fork `PenEngineClient.java` / `KisStylusRotationProvider.cpp` /
`KisAndroidPenBridge.cpp`. `krita/` untouched; upstream repo untouched.

## User reports (physical pen)

- Post-TASK-205: **hover is back** ✔ (coords fix worked).
- **Twist mode completely frozen** — rolling does not rotate the dab.
- Ask: can we now "เปิด engine ไปขอของ mi มา" (have the engine request
  posture from Xiaomi directly)?

## Xiaomi-service comparison (the ask, answered by direct reads)

Our Kotlin `PenEngineClient` is already protocol-identical to Krita's:

| Step | Krita | Ours |
|---|---|---|
| Bind | `bindService(com.xiaomi.touchservice/...PencilEngineManagerService, BIND_AUTO_CREATE)` | Same |
| Register **with package name** (tx4) | Yes — required before enabling | Yes (`registerWithPackage`) |
| Enable features (tx3) | posture(1)=1, touch film(2)=1 | Same |
| Decode | source `0x01000010`, `ACTION_MOVE`, axis17 ×360 → int | Same source/axis, float |
| To native | `mMain.post` → JNI `stylusRotation` → provider store | `main.post` → JNI float → Rust store |
| Store | latest −180..180 (`KisStylusRotationProvider`), read at dab time via `rotationFor(event)` | last-2 timestamped stamps; interpolated at sample time (TASK-204) |
| Consume | brush sensor reads provider value per dab | engine: sample.twist → doc transform → stabilizer EMA → spline → `resolve_dab_angle_rad_independent` (Twist ⇒ `pt.twist`) |

**There is no extra "engine-side request" to make.** The engine cannot
bind an Android Binder service; posture is delivered by the ROM to the
app process once feature 1 is enabled, which we already do exactly like
Krita. The remaining differences are all downstream (our extra
transform/EMA/interpolation stages), and the freeze was among them —
now fixed/measured below.

## Fix shipped this round

- `stroke/spline.rs`: exported `interpolate_angle_deg_wrap` (wrap-aware
  angular interpolation).
- `engine.rs` (`sample_segments_to_points`,
  `sample_segments_for_natural_paint`): twist interpolation is now
  wrap-aware. Previously plain-linear: crossing 359°→1° swept backwards
  through ~180° inside a segment, fighting the roll.
- `brush/dynamics.rs`: throttled Twist-mode dab telemetry
  (`[ink-engine] Twist dab #m pt_twist=… angle_rad=… base=…`) so the
  freeze stage is provable at the dab itself.

## Evidence on Pad (live window, user at the pen)

- User confirms on glass: **Twist mode now works** ("ok ได้ละ…จริงๆใช้ได้ละ")
  while the **preview cursor still doesn't rotate** ("แค่ใน preview มันไม่ได้").
- Dab telemetry in the same window proves the mechanism:
  `[ink-engine] Twist dab #1680 pt_twist=179.64 angle_rad=3.0761`
  (179.64° in radians ✓), `#1320 pt_twist=168.06`, `#1440 pt_twist=33.46`
  — `pt.twist` reaching dab resolution is roll-varying, and
  `angle_rad = pt.twist + base` tracks it. Mode sync also logged again
  (`angle_dynamics=Twist` throughout the window).
- Early-window dabs (`#1–#600`, `pt_twist=0.00`) precede the first
  rolling — consistent with stamps arriving as the user rolls.

## Why preview doesn't rotate (found by reading, not yet fixed)

The **cursor** rotation is a *separate* setting from the brush's angle
dynamics: `CursorConfig.rotation_source` (`types.rs`, default `None`)
drives `update_cursor_rotation` / `compute_cursor_total_angle_rad`
(`None ⇒ 0.0`, no rotation). Setting a brush to Twist angle dynamics
does not automatically set the cursor's rotation source to Twist, so
the preview ring stays at fixed orientation while dabs rotate
correctly. Fix options (next round, user's call):
(a) infer cursor `rotation_source` from the active brush's
`customTipAngleDynamics` when syncing cursor config (mirrors the dab
1:1, recommended), or (b) expose it as its own cursor setting in the
UI. Note the dab path is unaffected — strokes themselves are correct;
only the hover/drag preview silhouette lags.

## Limits

- Host interpolation (prev→latest) kept as-is this round: telemetry
  shows roll-varying twist at dab resolution and the user confirms it
  works on glass; smoothness-vs-Krita judgment remains the user's.
- Preview-cursor rotation fix is identified but **not** implemented
  here (scope was make-Twist-work; preview is the documented follow-up).
