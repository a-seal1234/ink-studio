/**
 * TASK-209 — walFormat tests: the INKW framing module is the single source of
 * truth shared by recoveryService (native) and the web OPFS stack. These
 * mirror the invariants recovery.test.ts checks through the re-export, proving
 * the moved module itself (format unchanged).
 */

import { describe, expect, it } from 'vitest';
import {
  WAL_ENTRY_LAYER_MUTATION,
  WAL_ENTRY_STROKE_TILE_DELTA,
  WAL_ENTRY_VECTOR_STROKE,
  computeCrc32,
  formatWalFrame,
  parseWalFrames,
} from '../walFormat';

describe('INKW WAL framing (moved module)', () => {
  it('keeps the documented frame layout', () => {
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const frame = formatWalFrame(WAL_ENTRY_VECTOR_STROKE, payload);
    const view = new DataView(frame.buffer);
    expect(frame[0]).toBe(0x49); // I
    expect(frame[1]).toBe(0x4e); // N
    expect(frame[2]).toBe(0x4b); // K
    expect(frame[3]).toBe(0x57); // W
    expect(frame[4]).toBe(WAL_ENTRY_VECTOR_STROKE);
    expect(view.getUint32(5, true)).toBe(4);
    expect(view.getUint32(9, true)).toBe(computeCrc32(payload));
    expect(Array.from(frame.subarray(13))).toEqual(Array.from(payload));
  });

  it('round-trips multiple entry types', () => {
    const p1 = new Uint8Array([10, 20, 30]);
    const p2 = new Uint8Array([40, 50, 60, 70, 80]);
    const p3 = new Uint8Array([90]);
    const combined = new Uint8Array([
      ...formatWalFrame(WAL_ENTRY_STROKE_TILE_DELTA, p1),
      ...formatWalFrame(WAL_ENTRY_VECTOR_STROKE, p2),
      ...formatWalFrame(WAL_ENTRY_LAYER_MUTATION, p3),
    ]);
    const { validFrames, corruptedTail } = parseWalFrames(combined);
    expect(corruptedTail).toBe(false);
    expect(validFrames).toHaveLength(3);
    expect(validFrames[0].entryType).toBe(WAL_ENTRY_STROKE_TILE_DELTA);
    expect(validFrames[1].payload).toEqual(p2);
    expect(validFrames[2].entryType).toBe(WAL_ENTRY_LAYER_MUTATION);
  });

  it('discards a CRC-corrupted tail but keeps earlier frames', () => {
    const good = formatWalFrame(WAL_ENTRY_VECTOR_STROKE, new Uint8Array([1, 2, 3]));
    const bad = formatWalFrame(WAL_ENTRY_LAYER_MUTATION, new Uint8Array([4, 5, 6]));
    bad[bad.length - 1] ^= 0xff; // corrupt payload → CRC mismatch
    const { validFrames, corruptedTail } = parseWalFrames(new Uint8Array([...good, ...bad]));
    expect(validFrames).toHaveLength(1);
    expect(corruptedTail).toBe(true);
  });

  it('discards an incomplete trailing frame from a crash mid-write', () => {
    const full = formatWalFrame(WAL_ENTRY_VECTOR_STROKE, new Uint8Array([1, 2, 3, 4]));
    const partial = full.subarray(0, 9); // header claims more bytes than exist
    const { validFrames, corruptedTail } = parseWalFrames(new Uint8Array([...full, ...partial]));
    expect(validFrames).toHaveLength(1);
    expect(corruptedTail).toBe(true);
  });

  it('parses an empty buffer cleanly', () => {
    const { validFrames, corruptedTail } = parseWalFrames(new Uint8Array(0));
    expect(validFrames).toHaveLength(0);
    expect(corruptedTail).toBe(false);
  });
});
