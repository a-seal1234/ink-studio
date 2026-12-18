import { describe, expect, it } from 'vitest';
import { buildWebCommandArgs, isWasmRoutedCommand } from '../engineTransport';

describe('web collab routing (NET-1)', () => {
  it('routes native_engine_* and native_collab_* into wasm, stubs the rest', () => {
    expect(isWasmRoutedCommand('native_engine_push_pen_samples')).toBe(true);
    expect(isWasmRoutedCommand('native_collab_remote_stroke_chunk')).toBe(true);
    expect(isWasmRoutedCommand('native_collab_apply_tile_deltas')).toBe(true);
    expect(isWasmRoutedCommand('plugin:window|is_maximized')).toBe(false);
    expect(isWasmRoutedCommand('native_docs_save')).toBe(false);
  });

  it('keeps JSON args as-is for regular commands', () => {
    expect(buildWebCommandArgs({ peerId: 'p1', strokeId: 's1' })).toEqual({
      peerId: 'p1',
      strokeId: 's1',
    });
    expect(buildWebCommandArgs()).toEqual({});
  });

  it('wraps a binary raw body + headers into the wasm JSON envelope', () => {
    const body = new Uint8Array([1, 2, 250]);
    const args = buildWebCommandArgs(body, {
      'x-layer-id': 'layer-a',
      'x-bump-epoch': '1',
    });
    expect(args).toEqual({
      __rawBody: [1, 2, 250],
      __headers: { 'x-layer-id': 'layer-a', 'x-bump-epoch': '1' },
    });
  });

  it('accepts an ArrayBuffer body too', () => {
    const body = new Uint8Array([9, 8, 7]).buffer;
    expect(buildWebCommandArgs(body)).toEqual({ __rawBody: [9, 8, 7] });
  });
});
