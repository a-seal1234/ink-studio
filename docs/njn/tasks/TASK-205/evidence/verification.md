# TASK-205 verification — roll→dab (Twist mode) + hover preview

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Focus Pen Pro physical pen,
Wi-Fi ADB. Build: debug APK from `inkstudio-spike` (upstream `fb04150` +
TASK-194..205 diffs, uncommitted on `main`). Reference (read-only): Krita
fork pen bridge (same posture decode; Krita reads latest rotation at
dab time, no WebView/arbitration layers). `krita/` untouched; upstream
repo untouched.

## User report being addressed

Post-TASK-204, on glass: the visible rotation follows the stroke
**path/direction**, not barrel roll; hover preview still doesn't show.
TASK-204 proved delivery logs only — this task targeted the two
visible behaviors.

## Root causes found (code read, this session)

1. **Dab angle is mode-gated (by design, engine):**
   `resolve_dab_angle_rad_independent` — Twist ⇒ `pt.twist`,
   Direction ⇒ stroke angle, None ⇒ base only. Roll can therefore
   never show unless the active brush's `customTipAngleDynamics`
   syncs into the engine as `twist`. Chain: React BrushSettings →
   `buildNativeBrushConfigPayload` (`customTipAngleDynamics:
   safeBs.customTipAngleDynamics ?? 'none'`) → Tauri
   `native_engine_set_full_brush` → `NativeBrushConfig`
   (`custom_tip_angle_dynamics`, kebab-case serde) → engine
   `SetFullBrushConfig` → `full_brush`.
2. **Hover coords mismatch:** the Android engine viewport is
   **surface-local @0,0** (TASK-199: `effective_engine_viewport`
   returns origin 0,0 with surface size), and JNI samples subtract the
   cutout origin. The TASK-204 WebView bridge pushed React's
   **window/client physical px** (`clientX * dpr`) unconverted, so
   bridge samples fell outside `viewport.contains_phys` → engine
   clears `cursor_local_phys` → no preview, even though bridge
   arrivals logged. Occluder rects from React are likewise
   window-space (`computePhysicalPixelRect`), while hit-test points
   are surface-local — same mismatch on the occlusion side.
3. **Hover gates that can still hide the ring:** engine
   `cursor_suppressed = cursor_over_occluded || is_navigating ||
   policy.modal_open`; nav-Hover handling skips backend 2 (ours);
   React hover scheduling is suppressed during the HW-probe backoff
   window after a rejected batch; BT-Mouse-identity pen hover arrives
   as `pointerType==='mouse'` and never enters the pen path.

## Fix shipped this round

- `android_host/mod.rs`: new `pub fn cutout_origin_phys()` (the origin
  JNI samples already subtract); JNI `pointer()` now uses it.
- `tablet_input.rs` (Android bridge): bridge samples now subtract the
  cutout origin before pushing (surface-local, matching JNI + engine
  viewport).
- `android_host::set_occluded_rects`: occluder rects converted
  window→surface-local by the same origin.
- `native_engine.rs`: re-export `cutout_origin_phys`.
- `crates/ink-engine/src/engine.rs`: `SetFullBrushConfig` now logs the
  synced mode (`[ink-engine] SetFullBrushConfig
  angle_dynamics=… custom_tip_angle=…`) so mode-sync breaks are
  observable instead of silent.

## Evidence on Pad (120 s live logcat window, physical pen)

- **Mode sync proven end-to-end:** engine log shows the full cycle as
  the user toggled Brush Studio settings —
  `angle_dynamics=Direction` (21:17:54) → `Twist` (21:19:25) →
  `Direction` (21:19:43) → `Tilt` (21:19:49) → `Twist` (21:19:59) →
  `Direction`/`None` (21:20:02–04). The React→bridge→serde→engine
  chain works; there is no silent sync break.
- **Roll delivery:** `Android pen rotation IN #6240` by window end
  (≥6,240 posture events reached Rust); twist stamps on contact
  samples up to `#8160 twist=77.00 phase=2` (21:18:27).
- **Hover bridge:** 16 throttled batches, **all `first_phase=0`**,
  counter to `#1920` — phase-0 hover samples flow through the
  (now origin-converted) bridge into the ring.
- Launch/workspace normal (`02-workspace.png`); Brush Studio open at
  window end with Angle Dynamics back on **Stroke** (`03-after-test.png`)
  — i.e. during the two short Twist windows (21:19:25–43 and
  21:19:59–21:20:02) there were **zero** twist-stamped contact samples
  and zero bridge batches (pen was in Brush Studio UI, modal open,
  not drawing), so a Twist-mode drag was never actually exercised in
  this capture.

## Limits / owed (explicit — do not overclaim)

- **Visible roll→dab still needs its glass pass:** the mode-sync and
  delivery legs are now log-proven, but no Twist-mode stroke was drawn
  inside a Twist window during the capture. Re-run: set a flat/chisel
  brush to Angle Dynamics = **Twist**, close Brush Studio, draw a
  straight line while rolling — dab must rotate independent of path;
  confirm `sample twist stamp` lines inside the Twist window.
- **Hover visible-pass still owed:** bridge phase-0 arrivals are
  proven and the coords fix is in, but Brush Studio (modal) was open
  for much of the window, which legitimately suppresses the cursor
  (`modal_open`/occluded). Re-run on the plain canvas: pen floating
  over canvas must show/move the ring; off-canvas must hide it. If it
  still doesn't show, next suspects in order: occluded-rects staleness
  (React scan throttled during drawing), `modal_open` policy flag
  stuck true on Android, HW-probe backoff suppressing React hover
  scheduling, BT-Mouse identity (mouse pointerType) never reaching
  the pen hover path.
- Direction/Tilt/None brushes are unchanged by design — rotation
  following the path in those modes is correct engine behavior, not
  the bug.
