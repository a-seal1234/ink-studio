# TASK-207: WASM Phase 1 — Real `ink-engine` on `<canvas>`

## Goal

Replace `ink-wasm-spike`'s mock renderer with the **real `ink-engine`** running on `SurfaceTarget::Canvas` via WebGPU — real brush dynamics, document model, compositor, and history.

## Constraints

1. Desktop (Windows/Linux) + Android `cargo check` and existing APK build must still pass — no regression.
2. `krita/` untouched (read-only reference).
3. No upstream repo writes.

## Spec

[parity-spec.md](parity-spec.md) — 6-category Native-vs-WASM behavior parity analysis (read-only deep dive, 2026-12-15).

## Key implementation steps (from spec)

- **§1 Threading:** Inline `EngineCore` calls under `cfg(wasm32)` — no `recv_timeout` deadlock. Main loop becomes `step()` driven by `requestAnimationFrame`.
- **§2 GPU init:** Async `request_adapter`/`request_device` via `wasm_bindgen_futures`; gate UI on `native-engine://ready` event (same contract as Native).
- **§3 Stroke pool:** `STROKE_POOL_PAGES` 15→7 on `wasm32` (cfg-const); WGSL bindings auto-regenerate via `paged_pool_wgsl()`. **Do NOT rewrite `brush/shaders.rs` storage textures to `array<u32>` until risk #1 is verified on Pad 8.**
- **§5 Storage:** Async OPFS (`createWritable`) for `.ink` save/load; L3 scratch disk paging disabled on WASM Phase 1.
- **§6 Bridge:** Direct wasm-bindgen calls replacing Tauri `invoke`; batch pen samples per frame.

## Acceptance criteria

- [ ] Real engine renders a brush stroke on `<canvas>` in Chrome (Pad 8 + desktop Chromium).
- [ ] `cargo check --target wasm32-unknown-unknown` passes.
- [ ] Desktop/Android `cargo check` unchanged.
- [ ] Existing spike HUD (adapter name, compute dabs) still reports.

## Status

**Claimed** — awaiting implementation.
