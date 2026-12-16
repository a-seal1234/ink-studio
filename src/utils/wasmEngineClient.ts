/**
 * TASK-208 — WASM engine client: owns the `ink-wasm` pkg lifecycle (load, init,
 * tick loop, command dispatch, packed sample pushes).
 *
 * The pkg is copied to `src/wasm-pkg/` by the `build:wasm:web` script and imported
 * as a real Vite module (the documented wasm-bindgen `--target web` + Vite pattern:
 * the glue's `import.meta.url` resolves the `.wasm` sibling asset in dev and build).
 * StrictMode-safe: `initWasmEngine` is idempotent and single-flight.
 */

/** wasm-bindgen module surface used by the client (phase-A + phase-B bindings). */
export interface InkWasmModule {
  /** wasm-bindgen `--target web` default init (instantiates the wasm module). */
  default?: (input?: unknown) => Promise<void>;
  init_app(canvas: HTMLCanvasElement, config: unknown): Promise<unknown>;
  tick(): boolean;
  dispatch_command(cmd: string, args: unknown): unknown;
  push_pen_samples_f32(buf: Float32Array): boolean;
  push_touch_samples_f32(buf: Float32Array): boolean;
}

let mod: InkWasmModule | null = null;
let initialized = false;
let initInFlight: Promise<void> | null = null;
let initError: string | null = null;
let ticking = false;

/** Load + instantiate the wasm pkg (idempotent). */
export async function loadInkWasm(): Promise<InkWasmModule> {
  if (mod) return mod;
  // @ts-ignore — generated wasm-bindgen glue (copied to src/wasm-pkg by build:wasm:web).
  const m = (await import('../wasm-pkg/ink_wasm.js')) as InkWasmModule;
  mod = m;
  if (typeof m.default === 'function') {
    await m.default();
  }
  return m;
}

/**
 * Spawn the engine on `canvas` and start the rAF tick loop. Idempotent: repeated
 * calls (React StrictMode double-mount) reuse the single flight.
 */
export async function initWasmEngine(
  canvas: HTMLCanvasElement,
  config: { docWidth?: number; docHeight?: number } = {},
): Promise<void> {
  if (initialized) return;
  if (initInFlight) return initInFlight;
  initInFlight = (async () => {
    const m = await loadInkWasm();
    try {
      await m.init_app(canvas, config);
    } catch (err) {
      initError = String(err);
      initInFlight = null;
      throw err;
    }
    initialized = true;
    startTickLoop(m);
  })();
  await initInFlight;
}

export function isWasmInitialized(): boolean {
  return initialized;
}

export function wasmInitError(): string | null {
  return initError;
}

/** Resolve once the engine is up (or reject with the init error). */
export function wasmReady(): Promise<void> {
  if (initialized) return Promise.resolve();
  if (initInFlight) return initInFlight;
  return Promise.reject(new Error(initError ?? 'wasm engine init not started'));
}

function startTickLoop(m: InkWasmModule): void {
  if (ticking) return;
  ticking = true;
  const loop = () => {
    try {
      m.tick();
    } catch (err) {
      // A trapping frame must not kill the loop silently — surface once, keep ticking.
      console.error('[ink-wasm] tick failed:', err);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/**
 * Dispatch one `native_engine_*` command. Returns the JSON result; rejects when
 * the bindings report an error (the transport maps most UI-facing commands to
 * safe stubs before they ever get here).
 */
export async function dispatchWasm(cmd: string, args: unknown): Promise<unknown> {
  if (!mod || !initialized) {
    throw new Error(`ink-wasm engine not initialized (command ${cmd})`);
  }
  return mod.dispatch_command(cmd, args);
}

/** Packed pen/mouse samples (9 floats each — see commands.rs F32_SAMPLE_FLOATS). */
export function pushPenSamplesF32(buf: Float32Array): boolean {
  if (!mod || !initialized) return false;
  return mod.push_pen_samples_f32(buf);
}

/** Packed finger-touch samples (same layout, backend 4). */
export function pushTouchSamplesF32(buf: Float32Array): boolean {
  if (!mod || !initialized) return false;
  return mod.push_touch_samples_f32(buf);
}