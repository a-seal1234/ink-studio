# InkStudio WASM/WebGPU Migration — Read-Only Deep Dive & Behavior Parity Spec

> **Scope:** `inkstudio-spike/` (branch `wasm-spike`, upstream `fb04150` + uncommitted TASK-194..206 diffs)
> **Read-only:** no code changed, `krita/` untouched.
> **Date:** 2026-12-15

---

## 1. Threading & Command Loop (`engine.rs`)

### Threads found (5 total)

| # | Thread name | File:Line | Role | Channels | Blocking? |
|---|---|---|---|---|---|
| 1 | `inkstudio-gpu-engine` | engine.rs:246 | Main render thread (8 MB stack, elevated priority) | `cmd_rx` (unbounded `EngineCommand`), `event_tx` (unbounded `EngineEvent`) | `run_loop` → `drain_commands` uses `try_recv` (non-blocking per frame); `catch_unwind` wraps each iteration |
| 2 | `inkstudio-thumbnail-worker` | engine.rs:912 | Coalesce + encode PNG thumbnails off render thread | `rx` (unbounded `ThumbnailJob`) | **Yes** — `rx.recv()` blocks; coalesces via `try_recv()` drain |
| 3 | `inkstudio-memory-pager` | engine.rs:1049 | Idle LZ4 compression + L3 scratch disk paging | `rx` (bounded(1) `()`) | **Yes** — `rx.recv_timeout(1500ms)` idle loop; skips when `stroke_active` |
| 4 | `ink-dx12-init` | gpu.rs:1672 | Build startup subsystems (pipelines, bind groups) | none (owned clones) | **Yes** — `.join()` immediately (blocking at init only) |
| 5 | `ink-engine-prewarm` | gpu.rs:1799 | Background shader prewarm (BELOW_NORMAL priority) | none (shared atomics) | No — sleeps in short slices, checks `should_continue()` |

### Synchronous blocking sites in `engine.rs`

| Line | Call | Timeout | Purpose |
|---|---|---|---|
| 401 | `init_rx.recv_timeout` | 120 s | Wait for GPU init result at spawn |
| 491 | `rx.recv_timeout` | 5 s | Shutdown ack |
| 543–615 | `rx.recv_timeout` | 10–20 s | API reply channels (flatten, export, etc.) |
| 720 | `rx.recv_timeout` | 30 s | Long op (e.g. full-document export) |
| 734, 762 | `rx.recv_timeout` | 10 s | Secondary replies |
| 915 | `rx.recv()` | ∞ | Thumbnail worker main loop |
| 1092 | `rx.recv_timeout` | 1500 ms | Memory pager idle tick |
| 4158 | `cmd_rx.try_recv()` | — | **Non-blocking** command drain (per frame) |

### Proposed WASM mapping

| Native thread | WASM equivalent | Timing | Parity risk |
|---|---|---|---|
| `inkstudio-gpu-engine` | `EngineCore::step()` called from `requestAnimationFrame` | Per-frame | **Low** — loop is already `try_recv`-driven; just remove the thread wrapper |
| `inkstudio-thumbnail-worker` | `setTimeout`/`queueMicrotask` coalescing + offscreen encode | Debounced after pen-up | **Medium** — must preserve coalescing semantics (latest-job-wins per doc/layer) |
| `inkstudio-memory-pager` | `setInterval(1500ms)` idle tick | Time-sliced | **Low** — already skips during strokes |
| `ink-dx12-init` | Inline in `async init()` | One-shot at startup | **Low** — was already blocking at init |
| `ink-engine-prewarm` | `requestIdleCallback` or drop entirely | After first frame | **Low** — optimization only, not correctness |

**Ordering guarantee:** Native uses unbounded `cmd_tx` → `cmd_rx.try_recv()` FIFO. WASM single-thread preserves the same FIFO as long as commands are queued in a `VecDeque` and drained in order per frame. **No reordering risk** if the drain loop is kept identical.

