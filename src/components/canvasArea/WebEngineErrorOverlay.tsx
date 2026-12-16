/**
 * TASK-208 stylus follow-up — dev-only on-screen error overlay (web engine mode).
 *
 * Renders captured web errors (window.onerror, unhandled rejections, console.error
 * incl. wasm panics, WebGPU uncapturederror/device-lost) as a small red box in the
 * bottom-left corner, so stylus/GPU failures on a tablet can be read on-screen
 * without attaching ADB or DevTools.
 *
 * The FIRST error is pinned at the top forever and identical consecutive spam
 * collapses into a ×N counter — on the tablet a wasm trap poisoned the app slot
 * and the resulting panic flood pushed the root cause out of view, so the
 * original failure stays photographable. The list scrolls on touchscreens
 * (max 40vh, `touch-action: pan-y`). Renders nothing in production builds,
 * outside web engine mode, or when no errors were captured.
 */
import { useEffect, useState } from 'react';
import { isWebEngineMode } from '../../utils/engineTransport';
import {
  getFirstError,
  getWebErrors,
  subscribeWebErrors,
  type WebErrorEntry,
} from '../../utils/webErrorCapture';

function formatTime(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function WebEngineErrorOverlay() {
  const [entries, setEntries] = useState<WebErrorEntry[]>([]);
  const [first, setFirst] = useState<WebErrorEntry | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setEntries(getWebErrors());
    setFirst(getFirstError());
    return subscribeWebErrors((ring) => {
      setEntries([...ring]);
      setFirst(getFirstError());
    });
  }, []);

  const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
  if (!isDev || !isWebEngineMode() || (entries.length === 0 && !first)) return null;

  const recent = entries.slice(-8).reverse();

  return (
    <div
      role="alert"
      data-testid="web-error-overlay"
      className="fixed bottom-2 left-2 z-[9999] w-[min(420px,calc(100vw-16px))] overflow-hidden rounded-md border border-red-500/60 bg-[#2b0d0d]/95 font-mono text-[10px] leading-snug text-red-100 shadow-lg"
    >
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        className="flex w-full items-center justify-between gap-2 border-b border-red-500/30 px-2 py-1 text-left hover:bg-red-500/10"
      >
        <span className="font-semibold">
          ⚠ {entries.length} web error{entries.length === 1 ? '' : 's'} (dev capture)
        </span>
        <span className="text-[9px] text-red-300">{collapsed ? 'show' : 'hide'}</span>
      </button>
      {!collapsed && (
        <>
          {first && (
            <div className="border-b border-red-400/50 bg-red-900/50 px-2 py-1">
              <div className="text-[9px] font-bold tracking-wide text-red-300">
                FIRST — ROOT CAUSE (pinned)
              </div>
              <div className="break-words">
                [{formatTime(first.time)}] {first.source}: {first.message}
                {first.count > 1 ? ` ×${first.count}` : ''}
              </div>
            </div>
          )}
          <ul
            className="max-h-[40vh] space-y-1 overflow-y-auto px-2 py-1"
            style={{ touchAction: 'pan-y' }}
          >
            {recent.map((e, i) => (
              <li key={`${e.time}-${i}`} className="break-words">
                <span className="text-red-400">
                  [{formatTime(e.time)}] {e.source}:
                </span>{' '}
                {e.message}
                {e.count > 1 ? <span className="text-red-300"> ×{e.count}</span> : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}