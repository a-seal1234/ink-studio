/** Web-mode shim for `@tauri-apps/api/app`. */
import { noopAsync } from './noop';

export const getName = (): Promise<string> => Promise.resolve('Ink Studio');

export const getVersion = (): Promise<string> => Promise.resolve('');

export const appKey = noopAsync;

export default { getName, getVersion };