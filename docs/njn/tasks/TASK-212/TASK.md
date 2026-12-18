# TASK-212 — WASM Performance & Mobile/iOS Latency Audit + Safe Quick Wins

**Status:** Done 2026-12-18 — Part 1: audit complete, simd128 quick win applied + verified. Part 2 (§8): Step 1 (JS churn) + Step 3 (dab-pool pre-allocation) done + verified; Step 2 (full WebGPU IPC consolidation) + census deferred with rationale.
**Owner:** Command Code (overnight autonomous run + Part 2 follow-up) · **Harness:** local Linux shell + HeadlessChrome runtime check
**Branches:** fork `inkstudio-spike/` `overnight/stage1-polish` (Part 1) + `stage1/webgpu-ipc` (Part 2, off `054141e`); outer `perfectnote` `main` (this record)
**Predecessor:** Stage 1 Foundation Polish — see [ROADMAP](../../ROADMAP.md).

## 1. Build-flag audit

| Flag | Where | Before | Action |
|---|---|---|---|
| `opt-level` | `Cargo.toml:31-34` `[profile.release]` | `3` | ✅ already optimal |
| `lto` | `Cargo.toml:33` | `true` | ✅ already on |
| `codegen-units` | `Cargo.toml:32` | `1` | ✅ already optimal |
| `panic` | `Cargo.toml:37` | `"unwind"` | ⚠️ left as-is — the app installs panic hooks / relies on unwind; `abort` would shrink but risks the recovery paths |
| `simd128` | `.cargo/config.toml` `[target.wasm32-unknown-unknown]` | **absent** | ✅ **ENABLED** (quick win) — added `-C target-feature=+simd128` |
| `wasm-opt` | `crates/ink-wasm/Cargo.toml:10-11` `[package.metadata.wasm-pack.profile.release]` | `false` | ⏸️ left disabled — see follow-up |
| stack size | `.cargo/config.toml` | `-zstack-size=8388608` (8 MB, TASK-207) | unchanged |

**simd128 rationale:** vectorizes the CPU-side brush/tile/color hot loops on mobile CPUs. Browser support is universal for current targets (Chrome 91+, Firefox 89+, Safari/iOS 16.4+; Pad 8 = Android Chrome). Requires a wasm32 rebuild (rustflags changed → full recompile, ~1m45s).

**simd128 verification (codegen actually happened):**
- The build's `rustc` invocation confirmed `-C target-feature=+simd128` on the command line.
- Binary scan of the rebuilt `ink_wasm_bg.wasm`: **23,963 `0xFD` (SIMD opcode-prefix) bytes ≈ 5.77/KB** — far above scalar-only wasm (where 0xFD appears only incidentally in LEB128 immediates/data). Strong evidence LLVM emitted real SIMD instructions. (Definitive instruction-level disassembly unavailable — no wabt/wasm-tools installed — so this is a heuristic, but a strong one.)
- Note: the build warned the `target_features` custom section is missing due to `strip = true`, so wasm-bindgen can't auto-detect features. This is metadata-only; SIMD code + browser instantiation are unaffected (verified at runtime below).

**wasm-opt (left disabled):** `wasm-opt = false` was set without a comment/history note. Re-enabling runs wasm-pack's post-build optimizer (potential further size/speed win, especially on top of simd128), but it was previously turned off — presumably a validation failure. Re-enabling blind risks a broken build, so it is documented as a bounded follow-up rather than forced overnight.

### .wasm size (`src/wasm-pkg/ink_wasm_bg.wasm`)

| | raw | gzip-9 | brotli-11 |
|---|---|---|---|
| **Before** (no simd128) | 4,284,807 B (4.09 MiB) | 1,397,790 B (1.33 MiB) | 984,643 B (0.94 MiB) |
| **After** (simd128) | 4,252,996 B (4.06 MiB) | 1,393,735 B (1.33 MiB) | 986,407 B (0.94 MiB) |
| **Δ** | **−31,811 B (−0.74%)** | −4,055 B | +1,764 B |

Raw/gzip shrank slightly (SIMD codegen compacted some loops); brotli nudged up marginally. Net: size-neutral-to-slightly-smaller with SIMD vectorization enabled — a safe trade.

## 2. Web stroke hot path (`pointermove` → JS/WASM → ink-engine → WebGPU)

**Verdict: the stroke path is already well-optimized — no invasive rework warranted.**

