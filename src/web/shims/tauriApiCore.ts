/** Web-mode shim for `@tauri-apps/api/core`. */
import { noopAsync } from './noop';

export const invoke = noopAsync;

/** Minimal Channel stub (resource endpoints are native-only). */
export class Channel {
  constructor(_payload?: unknown) {}
}

export default { invoke, Channel };