/**
 * Dev-only web error capture (TASK-208 stylus follow-up).
 *
 * Collects window errors, unhandled rejections, console.error calls (the wasm
 * panic hook logs through it), and WebGPU device `uncapturederror` / `lost`
 * events into a small ring buffer. `WebEngineErrorOverlay` renders the buffer so
 * tablet testing without ADB still shows the real failure instead of a frozen
 * black canvas.
 *
 * Installed at module scope (before the wasm engine calls `requestDevice`, which
 * is what lets the device-level listeners attach in time). Gated to dev builds
 * in a real browser — production bundles and vitest install nothing.
 */

export type WebErrorEntry = { time: number; source: string; message: string; count: number };

const RING_MAX = 24;
let ring: WebErrorEntry[] = [];
let firstError: WebErrorEntry | null = null;
const subscribers = new Set<(entries: WebErrorEntry[]) => void>();

function push(source: string, message: unknown) {
  let text: string;
  try {
    text =
      message instanceof Error
        ? message.message
        : typeof message === 'string'
          ? message
          : String(message);
  } catch {
    text = '(unreadable error)';
  }
  const entry: WebErrorEntry = { time: Date.now(), source, message: text.slice(0, 400), count: 1 };
  // Pin the very first error forever: post-trap spam (wasm32 panics do not
  // unwind, so every later re-entrant call repeats the same message) must not
  // push the root cause out of view.
  if (!firstError) firstError = { ...entry };
  const last = ring[ring.length - 1];
  if (last && last.source === source && last.message === entry.message) {
    // Collapse consecutive identical errors into a ×N counter instead of a
    // new row — keeps the list readable on a small tablet screen.
    const updated: WebErrorEntry = { ...last, count: last.count + 1, time: entry.time };
    ring = [...ring.slice(0, -1), updated];
  } else {
    ring = [...ring, entry].slice(-RING_MAX);
  }
  for (const cb of subscribers) {
    try {
      cb(ring);
    } catch {
      /* a broken subscriber must not break error reporting */
    }
  }
}

export function getWebErrors(): WebErrorEntry[] {
  return ring;
}

export function getFirstError(): WebErrorEntry | null {
  return firstError;
}

export function subscribeWebErrors(cb: (entries: WebErrorEntry[]) => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

let installed = false;

export function installWebErrorCapture(): void {
  if (installed || typeof window === 'undefined' || typeof navigator === 'undefined') return;
  installed = true;

  window.addEventListener('error', (e) => {
    push('window.onerror', e.message || e.error);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = (e as PromiseRejectionEvent).reason;
    push('unhandledrejection', reason?.message ?? reason);
  });

  const origError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      push(
        'console.error',
        args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : safeString(a))).join(' '),
      );
    } catch {
      /* reporting must never throw */
    }
    origError(...args);
  };

  // WebGPU device-level errors: wgpu creates the device inside wasm, so intercept
  // the factory before the engine boots and attach uncapturederror/lost listeners.
  try {
    const gpu = (navigator as unknown as { gpu?: Record<string, unknown> }).gpu;
    const origRequestDevice = gpu?.requestDevice;
    if (typeof origRequestDevice === 'function') {
      const wrapped = function (this: unknown, ...args: unknown[]) {
        const result = (origRequestDevice as (...a: unknown[]) => Promise<unknown>).apply(this, args);
        return Promise.resolve(result).then((device) => {
          try {
            const d = device as {
              addEventListener?: (t: string, cb: (e: unknown) => void) => void;
              lost?: Promise<{ message?: string }>;
            };
            d.addEventListener?.('uncapturederror', (e) => {
              const err = (e as { error?: { message?: string } })?.error;
              push('gpu.uncapturederror', err?.message ?? e);
            });
            d.lost?.then((info) => push('gpu.device-lost', info?.message ?? info));
          } catch {
            /* device may lack these hooks in exotic embedders */
          }
          return device;
        });
      };
      (gpu as Record<string, unknown>).requestDevice = wrapped;
    }
  } catch {
    /* no WebGPU — nothing to wrap */
  }
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'object' && value !== null ? JSON.stringify(value).slice(0, 200) : String(value);
  } catch {
    return '(unstringifiable)';
  }
}

// Auto-install in dev browser contexts only (vite dev server; never vitest/SSR).
const g = globalThis as { process?: { env?: { VITEST?: string } } };
const isVitest = g.process?.env?.VITEST === 'true';
if (
  typeof window !== 'undefined' &&
  !isVitest &&
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true
) {
  installWebErrorCapture();
}