**Blocking `recv_timeout` sites (engine.rs:491, 543–615, 720–762) — WASM strategy:**

These are request-reply API calls (`flatten_document`, `export_*`, shutdown ack, etc.) that send a command and wait for a result channel. On single-threaded WASM, `recv_timeout` will **deadlock or panic** (no second thread to send the reply).

**Fix:** Under `cfg(target_arch = "wasm32")`, the public API methods (`EngineHandle::flatten_document()`, `export_*()`, etc.) bypass the channel entirely and call the corresponding `EngineCore` method **inline** (synchronously), returning the result directly. The `EngineCommand` variants and reply channels are kept for API parity but are never sent on WASM. Concretely:

```rust
// engine.rs — EngineHandle public API
pub fn flatten_document(&self, ...) -> Result<Vec<u8>, String> {
    #[cfg(target_arch = "wasm32")]
    { self.core.flatten_document_inline(...) }  // direct call, no channel
    #[cfg(not(target_arch = "wasm32"))]
    { /* existing: send cmd, recv_timeout reply */ }
}
```

The same pattern applies to all 8 `recv_timeout` sites (lines 491, 543, 553, 560, 585, 595, 608, 615, 720, 734, 762). The thumbnail worker (`rx.recv()` at line 915) and memory pager (`rx.recv_timeout` at 1092) are replaced by the `setInterval`/`setTimeout` mapping above — they never block the main thread.

**Key code change:** Replace `std::thread::Builder::new().spawn(...)` with a `EngineCore` struct whose `step()` method contains the current `run_loop_iteration()` body. The `wake` signal becomes a simple `needs_frame: bool` flag.

---

## 2. GPU Bootstrap, Surface & Present (`gpu.rs`, `types.rs`, `cpu/present.rs`)

### Init sequence: Native vs WASM

| Step | Native (`pollster::block_on`) | WASM (`wasm_bindgen_futures`) | Parity gap |
|---|---|---|---|
| Create `wgpu::Instance` | `Instance::new(desc)` — sync | Same — sync | None |
| Enumerate adapters | `pollster::block_on(instance.enumerate_adapters(...))` at gpu.rs:1006/1051 | `instance.enumerate_adapters(...)` — **sync in wgpu 30 webgpu** | None |
| Request adapter | `pollster::block_on(instance.request_adapter(...))` at gpu.rs:937/1061 | `instance.request_adapter(...).await` — **async** | **State gap:** Native has device ready after `Engine::start()` returns; WASM must await before first frame |
| Request device | `pollster::block_on(adapter.request_device(...))` at gpu.rs:1308 | `adapter.request_device(...).await` — **async** | Same gap as above |
| Create surface | Platform-specific (DX12 composition / Wayland / Android NDK) | `instance.create_surface(canvas)` — sync | None |
| Configure surface | `surface.configure(...)` — sync | Same — sync | None |

**"Ready immediately" expectation:** Native `EngineHandle::spawn()` blocks up to 120 s on `init_rx` (engine.rs:401) until GPU is ready. WASM `init(canvas)` must return a Promise; the React UI already gates on `native-engine://ready` event — **same contract, just async**.

### Surface lifecycle & present

| Aspect | Native | WASM `SurfaceTarget::Canvas` | Parity gap |
|---|---|---|---|
| Resize | Host calls `SetViewport` → engine resizes swapchain | Canvas `width`/`height` attributes → `surface.configure()` again | **Low** — same `configure` path; must clamp to `canvas.clientWidth * devicePixelRatio` |
| DPR scaling | Engine receives `dpr` in `ViewportRect`, scales uniforms | Same — `devicePixelRatio` from JS | None |
| Present | `surface.get_current_texture()` → render → `texture.present()` | Same API; **must be inside a frame callback** | **Medium** — WebGPU forbids presenting outside rAF in some browsers |
| Frame latency | DX12: 1, Linux Vulkan: 2 | Browser manages; no `SetMaximumFrameLatency` | **Low** — cosmetic |
| Surface loss | `DetachSurface`/`AttachSurface` (TASK-195) | Canvas can be detached from DOM; `surface.configure()` may fail | **Medium** — need `on_lost` handler + reconfigure on reconnect |

