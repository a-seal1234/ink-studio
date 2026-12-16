/** Web-mode shim for `@tauri-apps/plugin-updater`. */
import { nullAsync } from './noop';

export const check = (): Promise<null> => nullAsync();

export default { check };