/** Web-mode shim for `@tauri-apps/api/window`. */
import { makeNoopProxy } from './noop';

export const getCurrentWindow = (): unknown => makeNoopProxy();

export const currentWindow = makeNoopProxy();

export class WebviewWindow {
  constructor(..._args: unknown[]) {}
}

export default { getCurrentWindow, WebviewWindow };