import { describe, expect, it, vi } from 'vitest';
import { runConnectedHistoryStep } from '../collabHistoryMode';

const connected = { collabConnected: true, hasPeer: true };

describe('runConnectedHistoryStep (SYNC-1)', () => {
  it('uses plain undo on web, where selective undo is unsupported', async () => {
    const selective = vi.fn(async () => ({ strokeId: 's1' }));
    const plain = vi.fn();

    const result = await runConnectedHistoryStep({
      ...connected,
      selectiveSupported: false,
      selective,
      plain,
    });

    expect(result).toBeNull();
    expect(plain).toHaveBeenCalledTimes(1);
    expect(selective).not.toHaveBeenCalled();
  });

  it('uses selective undo on a runtime that implements it', async () => {
    const value = { strokeId: 's1' };
    const selective = vi.fn(async () => value);
    const plain = vi.fn();

    const result = await runConnectedHistoryStep({
      ...connected,
      selectiveSupported: true,
      selective,
      plain,
    });

    expect(result).toBe(value);
    expect(selective).toHaveBeenCalledTimes(1);
    expect(plain).not.toHaveBeenCalled();
  });

  it('never falls back to plain undo when selective returns null (docGen guard failure)', async () => {
    const selective = vi.fn(async () => null);
    const plain = vi.fn();

    const result = await runConnectedHistoryStep({
      ...connected,
      selectiveSupported: true,
      selective,
      plain,
    });

    expect(result).toBeNull();
    expect(selective).toHaveBeenCalledTimes(1);
    // A null here is ambiguous ("guard failed" vs "nothing to undo"), but it is NOT
    // "unsupported" -- falling through to plain undo could undo an unrelated op.
    expect(plain).not.toHaveBeenCalled();
  });

  it('uses plain undo outside a connected collab session', async () => {
    const selective = vi.fn(async () => ({ strokeId: 's1' }));
    const plain = vi.fn();

    await runConnectedHistoryStep({
      collabConnected: false,
      hasPeer: false,
      selectiveSupported: true,
      selective,
      plain,
    });

    expect(plain).toHaveBeenCalledTimes(1);
    expect(selective).not.toHaveBeenCalled();
  });
});
