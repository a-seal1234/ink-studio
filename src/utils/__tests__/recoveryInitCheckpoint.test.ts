/**
 * Regression: the native recovery session must persist an initial raster
 * snapshot at init, not just the manifest. A fresh document never reaches the
 * stroke-threshold / idle checkpoint gates, so a manifest-only journal restores
 * without the Background fill (canvas/paper "bg" disappears on exit+re-enter).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

const invokeMock = vi.fn(async (..._args: unknown[]) => null) as Mock<
  (...args: unknown[]) => Promise<unknown>
>;
const nativeRecoveryCheckpointMock = vi.fn(async (..._args: unknown[]) => null) as Mock<
  (...args: unknown[]) => Promise<unknown>
>;
const isNativeCanvasActiveMock = vi.fn(() => true) as Mock<(...args: unknown[]) => boolean>;

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('../nativeEngineBridge', async () => {
  const actual = await vi.importActual<object>('../nativeEngineBridge');
  return {
    ...actual,
    isNativeCanvasActive: (...args: unknown[]) => isNativeCanvasActiveMock(...args),
    nativeRecoveryCheckpoint: (...args: unknown[]) =>
      nativeRecoveryCheckpointMock(...args),
  };
});

import { recoveryService } from '../../services/recoveryService';
import type { DocumentManifest } from '../../services/recoveryService';

const MANIFEST: DocumentManifest = {
  sessionId: 'doc-init-ckpt',
  documentName: 'Untitled',
  width: 1920,
  height: 1080,
  dpi: 300,
  colorMode: 'color' as const,
  layers: [],
  activeLayerId: '',
  timestamp: Date.now(),
  canvasTexture: { textureId: 'linen-canvas' as const, strength: 0.45, scale: 1 },
};

describe('recovery init session initial checkpoint', () => {
  beforeEach(() => {
    invokeMock.mockClear();
    nativeRecoveryCheckpointMock.mockClear();
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
    };
  });

  afterEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  it('writes manifest + initial raster snapshot at session init', async () => {
    await recoveryService.initSession('doc-init-ckpt', () => MANIFEST);

    const initCall = invokeMock.mock.calls.find((c) => c[0] === 'recovery_init_session');
    expect(initCall).toBeTruthy();
    const manifestJson = String((initCall![1] as { manifestJson: string }).manifestJson);
    // The manifest itself must carry the paper texture (camelCase for Rust serde).
    expect(manifestJson).toContain('"canvasTexture"');
    expect(manifestJson).toContain('linen-canvas');

    // And an initial checkpoint (snapshot + manifest) must follow immediately.
    expect(nativeRecoveryCheckpointMock.mock.calls).toHaveLength(1);
    const [sid, docId, ckptManifest] = nativeRecoveryCheckpointMock.mock.calls[0] as [
      string,
      string,
      string
    ];
    expect(sid).toBe('doc-init-ckpt');
    expect(docId).toBe('doc-init-ckpt');
    expect(ckptManifest).toContain('linen-canvas');
  });

  it('stays non-blocking when the initial checkpoint fails', async () => {
    nativeRecoveryCheckpointMock.mockImplementationOnce(async () => {
      throw new Error('engine not ready');
    });
    await expect(
      recoveryService.initSession('doc-init-ckpt-fail', () => MANIFEST)
    ).resolves.toBeUndefined();
    expect(nativeRecoveryCheckpointMock.mock.calls).toHaveLength(1);
  });
});