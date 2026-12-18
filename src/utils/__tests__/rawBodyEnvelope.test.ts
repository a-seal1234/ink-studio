import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  isAndroidTauriRuntime,
  wrapRawBodyForAndroid,
} from '../nativeEngineBridge';

const ORIGINAL_UA = navigator.userAgent;

function setUA(value: string): void {
  Object.defineProperty(navigator, 'userAgent', { value, configurable: true });
}

afterEach(() => {
  setUA(ORIGINAL_UA);
});

describe('wrapRawBodyForAndroid', () => {
  it('passes binary payloads through untouched on desktop', async () => {
    setUA('Mozilla/5.0 (X11; Linux x86_64) Tauri');
    const raw = vi.fn(async () => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const bytes = new Uint8Array([1, 2, 3]);
    const headers = { 'x-doc-id': 'doc%2F1' };
    await wrapped('cmd', bytes, { headers });
    expect(raw).toHaveBeenCalledWith('cmd', bytes, { headers });
  });

  it('converts binary payloads to a base64 envelope on Android', async () => {
    setUA('Mozilla/5.0 (Linux; Android 16; 25097RP43G) AppleWebKit/537.36');
    const raw = vi.fn(async (_cmd: string, _args?: unknown, _opts?: unknown) => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const bytes = new Uint8Array([0, 127, 255, 42]);
    const headers = { 'x-doc-id': 'doc%2F1', 'x-layer-id': 'layer%2F2' };
    await wrapped('native_engine_ingest_dirty_rect', bytes, { headers });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0]).toHaveLength(2);
    const [cmd, envelope] = raw.mock.calls[0] as unknown as [
      string,
      { __rawBodyB64: string; __headers: Record<string, string> }
    ];
    expect(cmd).toBe('native_engine_ingest_dirty_rect');
    expect(envelope.__headers).toEqual(headers);
    const decoded = atob(envelope.__rawBodyB64);
    expect([...decoded].map((c) => c.charCodeAt(0))).toEqual([0, 127, 255, 42]);
  });

  it('leaves JSON payloads alone on Android', async () => {
    setUA('Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36');
    const raw = vi.fn(async () => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const args = { docId: 'd' };
    await wrapped('native_engine_undo', args);
    expect(raw.mock.calls[0]).toHaveLength(2);
    expect(raw).toHaveBeenCalledWith('native_engine_undo', args);
  });
});

describe('bytesToBase64', () => {
  it('round-trips through atob across chunk boundaries', () => {
    const bytes = new Uint8Array(70000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    expect([...atob(bytesToBase64(bytes))].map((c) => c.charCodeAt(0))).toEqual([...bytes]);
  });
});

describe('isAndroidTauriRuntime', () => {
  it('detects Android user agents', () => {
    setUA('Mozilla/5.0 (Linux; Android 16; Pad) AppleWebKit/537.36 Chrome WebView');
    expect(isAndroidTauriRuntime()).toBe(true);
    setUA('Mozilla/5.0 (X11; Linux x86_64)');
    expect(isAndroidTauriRuntime()).toBe(false);
  });
});