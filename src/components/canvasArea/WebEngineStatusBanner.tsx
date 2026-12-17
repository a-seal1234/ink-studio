/**
 * TASK-208 follow-up — web-only engine status banner.
 *
 * When the WASM engine cannot start (non-secure context, missing WebGPU,
 * adapter request failure, or init error) the canvas would otherwise stay
 * silently black. This component surfaces the exact reason so the failure is
 * actionable without DevTools.
 *
 * Two presentations:
 *  - `webgpu` (navigator.gpu missing / no adapter): a prominent centered card
 *    telling the user to open the page in a WebGPU-capable browser (Chrome,
 *    Brave, Edge, or recent Safari on iPad) plus a "Copy link" button — many
 *    users land here from an in-app browser (LINE / Facebook / X) that has no
 *    WebGPU, so they need to move the URL to a real browser.
 *  - `other` (secure-context, init error, timeout): the compact top banner.
 *
 * Renders nothing when the engine is healthy (or outside web engine mode —
 * Tauri paths untouched).
 */
import { useEffect, useState } from 'react';
import { Check, Copy, MonitorX, RefreshCw } from 'lucide-react';
import { isWebEngineMode } from '../../utils/engineTransport';
import { isWasmInitialized, wasmInitError } from '../../utils/wasmEngineClient';

type FailKind = 'webgpu' | 'other';

type BannerStatus =
  | { state: 'checking' }
  | { state: 'ok' }
  | { state: 'failed'; kind: FailKind; reason: string };

export function WebEngineStatusBanner() {
  const [status, setStatus] = useState<BannerStatus>({ state: 'checking' });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!isWebEngineMode()) return;
    let cancelled = false;

    const fail = (kind: FailKind, reason: string) => {
      if (!cancelled) setStatus({ state: 'failed', kind, reason });
    };

    (async () => {
      // 1. Secure context: WebGPU is gated on HTTPS (or localhost).
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        fail(
          'other',
          'WebGPU requires a secure context — open the app via HTTPS (or http://localhost).',
        );
        return;
      }
      // 2. WebGPU API presence.
      const nav = navigator as unknown as {
        gpu?: { requestAdapter(): Promise<unknown> };
      };
      if (!nav.gpu) {
        fail('webgpu', 'This browser has no WebGPU (navigator.gpu is undefined).');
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
            'webgpu',
            'No WebGPU adapter — the browser or GPU blocked WebGPU (blocklist, flags, or drivers).',
          );
          return;
        }
      } catch (err) {
        fail('webgpu', `WebGPU adapter request failed: ${String(err)}`);
        return;
      }
      // 4. Engine init: poll for the wasm init error or readiness.
      for (let i = 0; i < 60; i += 1) {
        if (cancelled) return;
        const initErr = wasmInitError();
        if (initErr) {
          fail('other', `Engine init failed: ${initErr}`);
          return;
        }
        if (isWasmInitialized()) {
          if (!cancelled) setStatus({ state: 'ok' });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      fail(
        'other',
        'Engine did not become ready within 30s — check the console for wasm errors.',
      );
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const copyLink = async () => {
    const url = typeof window !== 'undefined' ? window.location.href : '';
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard is often blocked inside in-app browsers — fall back to a
      // prompt the user can long-press / select from.
      window.prompt(
        'Copy this link and open it in Chrome, Brave, or Edge:',
        url,
      );
    }
  };

  if (status.state !== 'failed') return null;

  // --- Prominent gate for "this browser cannot run WebGPU at all". ---------
  if (status.kind === 'webgpu') {
    return (
      <div
        className="absolute inset-0 z-50 flex overflow-y-auto bg-black/55 p-4"
        style={{ touchAction: 'pan-y' }}
      >
        <div
          role="alert"
          data-testid="webgpu-unsupported"
          className="m-auto w-full max-w-md shrink-0 rounded-2xl border border-white/10 bg-[#16181d] p-6 text-center shadow-2xl"
        >
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/15 text-amber-400">
            <MonitorX size={24} aria-hidden="true" />
          </div>
          <h2 className="mb-2 text-lg font-semibold text-white">
            This browser doesn&rsquo;t support WebGPU yet
          </h2>
          <p className="mb-4 text-sm leading-relaxed text-gray-300">
            Ink Studio&rsquo;s painting engine needs WebGPU. Please open this page
            in <strong className="text-white">Chrome</strong>,{' '}
            <strong className="text-white">Brave</strong>, or{' '}
            <strong className="text-white">Edge</strong> — or the latest{' '}
            <strong className="text-white">Safari on iPad</strong>.
          </p>
          <div className="mb-5 rounded-lg bg-white/5 p-3 text-left text-xs leading-relaxed text-gray-400">
            Opened it inside an app (LINE, Facebook, X&hellip;)? Copy the link and
            open it in a real browser to start painting.
          </div>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={copyLink}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-sm font-medium text-black transition hover:bg-amber-400"
            >
              {copied ? (
                <>
                  <Check size={15} aria-hidden="true" /> Copied!
                </>
              ) : (
                <>
                  <Copy size={15} aria-hidden="true" /> Copy link
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3.5 py-2 text-sm font-medium text-gray-200 transition hover:bg-white/10"
            >
              <RefreshCw size={15} aria-hidden="true" /> Retry
            </button>
          </div>
          <p className="mt-4 break-words text-[10px] leading-snug text-gray-500">
            {status.reason}
          </p>
        </div>
      </div>
    );
  }

  // --- Compact banner for transient / non-WebGPU failures. -----------------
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