### `cpu/present.rs` on WASM

| Component | Impact if stubbed |
|---|---|
| `CpuPresenter::new(target)` | Only called when `SurfaceTarget::Headless` or GPU init fails |
| `DcompPresenter` (Windows) | Dead code on WASM (`cfg(target_os = "windows")`) |
| `WaylandShmPresenter` (Linux) | Dead code on WASM (`cfg(target_os = "linux")`) |
| `ExternalCallbackPresenter` | Used by headless export — **still needed** for WASM export |
| CPU fallback on GPU init failure | **Risk:** if WebGPU adapter is null, engine currently falls back to CPU mode; on WASM this means a software rasterizer — very slow. Better to show an error message. |

**Recommendation:** Keep `cpu/present.rs` compiling on WASM with only `ExternalCallbackPresenter` + `Headless` variants active. The `DcompPresenter`/`WaylandShmPresenter` are already `cfg`-gated out.

---

## 3. GPU Limits & Shader Parity

### Shader inventory

| Property | Value | Source |
|---|---|---|
| Compute shaders (`@compute`) | **16** | `grep -c '@compute' src/` |
| Storage textures (`texture_storage_2d`) | `rgba16float, write` × 4 sites | brush/shaders.rs:666, 971, 1108, 1237 |
| Storage buffers (`var<storage>`) | `array<GpuBrushDab>` (read), `array<u32>` (read_write) | brush/shaders.rs:660, 1457 |
| Stroke pool pages | `STROKE_POOL_PAGES = 15` | brush/stroke_pages.rs:14 |
| Min sampled textures per stage | `2 × 15 + 2 = **32**` | brush/stroke_pages.rs:19 |
| Tile format | `Rgba16Float` (256×256, 8 bytes/px) | brush/shaders.rs:5 |
| Layer LOD atlas | `Rgba8Unorm` | brush/shaders.rs:1456 |

### WebGPU compatibility risks

| Risk | Native (Vulkan/DX12) | WebGPU | Severity | Mitigation |
|---|---|---|---|---|
| `max_sampled_textures_per_shader_stage` | ≥ 128 on D3D12; Vulkan varies | **Spec minimum = 16**; Chrome typically 32, Safari 16 | **HIGH** — engine hard-fails at gpu.rs:1276 if < 32 | Reduce `STROKE_POOL_PAGES` from 15 → 7 on WASM (`MIN = 16`), or use a single large array texture |
| `texture_storage_2d<rgba16float, write>` | Core in Vulkan/DX12 | **WebGPU 1.0 Core** — spec-compliant | **VERIFY FIRST** | ⚠️ **Do NOT rewrite shaders to `array<u32>` yet.** The "non-host-shareable" error seen in the spike is likely a Chromium Vulkan-on-Linux backend quirk or a usage-flag issue, NOT a spec limitation. Engine textures are created with correct flags (`STORAGE_BINDING \| COPY_SRC` or `STORAGE_BINDING \| TEXTURE_BINDING` — see sparse_stroke.rs:2928,2954). **Action:** before any shader change, reproduce the error on Chrome Android (Pad 8) and on a spec-compliant adapter; capture the exact `GPUValidationError` message and the texture descriptor used. Only fall back to storage buffer if confirmed broken on real WebGPU implementations. |
| `Rgba16Float` storage | Core | Core in WebGPU; filterable | Low | None |
| `Rgba8Unorm` readback | Core | Core | None | None |
| `texture_2d_array` sampled | Core | Core (WebGPU 1.0) | None | None |
| Push constants | Vulkan-only | **Do not exist in WebGPU** | Check if used | Grep shows no `push_constant` in shaders — safe |
| Binding arrays | Vulkan/DX12 tier 2 | Not in WebGPU | Check | Shaders use fixed bindings (≤ 8 per group) — safe |

