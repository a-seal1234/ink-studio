/**
 * TASK-208 — Web-only WASM canvas mount for the Ink Studio viewport.
 *
 * Creates the display `<canvas>` inside the viewport container (below all UI
 * overlays), keeps it sized to the container via ResizeObserver + devicePixelRatio,
 * and starts the `ink-wasm` engine. The existing transparent interaction surface +
 * pointer pipeline keep handling all input — the engine viewport is set to the
 * canvas's window rect so `clientX * dpr` sample coordinates map correctly.
 *
 * StrictMode-safe: the canvas + engine are app-lifetime singletons (created once,
 * never torn down on effect cleanup — React 18 double-invoke reuses them).
 * Tauri runtimes (Desktop/Android) never mount anything here.
 */

import { useEffect } from 'react';
import {
  isWebEngineMode,
  startWebEngine,
  webInvoke,
} from '../../utils/engineTransport';

// App-lifetime singletons (StrictMode double-mount reuses them).
let mountedCanvas: HTMLCanvasElement | null = null;
let resizeObserver: ResizeObserver | null = null;
let engineStarted = false;

export function useWasmCanvasMount(
  containerRef: React.RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    // Tauri (Desktop/Android) + Vitest: the native surface owns rendering.
    if (!isWebEngineMode()) return;
    const container = containerRef.current;
    if (!container) return;

    // --- create (once) the display canvas below all overlays ---
    if (!mountedCanvas) {
      const canvas = document.createElement('canvas');
      canvas.setAttribute('data-ink-wasm-canvas', '1');
      canvas.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;touch-action:none;display:block;';
      mountedCanvas = canvas;
    }
    const canvas = mountedCanvas;
    // StrictMode re-run: make sure the canvas sits in THIS container, at the bottom.
    if (canvas.parentElement !== container || canvas !== container.firstChild) {
      container.insertBefore(canvas, container.firstChild);
    }

    // --- size before engine spawn (the renderer reads canvas dims at spawn) ---
    const sizeCanvas = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      return { dpr, rect };
    };

    // --- engine viewport = canvas window rect (physical px) ---
    // The pointer pipeline sends clientX*dpr (window physical coords); the engine
    // subtracts the viewport origin, so strokes land canvas-relative.
    const applyViewport = () => {
      const { dpr, rect } = sizeCanvas();
      void webInvoke('native_engine_set_viewport', {
        xPx: Math.round(rect.left * dpr),
        yPx: Math.round(rect.top * dpr),
        widthPx: canvas.width,
        heightPx: canvas.height,
        dpr,
      });
    };

    if (!engineStarted) {
      engineStarted = true;
      sizeCanvas();
      void startWebEngine(canvas, {
        docWidth: canvas.width || 800,
        docHeight: canvas.height || 600,
      }).then((ready) => {
        if (!ready) return;
        // TASK-207 lesson: the present shader maps doc center → pan; without this
        // the document renders into the top-left quadrant only.
        // Nested `camera` shape — matches the Tauri command + bridge convention
        // (commands.rs `native_engine_set_camera` reads the nested CameraState).
        void webInvoke('native_engine_set_camera', {
          camera: {
            panX: canvas.width / 2,
            panY: canvas.height / 2,
            zoom: 1,
            rotation: 0,
            flipX: false,
            flipY: false,
          },
        });
        applyViewport();
        void webInvoke('native_engine_set_visible', { visible: true });
      });
    }

    // --- keep canvas + viewport in sync with container resizes ---
    if (!resizeObserver) {
      resizeObserver = new ResizeObserver(() => {
        if (!mountedCanvas) return;
        applyViewport();
        // Best-effort swapchain resize notification (compositor re-checks dims).
        void webInvoke('native_engine_notify_surface_invalidated', {});
      });
      resizeObserver.observe(container);
    }
    // No teardown: engine + canvas are app-lifetime (StrictMode + HMR safe).
  }, [containerRef]);
}