- **Batching (not per-event):** pointer samples are pushed in batches via `dispatchPenBridgeBatch` / `dispatchTouchBridgeBatch` (`useCanvasPointerHandlers.ts:677-680`, `381-385`); coalesced events are extracted with `extractCoalescedEvents` (`:581`, `:855`). Not one WASM call per DOM event.
- **Zero-copy typed-array boundary (not serde/JSON):** the web stroke path uses a "packed Float32Array wasm boundary — never JSON" (`nativeEngineBridge.ts:1242`, `:1267`) → `pushPenSamplesWeb`/`pushTouchSamplesWeb` → Rust `parse_f32_samples(buf: &[f32], backend: u8)` (`crates/ink-wasm/src/commands.rs:128`). `serde_wasm_bindgen` appears only on non-hot-path commands (8 sites), never per-frame stroke data.
- **No mid-stroke React re-renders:** `setIsDrawing` fires on pointer **down/up only** (`useCanvasPointerHandlers.ts:467, 495, 789, 984, 1117, 1796, 1840`); the per-move path pushes samples to WASM without `setState`. Other setters (`setQuickPalettePos`, `setNativePolicy`, `setIsResizingBrush`) are UI-chrome state, not per-frame stroke state.
- **Predicted + coalesced events:** `getCoalescedEvents()` (`canvasArea/types.ts:367-373`) and `getPredictedEvents()` (`:439-441`) are both used — good for stylus latency/smoothness.
- **Per-frame WebGPU call counts** (`writeTexture`/`writeBuffer`/`createBuffer`/`createBindGroup`/`submit`): **not traced** — this needs a deep `ink-engine` (Rust/wgpu) render-loop trace, out of scope for a safe overnight pass. Documented as a follow-up (heavy lift).

## 3. Throttled profiling — skipped (environment unsuitable), with plan

The brief allows skipping the live 4×–6× profile if headless profiling doesn't work cleanly. It does **not** work cleanly here, for environment reasons (not CDP flakiness alone):

- **basalt holds ~15.4/16.3 GB NVIDIA VRAM** → the bot-screen WebGPU device falls back to **SwiftShader/CPU rendering**.
- SwiftShader renders **on the CPU**, so it *conflates* "GPU wall time" with CPU work — a 4×–6× `setCPUThrottlingRate` would throttle JS/WASM **and** the SwiftShader "GPU" together, making the requested separation (JS/React/WASM CPU vs GPU wall time) impossible to read.
- Synthetic DOM pointer events are untrusted and produced no reliable stroke workload under SwiftShader in earlier passes.
- A full JS/React/WASM CPU split + per-frame WebGPU call counts need instrumentation (Chrome tracing / engine counters) beyond a read-only pass.

**Decision:** rely on the thorough static analysis above (which already shows the hot path is optimized) + record the measurement plan for a representative environment:

**Plan (Pad 8 real Adreno / stable-GPU desktop + Chrome tracing):**
1. Serve the web build; open a document; attach Chrome DevTools Protocol.
2. `Emulation.setCPUThrottlingRate` 4× and 6×.
3. Drive a sustained synthetic stroke workload (or real stylus strokes on the Pad 8).
4. Capture: engine diagnostics (`fps`, `frameTimeMs`, `inputToPresentMs`, `droppedEvents`, `activeStrokeDabs` — `nativeDiagnosticsStore` / `EngineDiagnostics`), `performance.memory` growth, and per-frame WebGPU call counts (wgpu info / engine counters).
5. Compare throttled vs unthrottled to isolate CPU-bound stroke processing from GPU submit cost.

*(A best-effort bot-screen run is possible but would only yield SwiftShader-conflated numbers; not representative of mobile/iOS.)*

## 4. Quick wins applied

- ✅ **simd128 enabled** (`.cargo/config.toml`) — the one safe, high-ROI, non-invasive build-flag win available overnight. Verified: rustc flag applied, SIMD codegen present (0xFD density), size neutral-to-smaller, all gates green, runtime clean (§5).

## 5. Runtime verification (HeadlessChrome, simd128 build)

Loaded the dev-served simd128 build and drove the real UI flow with an error-capture hook installed before navigation:

- WelcomeScreen rendered; **New Canvas → Create Canvas** created a document.
- Editor initialized: **56 canvases** (the engine-init signal from the TASK-210 smoke pass), tool UI present, `navigator.gpu` available.
- **`errors: []` at every stage** (load, dialog, document creation, editor init) — no wasm instantiation error, no unhandled rejection.
- The `.wasm` did not appear in main-thread resource timing, but that is a **buffer artifact** (`performance` resource buffer saturated at 250 entries) and/or worker-context loading — not evidence of absence; the clean engine init (56 canvases, zero errors) confirms the simd128 .wasm instantiated.

**Conclusion:** the simd128 build loads and initializes the engine without errors. Full stroke-rendering + latency verification on a real GPU (Pad 8) remains the recommended follow-up (§3 plan).

