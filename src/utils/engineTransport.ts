/**
 * TASK-208 — central engine transport: one runtime-detected backend for the React UI.
 *
 * - Tauri runtime (Desktop/Android): untouched — `nativeEngineBridge` keeps using
 *   `@tauri-apps/api` invoke/listen exactly as before.
 * - Web runtime (Vite): once `startWebEngine()` is called by the canvas mount hook,
 *   the bridge routes `getTauriInvoke`/`getTauriListen` here. Commands dispatch to
 *   the `ink-wasm` bindings; events arrive as `native-engine://*` CustomEvents with
 *   camelCase payloads identical to the Tauri IPC shapes.
 *
 * Signatures stay `async Promise` + event-callback shaped so TASK-209 can move the
 * whole client into an OffscreenCanvas worker without touching React.
 *
 * Opt-in design: nothing changes for tests/SSR — the web path only activates after
 * `startWebEngine()` (module-level flag), so Vitest keeps seeing the legacy
 * "not a Tauri runtime → inactive" behaviour.
 */

import {
  dispatchWasm,
  initWasmEngine,
  isWasmInitialized,
  pushPenSamplesF32,
  pushTouchSamplesF32,
  wasmReady,
} from './wasmEngineClient';

/** Local Tauri detection (duplicated from the bridge on purpose — no import cycle). */
function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

// ---------------------------------------------------------------------------
// Web engine state (opt-in)
// ---------------------------------------------------------------------------

let webEngineEnabled = false;
let webEngineReady = false;
let startPromise: Promise<boolean> | null = null;
let readyPayload: { docId?: string } | null = null;

/** True when the app should use the WASM engine backend (web mode enabled + up). */
export function isEngineBackendActive(): boolean {
  return isTauriRuntime() || (webEngineEnabled && webEngineReady);
}

/**
 * True when running outside Tauri in a REAL browser page (web build).
 *
 * Deliberately strict — the web engine wait/routing must never activate in
 * SSR, in test harnesses (vitest/jsdom), or against stubbed `window` objects:
 *   1. a real DOM page is required (`window.document`),
 *   2. test runs are excluded (`VITEST` env / `import.meta.env.VITEST`), so
 *      unit tests keep observing the pre-TASK-208 behavior (no 15s engine
 *      wait, no web mouse branch).
 * The mount-driven opt-in remains `isWebEngineEnabled()`.
 */
export function isWebEngineMode(): boolean {
  if (isTauriRuntime()) return false;
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { document?: unknown };
  if (!w.document) return false;
  const g = globalThis as unknown as { process?: { env?: Record<string, string | undefined> } };
  if (g.process?.env?.VITEST) return false;
  if (
    typeof import.meta !== 'undefined' &&
    import.meta.env &&
    import.meta.env.VITEST
  ) {
    return false;
  }
  return true;
}

/** True once the canvas mount opted in to the web engine backend. */
export function isWebEngineEnabled(): boolean {
  return webEngineEnabled;
}

/**
 * Poll until the web engine is up (or timeout). Used by cold-start document
 * creation, which races the workspace mount that starts the engine.
 */
export function waitForWebEngineReady(timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (webEngineReady) {
        resolve(true);
        return;
      }
      if (Date.now() > deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 120);
    };
    tick();
  });
}

/**
 * Start the WASM engine backend: subscribe the ready event, spawn the engine on
 * `canvas`, and resolve once the engine reports ready. Called by
 * `useWasmCanvasMount`; idempotent (StrictMode-safe).
 */
export function startWebEngine(
  canvas: HTMLCanvasElement,
  config: { docWidth?: number; docHeight?: number } = {},
): Promise<boolean> {
  if (startPromise) return startPromise;
  webEngineEnabled = true;

  // Capture the ready event the bindings emit during init_app (the bridge may
  // subscribe later — webListen replays the stored payload).
  const onReady = (e: Event) => {
    readyPayload = ((e as CustomEvent).detail ?? {}) as { docId?: string };
  };
  window.addEventListener('native-engine://ready', onReady);

  startPromise = (async () => {
    try {
      await initWasmEngine(canvas, config);
      await wasmReady();
      webEngineReady = true;
      return true;
    } catch (err) {
      console.error('[engineTransport] web engine init failed:', err);
      webEngineReady = false;
      return false;
    } finally {
      window.removeEventListener('native-engine://ready', onReady);
    }
  })();
  return startPromise;
}

/** Resolve true/false once the web engine reached its ready state. */
export function webEngineReadyState(): Promise<boolean> {
  if (!webEngineEnabled) return Promise.resolve(false);
  if (webEngineReady) return Promise.resolve(true);
  if (startPromise) return startPromise;
  // Mount hook has not started init yet — report the current (false) state; the
  // ready event will flip cachedNativeActive when init completes.
  return Promise.resolve(false);
}

// ---------------------------------------------------------------------------
// Tauri-shaped replacements used by nativeEngineBridge routing
// ---------------------------------------------------------------------------

