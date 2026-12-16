/** Web-mode shim for `@tauri-apps/plugin-process`. */
import { noopAsync } from './noop';

export const relaunch = noopAsync;
export const exit = noopAsync;

export default { relaunch, exit };