## 6. Follow-ups (documented, NOT done overnight — invasive per the brief)

- **wasm-opt:** investigate why it was disabled; if the validation failure is resolved, re-enable for additional size/speed (compounds with simd128).
- **Per-frame WebGPU call-count reduction:** deep `ink-engine` render-loop trace; batch/reduce `writeTexture`/`writeBuffer`/`createBuffer`/`createBindGroup`/`submit` per frame. Heavy lift.
- **OffscreenCanvas / Worker migration** of the render loop: explicitly out of scope overnight.
- **Real-device throttled profile + stroke-render verification** per the plan in §3 (Pad 8).

## 7. Gates (all green, 2026-12-18, simd128 build)

- `tsc --noEmit`: 0 errors
- `vitest run`: 131 files / **997** tests passed
- `cargo test -p ink-wasm`: 6/6
- `INK_WEB_TARGET=1 vite build`: green (bundled the simd128 .wasm)
- wasm rebuild: `wasm-pack build crates/ink-wasm --target web --release` — Done in 1m45s

---

# Part 2 — WebGPU IPC Reduction & Hitch Removal

**Status:** Step 1 + Step 3 done & verified; Step 2 (full IPC consolidation) diagnosed + deferred (§8.2); census deferred (§8.4).
**Branch:** fork `inkstudio-spike/` `stage1/webgpu-ipc` (off `overnight/stage1-polish` @ `054141e`). Not pushed.
**Baseline (user audit, per rendered frame while drawing):** beginRenderPass/draw/setBindGroup/setPipeline/end ~7.3 each · `queue.writeBuffer` ~6.5 · `createCommandEncoder` ~3.7 · `queue.submit` ~1.85 · 11–15 long-task spikes (167–300 ms) under 4×–6× throttle.

## 8.1 Step 1 — JS/event churn cleanup (commit `96de7fe`)

- **Fix:** the `useNativeEngineViewport.ts` pointer-stat handler called `recoveryService.notifyNativeStrokeStart()` on **every** pointer-stat tick (~30–60 Hz) while pressure was down. Moved it inside the up→down transition guard → fires once per stroke start. Safe: `notifyNativeStrokeStart` is idempotent (`recoveryService.setDrawingActive` prev-checks, `recoveryService.ts:463-468`), so behavior is equivalent minus the per-tick churn.
- **pointer-stat JSON round-trip (ink-wasm `events.rs:80-81`):** investigated, **not changed**. The engine already throttles/coalesces `PointerStat` via `send_throttled_event` (queue cap 128, `engine.rs:2038-2042`), and the `serde_json::to_string` → `JSON.parse` bridge round-trip is inherent to the event bridge; skipping it needs listener-awareness `emit()` lacks. Not safe/minimal.
- **`clipboardInvite` dead state (TASK-213 leftover):** noted, **not removed** — removal spans `useMultiplayer` + `App.tsx` + `ModalHost` (multi-file UI wiring); outside minimal churn cleanup. Follow-up.

## 8.2 Step 2 — WebGPU IPC batching (diagnosed; full consolidation DEFERRED)

**Diagnosis — why ~3.7 encoders / ~1.85 submits / ~6.5 writeBuffers per frame:**

| Source | Encoders | Submits | writeBuffers |
|---|---|---|---|
| Brush stamp (`sparse_stroke.rs:2669-2819`) | 1 | 1 | 2 (`dab_instance_buf` :2592, `dab_uniform_buf` :2663); chunks only at ≥48 render passes (`MAX_HW_RENDER_PASSES_PER_ENCODER=48`) — rare normally |
| Viewport frame (`gpu.rs:5774-5936`) | 1 | 1 | — (by design 1+1; comment :5774 "total <= 2 submits on live strokes") |
| Compositor (`renderer.rs`) | +N | +N | up to 4/flush — `flush_and_submit` (:799-811) = `upload_staging_buffers` (≤4 `write_buffer`) + `queue.submit` + **new encoder**; mid-frame at :734/:9171; `upload_staging_buffers` also :3881/:4060/:5175; `finish_and_submit` :5520/:5721 |

