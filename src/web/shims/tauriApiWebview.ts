/** Web-mode shim for `@tauri-apps/api/webview`. */
import { makeNoopProxy, noopAsync } from './noop';

export const getCurrentWebview = (): unknown => makeNoopProxy();

export const getCurrentWebviewWindow = (): unknown => makeNoopProxy();

export class WebviewWindow {
  constructor(..._args: unknown[]) {}
}

export const webviewLastEvent = noopAsync;

export default { getCurrentWebview, WebviewWindow };