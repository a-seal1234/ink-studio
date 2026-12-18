import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NativeTileApplyPipeline,
  REMOTE_DRAFT_FINISHED_TIMEOUT_MS,
  RemoteDraftController,
} from '../collabRemoteDrafts';

type StartMsg = Parameters<RemoteDraftController['start']>[0];

function makeNative() {
  return {
    start: vi.fn(async () => {}),
    chunk: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    disposeStroke: vi.fn(async () => {}),
    disposePeer: vi.fn(async () => {}),
    disposeLayer: vi.fn(async () => {}),
    clearAll: vi.fn(async () => {}),
    resolveTip: vi.fn(async () => null),
  };
}

const startMsg = {
  peerId: 'peer-a',
  strokeId: 'stroke-1',
  layerId: 'layer-a-1',
  startPoint: { x: 4, y: 5, pressure: 0.5 },
  brushSettings: {},
  tool: 'brush',
} as unknown as StartMsg;

describe('NET-3 remote draft cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a dispose backstop after the optimistic forget and clears it on confirmed handoff', () => {
    const native = makeNative();
    const controller = new RemoteDraftController(native);

    controller.start(startMsg);
    expect(controller.finish('peer-a', 'stroke-1')).toBe(true);
    controller.forget('peer-a', 'stroke-1');

    expect(controller.has('peer-a', 'stroke-1')).toBe(false);
    expect(controller.handoffBackstopCount).toBe(1);

    controller.confirmHandoff('peer-a', 'stroke-1');
    expect(controller.handoffBackstopCount).toBe(0);
  });

  it('disposes a failed handoff immediately', () => {
    const native = makeNative();
    const controller = new RemoteDraftController(native);

    controller.start(startMsg);
    controller.finish('peer-a', 'stroke-1');
    controller.forget('peer-a', 'stroke-1');

    controller.disposeFailedHandoff('peer-a', 'stroke-1');

    expect(controller.handoffBackstopCount).toBe(0);
    expect(native.disposeStroke).toHaveBeenCalledWith('peer-a', 'stroke-1');
  });

  it('fires the dispose backstop if the handoff never settles', async () => {
    vi.useFakeTimers();
    const native = makeNative();
    const controller = new RemoteDraftController(native);

    controller.start(startMsg);
    controller.finish('peer-a', 'stroke-1');
    controller.forget('peer-a', 'stroke-1');

    await vi.advanceTimersByTimeAsync(REMOTE_DRAFT_FINISHED_TIMEOUT_MS);

    expect(native.disposeStroke).toHaveBeenCalledWith('peer-a', 'stroke-1');
    expect(controller.handoffBackstopCount).toBe(0);
  });

  it('confirms handoffs on success and disposes them when the tile batch rejects', async () => {
    const native = makeNative();
    const controller = new RemoteDraftController(native);
    const confirm = vi.spyOn(controller, 'confirmHandoff');
    const failed = vi.spyOn(controller, 'disposeFailedHandoff');

    const okPipeline = new NativeTileApplyPipeline(async () => 1, () => {}, controller);
    okPipeline.enqueueHandoff('peer-a', 'stroke-1');
    okPipeline.pump();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith('peer-a', 'stroke-1'));

    const badPipeline = new NativeTileApplyPipeline(
      async () => {
        throw new Error('apply failed');
      },
      () => {},
      controller
    );
    badPipeline.enqueueHandoff('peer-b', 'stroke-2');
    badPipeline.pump();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith('peer-b', 'stroke-2'));
  });
});