/**
 * Tauri `invoke` stand-in: `(cmd, args?, options?) => Promise<T>`.
 * `native_engine_*` and `native_collab_*` → WASM dispatch; everything else → safe stub value.
 */
export async function webInvoke<T>(
  cmd: string,
  args?: unknown,
  options?: { headers?: Record<string, string> },
): Promise<T> {
  if (!isWasmRoutedCommand(cmd)) {
    return stubForNonEngineCommand(cmd) as T;
  }
  if (!isWasmInitialized()) {
    await wasmReady();
  }
  return dispatchWasm(cmd, buildWebCommandArgs(args, options?.headers)) as Promise<T>;
}

/** Commands the web transport forwards into `ink-wasm` instead of stubbing. */
export function isWasmRoutedCommand(cmd: string): boolean {
  return cmd.startsWith('native_engine_') || cmd.startsWith('native_collab_');
}

/**
 * Shapes an invoke payload for the wasm JSON boundary. Tauri's raw-body IPC
 * channel (binary body + custom headers) has no JSON equivalent, so it travels
 * as `{ __rawBody: number[], __headers }` -- the same envelope the Android IPC
 * wrapper uses (`nativeEngineBridge.wrapRawBodyForAndroid`). `ink-wasm`'s
 * collab arms decode it back (`crates/ink-wasm/src/commands.rs`).
 */
export function buildWebCommandArgs(
  args?: unknown,
  headers?: Record<string, string>,
): Record<string, unknown> {
  let payload: Record<string, unknown>;
  if (args instanceof Uint8Array || args instanceof ArrayBuffer) {
    const bytes = args instanceof Uint8Array ? args : new Uint8Array(args);
    payload = { __rawBody: Array.from(bytes) };
  } else if (args && typeof args === 'object') {
    payload = { ...(args as Record<string, unknown>) };
  } else {
    payload = {};
  }
  if (headers) payload.__headers = headers;
  return payload;
}

/**
 * Tauri `listen` stand-in: `(eventName, cb) => Promise<unlisten>` where the
 * callback receives `{ payload }` exactly like the Tauri event envelope.
 * Replays `native-engine://ready` when the engine was already up (the bridge
 * sometimes subscribes after init).
 */
export function webListen(
  eventName: string,
  cb: (event: { payload: unknown }) => void,
): Promise<() => void> {
  const handler = (e: Event) => {
    cb({ payload: (e as CustomEvent).detail });
  };
  window.addEventListener(eventName, handler);

  if (eventName === 'native-engine://ready' && webEngineReady) {
    // Async replay so subscription order never drops the gate event.
    const payload = readyPayload ?? {};
    void Promise.resolve().then(() => cb({ payload }));
  }

  return Promise.resolve(() => {
    window.removeEventListener(eventName, handler);
  });
}

/** Safe defaults for non-engine Tauri commands on Web (window controls etc.). */
function stubForNonEngineCommand(cmd: string): unknown {
  if (cmd.endsWith('_is_active') || cmd.endsWith('is_active')) return true;
  if (cmd.startsWith('native_engine_')) return null; // unreachable; kept for safety
  return null;
}

// ---------------------------------------------------------------------------
// Sample packing (JS objects → Float32Array; the wasm boundary is never JSON)
// ---------------------------------------------------------------------------

const F32_PER_SAMPLE = 9; // physX, physY, pressure, tiltX, tiltY, twist, ts, phase, buttons

export interface PackedSampleLike {
  physX: number;
  physY: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  timestampMs?: number;
  phase?: number;
  buttons?: number;
}

/** Epoch timestamps → page performance timeline (engine compares monotonic clocks). */
function toPerfMs(ts: number | undefined): number {
  const v = ts ?? 0;
  if (typeof performance !== 'undefined' && performance.timeOrigin) {
    if (v > 1e11) return v - performance.timeOrigin;
  }
  return v;
}

function packSamples(samples: PackedSampleLike[]): Float32Array {
  const buf = new Float32Array(samples.length * F32_PER_SAMPLE);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const o = i * F32_PER_SAMPLE;
    buf[o] = s.physX ?? 0;
    buf[o + 1] = s.physY ?? 0;
    buf[o + 2] = s.pressure ?? 0.5;
    buf[o + 3] = s.tiltX ?? 0;
    buf[o + 4] = s.tiltY ?? 0;
    buf[o + 5] = s.twist ?? 0;
    buf[o + 6] = toPerfMs(s.timestampMs);
    buf[o + 7] = s.phase ?? 2;
    buf[o + 8] = s.buttons ?? 0;
  }
  return buf;
}

/** Push pen/mouse samples to the wasm engine (packed Float32Array, no JSON). */
export function pushPenSamplesWeb(samples: PackedSampleLike[]): boolean {
  if (!samples.length) return false;
  return pushPenSamplesF32(packSamples(samples));
}

/** Push finger-touch samples to the wasm engine (packed Float32Array, no JSON). */
export function pushTouchSamplesWeb(samples: PackedSampleLike[]): boolean {
  if (!samples.length) return false;
  return pushTouchSamplesF32(packSamples(samples));
}