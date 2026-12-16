/**
 * TASK-208 follow-up — web-only engine status banner.
 *
 * When the WASM engine cannot start (non-secure context, missing WebGPU,
 * adapter request failure, or init error) the canvas would otherwise stay
 * silently black. This banner surfaces the exact reason on top of the viewport
 * so the failure is actionable without DevTools. Renders nothing when the
 * engine is healthy (or outside web engine mode — Tauri paths untouched).
 */
import { useEffect, useState } from 'react';
import { isWebEngineMode } from '../../utils/engineTransport';
import { isWasmInitialized, wasmInitError } from '../../utils/wasmEngineClient';

type BannerStatus =
  | { state: 'checking' }
  | { state: 'ok' }
  | { state: 'failed'; reason: string };

export function WebEngineStatusBanner() {
  const [status, setStatus] = useState<BannerStatus>({ state: 'checking' });

  useEffect(() => {
    if (!isWebEngineMode()) return;
    let cancelled = false;

    const fail = (reason: string) => {
      if (!cancelled) setStatus({ state: 'failed', reason });
    };

    (async () => {
      // 1. Secure context: WebGPU is gated on HTTPS (or localhost).
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        fail(
          'WebGPU requires a secure context — open the app via HTTPS (or http://localhost).',
        );
        return;
      }
      // 2. WebGPU API presence.
      const nav = navigator as unknown as {
        gpu?: { requestAdapter(): Promise<unknown> };
      };
      if (!nav.gpu) {
        fail(
          'This browser has no WebGPU (navigator.gpu is undefined) — use Chrome/Edge 113+ or enable the WebGPU flag.',
        );
        return;
      }
      // 3. Adapter probe (bounded — a dead GPU should not hang the banner).
      try {
        const adapter = await Promise.race([
          nav.gpu.requestAdapter(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
        ]);
        if (!adapter) {
          fail(
            'No WebGPU adapter — the browser/GPU blocked WebGPU (check GPU blocklist, flags, or drivers).',
          );
          return;
        }
      } catch (err) {
        fail(`WebGPU adapter request failed: ${String(err)}`);
        return;
      }
      // 4. Engine init: poll for the wasm init error or readiness.
      for (let i = 0; i < 60; i += 1) {
        if (cancelled) return;
        const initErr = wasmInitError();
        if (initErr) {
          fail(`Engine init failed: ${initErr}`);
          return;
        }
        if (isWasmInitialized()) {
          if (!cancelled) setStatus({ state: 'ok' });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      fail('Engine did not become ready within 30s — check the console for wasm errors.');
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (status.state !== 'failed') return null;

  return (
    <div
      role="alert"
      className="absolute left-1/2 top-3 z-50 flex max-w-[92%] -translate-x-1/2 items-center gap-2 rounded-ui-md border border-red-500/60 bg-[#2b0d0d]/95 px-3 py-2 text-[11px] leading-snug text-red-100 shadow-lg"
    >
      <span>
        <span className="font-semibold">Web engine not running: </span>
        {status.reason}
      </span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="shrink-0 rounded border border-red-400/50 px-2 py-0.5 text-[10px] font-medium hover:bg-red-500/20"
      >
        Retry
      </button>
    </div>
  );
}