### Stroke pool reduction impact

| `STROKE_POOL_PAGES` | Min sampled textures | Max slots | Visual impact |
|---|---|---|---|
| 15 (current) | 32 | 3,296 | Full wet-edge / projection filtering across tiles |
| 7 | 16 | 1,248 | Cross-tile neighbor reads still work for most strokes; very long continuous strokes on many layers may clip at slot exhaustion |
| 1 | 4 | 256 | Only single-tile strokes; wet-edge filtering broken across tile boundaries |

### WGSL binding verification (point 4)

**Finding:** `@binding` indices for stroke pool pages are **NOT hardcoded** in the WGSL source. `paged_pool_wgsl()` (stroke_pages.rs) **generates** the bindings at runtime by iterating `for p in 0..STROKE_POOL_PAGES` and emitting `@binding({page_binding(binding0, extra_base, p)})`. `with_extra_page_layouts()` and `with_extra_page_views()` also iterate the same const. **Changing `STROKE_POOL_PAGES` from 15 → 7 automatically regenerates both the WGSL and the bind group layouts — no manual shader templating needed.**

**However:** `STROKE_POOL_PAGES` is a Rust `const` used in array types (`[&wgpu::TextureView; STROKE_POOL_PAGES]`) — these are const generics, so the change is **compile-time**, not runtime.

**Plan:** Make the const platform-dependent:
```rust
// stroke_pages.rs
#[cfg(not(target_arch = "wasm32"))]
pub const STROKE_POOL_PAGES: usize = 15;
#[cfg(target_arch = "wasm32")]
pub const STROKE_POOL_PAGES: usize = 7;
```
`STROKE_POOL_MIN_SAMPLED_TEXTURES` (derived: `2 * PAGES + 2`) follows automatically → 16 on WASM. The adapter-limit gate at gpu.rs:1276 then passes on any spec-compliant WebGPU adapter (min 16). No runtime detection needed for the common case; if an adapter gives < 16, the existing hard-fail + CPU fallback path still applies.

**Recommendation:** On WASM, detect `adapter.limits().max_sampled_textures_per_shader_stage`. If < 32, fall back to `STROKE_POOL_PAGES = 7` (still 16 textures). If < 16, use a **single-page pool** with degraded cross-tile filtering. This is a **quality-only** difference — strokes still render, just with slightly harder tile seams on very long strokes.

---

## 4. Time, Memory Pressure & Paging

### Clock parity

| Function | Native | WASM (`web-time`) | Parity |
|---|---|---|---|
| `clock::now_ms()` | Windows: QPC; Linux: `Instant::elapsed()` | `web_time::Instant::elapsed()` from lazy epoch | **Equivalent** — monotonic, ms precision, same relative ordering |
| `history::unix_now_ms()` | `SystemTime::now().duration_since(UNIX_EPOCH)` | `web_time::SystemTime::now()...` | **Equivalent** — wall-clock ms, same semantics |

**Risk:** `web-time` on Safari may have lower resolution (1 ms vs 100 µs). The engine uses `now_ms()` for input-to-present telemetry and stabilizer EMA timestamps — 1 ms granularity is sufficient. **No parity break.**

### Memory pressure (`sysmem.rs`)

| Platform | Native behavior | WASM behavior | Parity gap |
|---|---|---|---|
| Windows | `GlobalMemoryStatusEx` → real RAM available | **No API** → currently returns `true` (fail-open) | **Medium** — engine may over-allocate tile pools |
| Linux | `/proc/meminfo` `MemAvailable` | **No API** → returns `true` | Same |
| WASM (proposed) | — | Fixed budget: `MemoryBudgetConfig { vram_budget_bytes: 256 MB, scratch_budget_bytes: 512 MB }` OR `performance.memory.usedJSHeapSize` heuristic | **Recommendation:** use a **fixed conservative budget** (256 MB GPU pool cap) since browser tab memory is unpredictable; Safari Jetsam kills tabs at ~1.5 GB |

