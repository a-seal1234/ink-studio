/** Web-mode shim for `@tauri-apps/plugin-opener`. */
import { noopAsync } from './noop';

export const openUrl = noopAsync;
export const openPath = noopAsync;
export const revealItemInDir = noopAsync;

export default { openUrl, openPath, revealItemInDir };