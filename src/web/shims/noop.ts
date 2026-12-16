/**
 * TASK-208 — shared no-op helpers for the Web-mode `@tauri-apps/*` shim modules.
 *
 * In Web builds (`INK_WEB_TARGET=1`) Vite aliases every `@tauri-apps/*` import to a
 * shim here so dynamic `import('@tauri-apps/...')` calls in UI code resolve to safe
 * no-ops instead of exploding on the missing `window.__TAURI_INTERNALS__` (white
 * screen at boot). The Tauri build never loads these (aliases only apply in Web mode).
 */

/** A function that resolves to `undefined` and swallows arguments. */
export const noopAsync = (): Promise<void> => Promise.resolve();

/** A function that resolves to `null`. */
export const nullAsync = (): Promise<null> => Promise.resolve(null);

/** unsubscribe function returned by stubbed listeners. */
export const noopUnlisten = (): void => {};

/**
 * Proxy-based no-op object: every property access yields a function resolving to
 * `undefined`. Covers arbitrary Tauri API surfaces (window/webview method chains)
 * without enumerating each method. Property reads that expect primitives get a
 * function — callers in this app use these APIs for method calls only.
 */
export function makeNoopProxy(): unknown {
  const cache = new Map<string, unknown>();
  return new Proxy(
    {},
    {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'then') return undefined; // not a thenable
        let fn = cache.get(prop);
        if (!fn) {
          fn = noopAsync;
          cache.set(prop, fn);
        }
        return fn;
      },
    },
  );
}