**4 GB limit:** WASM32 linear memory caps at 4 GB. The engine's `TieredMemoryManager` already pages tiles to scratch (L3 disk arena). On WASM, scratch backend should be **OPFS** (Origin Private File System) — persistent, async, no 4 GB wall for document data. GPU tile pool stays in linear memory (256 MB cap is safe).

---

## 5. Storage & Serialization (`io/ink_format.rs`)

### `std::fs` usage sites

| Line | Call | Purpose | WASM replacement |
|---|---|---|---|
| 848 | `std::fs::rename(tmp_path, target_path)` | Atomic save (write to temp, then rename) | OPFS: write to temp handle, then `move()` — **no true atomic rename** |
| 865 | `std::process::id()` | Unique temp file name | `crypto.randomUUID()` or counter |
| 867 | `std::fs::rename(target_path, &backup_path)` | Backup before overwrite | OPFS: copy old handle to backup |
| 904 | `std::fs::create_dir_all(parent)` | Ensure directory exists | OPFS: `getDirectory()` auto-creates |
| 920 | `std::process::id()` | Temp file naming | Same as 865 |
| 924 | `File::create(&tmp_path)` | Write temp file | OPFS: `createSync()` / `getFileHandle()` |

**Already gated:** `#[cfg(not(target_arch = "wasm32"))]` on `use std::fs::File` (line 28–29) and `STREAM_SAVE_SEQ` (line 44–45). The serializer/parser logic itself is **pure in-memory** (`Vec<u8>` ZIP) — only the disk I/O wrapper is platform-specific.

### Crash-safety parity

| Aspect | Native (atomic file) | Web (OPFS) | Parity gap |
|---|---|---|---|
| Atomic write | `rename()` is atomic on POSIX/NTFS | OPFS has **no atomic rename**; a crash mid-write leaves a partial file | **Medium** — mitigate by writing to a `.tmp` handle, then `move()` (best-effort); or write a checksum in the manifest and validate on load |
| Backup on overwrite | Rename old → `.bak`, write new → target, restore `.bak` on failure | Copy old handle → backup, write new, delete backup on success | **Low** — same logical flow, just different API |
| Autosave interval | Native: periodic `save()` to disk | Same — but each save is an async OPFS write | **Low** — may feel slightly slower on first save (OPFS warm-up) |
| Rayon parallel DEFLATE | Multi-core | **Sequential** on WASM (rayon runs single-threaded) | **Low** — correctness identical, ~3–5× slower compression; acceptable for typical document sizes |

### OPFS Main Thread vs Worker constraint (Phase 1 plan)

| Constraint | Detail |
|---|---|
| `createSyncAccessHandle()` | **Web Worker only** — cannot be called from the main thread. Blocks the worker thread during sync I/O. |
| Phase 1 (main thread, `rAF` loop) | Use **async OPFS** (`navigator.storage.getDirectory()` → `getFileHandle()` → `createWritable()` / `createSync()` async). All `.ink` save/load is `async fn` from JS; the Rust side calls a `#[wasm_bindgen]` JS helper that returns a Promise. |
| L3 scratch disk paging | **Disabled on WASM Phase 1.** The `TieredMemoryManager` L3 arena (disk-backed) is replaced by a pure in-memory L2 cap via `MemoryBudgetConfig`. No sync file I/O during rendering. Re-enable when the engine moves to an `OffscreenCanvas` Worker (Phase 2), where `createSyncAccessHandle()` is legal. |
| Phase 2 (OffscreenCanvas Worker) | Migrate to `createSyncAccessHandle()` for scratch paging + synchronous autosave; offload DEFLATE compression to the worker thread (rayon becomes multi-core again inside the worker). |

---

## 6. React UI ↔ Engine Bridge

### Command inventory (37 `native_engine_*` + 13 misc)

