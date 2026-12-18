/**
 * Connected undo/redo routing shared by the keyboard and menu handlers.
 *
 * Why this exists: while a collab session is connected, the app used to call
 * selective undo unconditionally. On the web/wasm target the native command is
 * stubbed and resolves `null` -- but `null` is also what useDrawingHistory
 * returns when its docGen guard rejects a queued op (the document changed under
 * it). Falling back to plain undo on either `null` would double-undo on a guard
 * failure, so the fallback is decided by capability BEFORE the call:
 *   - selective unsupported (web/wasm today) -> plain undo/redo (ink-wasm implements these)
 *   - selective supported (Tauri native)     -> selective only; null means "do nothing"
 */
export interface ConnectedHistoryStepOptions<T> {
  collabConnected: boolean;
  hasPeer: boolean;
  selectiveSupported: boolean;
  selective: () => Promise<T | null>;
  plain: () => void;
}

export async function runConnectedHistoryStep<T>(
  opts: ConnectedHistoryStepOptions<T>
): Promise<T | null> {
  if (opts.collabConnected && opts.hasPeer && opts.selectiveSupported) {
    return opts.selective();
  }
  opts.plain();
  return null;
}
