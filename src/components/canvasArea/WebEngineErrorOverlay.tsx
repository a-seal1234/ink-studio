/**
 * TASK-208 stylus follow-up — dev-only on-screen error overlay (web engine mode).
 *
 * Renders captured web errors (window.onerror, unhandled rejections, console.error
 * incl. wasm panics, WebGPU uncapturederror/device-lost) as a small red box in the
 * bottom-left corner, so stylus/GPU failures on a tablet can be read on-screen
 * without attaching ADB or DevTools. Renders nothing in production builds,
 * outside web engine mode, or when no errors were captured.
 */
import { useEffect, useState } from 'react';
import { isWebEngineMode } from '../../utils/engineTransport';
import { getWebErrors, subscribeWebErrors, type WebErrorEntry } from '../../utils/webErrorCapture';

function formatTime(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function WebEngineErrorOverlay() {
  const [entries, setEntries] = useState<WebErrorEntry[]>([]);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setEntries(getWebErrors());
    return subscribeWebErrors(setEntries);
  }, []);

  const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
  if (!isDev || !isWebEngineMode() || entries.length === 0) return null;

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
        <ul className="max-h-40 space-y-1 overflow-y-auto px-2 py-1">
          {recent.map((e, i) => (
            <li key={`${e.time}-${i}`} className="break-words">
              <span className="text-red-400">[{formatTime(e.time)}] {e.source}:</span> {e.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}