So submits (~1.85) are already near the ≤2 design target; the gaps are **encoders** (~3.7 vs ~2 — each compositor mid-frame flush creates a new encoder) and **writeBuffers** (~6.5 — compositor staging uploads ×N + brush's 2).

**Why full consolidation (1 encoder + 1 submit) is deferred:** a true single-encoder/single-submit frame requires merging the brush-stamp, viewport-frame, and compositor encode paths into one encoder lifecycle — removing the compositor's mid-frame `flush_and_submit` (staging-buffer timing) and the brush stamp's separate submit. That is a major restructuring across three interdependent subsystems (an 11,742-line renderer + 5,305-line brush engine). It is **not minimal**, and it **cannot be safely verified here**: visual-parity / desktop+native correctness needs a real-GPU visual check (this box's WebGPU falls back to SwiftShader under basalt VRAM contention; synthetic strokes are unreliable), which the brief explicitly requires not breaking. Per the guardrails ("minimal, deterministic, well-tested, without breaking desktop/native rendering or visual parity"), forcing this blind is irresponsible. **Deferred to a follow-up with visual-verification infrastructure + profiling.**

## 8.3 Step 3 — Dab-pool pre-allocation / hitch removal (commit `ce58938`)

- **Diagnosis:** `SparseStrokePool::new` started with **zero pages**, so the first stroke triggered `alloc_page` mid-stroke — a bulk `create_texture` + per-layer `create_view` loop (page 0 = 32 views; page 3+ = **256 views + a 128 MiB** `Rgba16Float` texture). This dab-pool allocation is behind the 167–300 ms spikes.
- **Fix:** pre-allocate **page 0** (32 slots / 16 MiB — the "small stroke" working set per the `stroke_pages.rs:29-30` design comment) at engine/document init in `SparseStrokePool::new`. Common small strokes no longer hit a mid-stroke `alloc_page`. Larger strokes still grow incrementally via `grow_if_needed` (existing slots never move; no copy/wait).
- **VRAM:** peak usage while drawing is **unchanged** (the pool grows to the same working set either way); pre-allocation only moves page 0 from first-stroke to init (16 MiB/pool held slightly earlier).
- **Runtime-verified:** wasm rebuilt (wasm32 compiles, 58 s) + HeadlessChrome check — New Canvas → Create Canvas → editor initializes with **56 canvases**, `errors: []`, `navigator.gpu` available. Init-time pre-allocation does not break engine startup.

## 8.4 WebGPU call-count census — DEFERRED (rationale)

A meaningful **before/after** per-frame census is not runnable in this environment:
1. **Step 2 is deferred**, so per-frame `createCommandEncoder`/`queue.submit`/`queue.writeBuffer` are **unchanged by design** — a census would show no IPC improvement.
2. **Step 3** affects **init/first-stroke** pool allocation (`createBuffer`/`createTexture` spikes during pool growth), not steady-state per-frame counts — a per-frame census does not capture it.
3. **Synthetic strokes are unreliable** under HeadlessChrome/SwiftShader (untrusted events; no reliable stroke workload), so a "while drawing" workload cannot be driven here.
4. A true before/after needs **two builds** (base + changes) **and real-device stylus strokes**.

**Recommendation:** run the census on the **Pad 8** (real Adreno, reliable stylus) **after Step 2 lands**, comparing base vs consolidated builds. Expected direction from the diagnosis: Step 2 → encoders ~3.7→~1–2, writeBuffer ~6.5→lower; Step 3 → first-stroke `createTexture`/`create_view` spikes → ~0 for small strokes.

## 8.5 Gates (Part 2)

- `tsc --noEmit`: 0 errors · `vitest run`: 131 files / **997** tests · `INK_WEB_TARGET=1 vite build`: green (bundles the Step 3 wasm, 4,252,095 B)
- `cargo test -p ink-wasm`: 6/6 · wasm rebuild (wasm32): Done in 58 s
- `cargo test -p ink-engine --lib`: **339 passed, 3 failed** — the 3 failures are **pre-existing/environmental, NOT regressions** (stash-verified):
  - `test_dx12_warp_software_fallback_renders_cleanly` + `test_dx12_4k_..._tight_vram_64mb_...`: need a Windows WARP/D3D12 adapter ("no compatible DX12 software (WARP) adapters found") — none on Linux.
  - `test_paged_stroke_pool_spans_pages_without_losing_tiles`: **fails at baseline too** (stash-verified) — OOMs in this VRAM-constrained test env (basalt ~15.4/16.3 GB); the test itself allocates 256 tiles (~128 MiB) + readback.

## 8.6 Part 2 follow-ups

- **Step 2 full IPC consolidation** (1 encoder + 1 submit/frame): merge brush-stamp/viewport/compositor encode paths; requires visual-verification infra (real GPU) + profiling to confirm staging-timing safety.
- **Census on Pad 8** after Step 2 (real stylus, two builds).
- **`clipboardInvite` dead-state removal** (TASK-213 leftover): multi-file UI cleanup.
- **Real-device hitch verification:** confirm the 167–300 ms spikes drop with Step 3 pre-allocation on the Pad 8.