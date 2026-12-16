/** Web-mode shim for `@tauri-apps/api/event`. */
import { noopAsync, noopUnlisten } from './noop';

export const listen = (_event: string, _handler: unknown): Promise<() => void> =>
  Promise.resolve(noopUnlisten);

export const once = (_event: string, _handler: unknown): Promise<() => void> =>
  Promise.resolve(noopUnlisten);

export const emit = noopAsync;

export const unlisten = noopAsync;

export default { listen, once, emit, unlisten };