| Group | Commands | WASM treatment |
|---|---|---|
| **Core Drawing (must be 100% identical)** | `native_engine_set_viewport`, `set_camera`, `set_cursor`, `set_cursor_shape`, `set_brush`, `set_full_brush`, `set_active_layer`, `set_pressure_curve`, `set_rulers`, `set_stylus_only`, `set_policy`, `set_mask_mode`, `set_appearance`, `set_display_config`, `clear_canvas`, `clean_dirty_brush`, `upload_brush_texture`, `flush_gpu_pool`, `invalidate_compositor_cache`, `request_thumbnails`, `set_collab_points_enabled`, `set_cursor_pro_options`, `set_stabilizer_mode`, `set_symmetry_ruler`, `set_occluded_rects`, `push_pen_samples`, `push_touch_samples`, `set_document`, `retry_gpu`, `clear_tool_preview`, `liquify_cancel`, `retouch_cancel`, `transform_cancel` | Direct wasm-bindgen calls — **same payload, same ordering** |
| **Storage/IO (change destination, same UX)** | `recovery_init_session`, `recovery_append_wal_entry`, `recovery_close_session`, `delete_file_from_disk`, `splash_app_ready`, `splash_report_progress` | Redirect to OPFS/IndexedDB; UI feedback identical |
| **Native-only (stub or hide)** | `os_hotkeys_sync`, `os_hotkeys_stop`, `stop_collab_server`, `native_collab_apply_mask`, `native_collab_apply_tile_delta`, collab remote draft/stroke commands | Stub with no-op + console warn; hide collab UI on WASM until a WebSocket bridge is built |

### Binary / event-stream boundaries

| Mechanism | Native | WASM concern | Mitigation |
|---|---|---|---|
| `native_engine_flatten_document` → `ArrayBuffer` | Tauri IPC serializes bytes | **Zero-copy possible** — wasm-bindgen can return `Uint8Array` directly | Use `#[wasm_bindgen]` return type `js_sys::Uint8Array` |
| `native-engine://*` events (camera, history, diagnostics, collab strokes) | Tauri `listen()` | Replace with a typed event emitter (e.g. `EventTarget` or callback registry) | **Medium** — 15+ event types; must preserve ordering and payload shape |
| Collab live stroke chunks (`collab-live-stroke-start/chunk/cancel`) | Binary over Tauri IPC | WASM needs a WebSocket/WebRTC transport for real collab | **Out of scope for first WASM port** — stub events |
| Pen/touch sample push (`push_pen_samples`) | JSON array over IPC | **High-frequency** — IPC round-trip per stroke segment | Batch into a single `step()` call per frame; avoid per-sample await |

### Overhead warning

The heaviest boundary is **pen sample streaming**: Native pushes samples via IPC per pointer event (up to 240 Hz). On WASM, if each sample is a separate `invoke` call, the JS↔WASM boundary cost (~1–5 µs per call) could add 0.5–1 ms per stroke — **acceptable but not zero**. **Recommendation:** buffer samples in JS and flush once per `requestAnimationFrame`, matching the engine's existing per-frame drain.

---

## Summary: Top 5 Parity Risks (ranked)

| # | Risk | Category | Severity | Effort |
|---|---|---|---|---|
| 1 | `texture_storage_2d<rgba16float, write>` — spike "non-host-shareable" error | §3 | **VERIFY FIRST** (likely Chromium Vulkan quirk, not spec) | Low (reproduce on Pad 8 Chrome Android before any shader change) |
| 2 | `max_sampled_textures` < 32 on Safari/some adapters | §3 | **HIGH** | Low (cfg-const `STROKE_POOL_PAGES` 15→7 on wasm32; WGSL auto-regenerates) |
| 3 | Blocking `recv_timeout` deadlocks on single-thread WASM | §1 | **HIGH** | Medium (inline `EngineCore` calls under `cfg(wasm32)`) |
| 4 | No atomic file rename on OPFS + main-thread sync I/O ban | §5 | **Medium** | Low (async `createWritable` Phase 1; disable L3 scratch paging) |
| 5 | Async GPU init changes "ready immediately" contract | §2 | **Medium** | Low (React already gates on ready event) |
