/**
 * Regression tests — missing background/paper texture on web (GH Pages report).
 *
 * Root cause: the wasm `native_engine_create_document` dispatcher hard-coded
 * `None` for the canvas surface texture, so the `canvasTexture` the React bridge
 * sends was silently dropped. New canvases on web/GH Pages therefore rendered
 * with `doc.canvas_texture = None` → the GPU/CPU compositor overlay never
 * applied → no background paper texture. (Built-in surface textures are
 * generated procedurally engine-side — no external asset, fs loader, or texture
 * upload is involved — so the dropped argument was the only web gap.)
 *
 * These tests pin both halves of the wire contract:
 *  1. The React bridge (`createNativeDocument`) sends `canvasTexture` (camelCase,
 *     matching the engine's `#[serde(rename_all = "camelCase")]` config) through
 *     the web transport.
 *  2. The wasm dispatcher parses `canvasTexture` and passes it through to
 *     `create_document_with_texture` (source-scan: `commands.rs` is wasm32-only
 *     and cannot be mounted under Node).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Web transport mocks — capture the payload the bridge sends to the engine.
// ---------------------------------------------------------------------------
const mockWebInvoke = vi.fn();

vi.mock('../engineTransport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engineTransport')>();
  return {
    ...actual,
    isWebEngineMode: () => true,
    isWebEngineEnabled: () => true,
    isEngineBackendActive: () => true,
    webEngineReadyState: () => true,
    waitForWebEngineReady: async () => true,
    webInvoke: (...args: unknown[]) => mockWebInvoke(...args),
  };
});

beforeEach(() => {
  mockWebInvoke.mockReset();
});

describe('web canvas surface texture wire contract', () => {
  it('createNativeDocument forwards canvasTexture to the engine create command', async () => {
    // A valid snapshot so the bridge does not enter its retry path.
    mockWebInvoke.mockResolvedValue({ id: 'doc-tex-1', layers: [] });
    const { createNativeDocument } = await import('../nativeEngineBridge');

    const result = await createNativeDocument({
      docId: 'doc-tex-1',
      name: 'Textured Canvas',
      dimensions: { width: 1000, height: 800, dpi: 300 },
      colorMode: 'color',
      backgroundHex: '#ffffff',
      defaultToneFrequency: 60,
      canvasTexture: { textureId: 'linen-canvas', strength: 0.65, scale: 1.5 },
    });

    expect(result).not.toBeNull();
    expect(mockWebInvoke).toHaveBeenCalledTimes(1);
    const [cmd, payload] = mockWebInvoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(cmd).toBe('native_engine_create_document');
    // The camelCase key must match the engine's CanvasTextureConfig serde shape.
    expect(payload.canvasTexture).toEqual({
      textureId: 'linen-canvas',
      strength: 0.65,
      scale: 1.5,
    });
  });

  it('createNativeDocument sends canvasTexture: null when no texture is selected', async () => {
    mockWebInvoke.mockResolvedValue({ id: 'doc-tex-2', layers: [] });
    const { createNativeDocument } = await import('../nativeEngineBridge');

    await createNativeDocument({
      docId: 'doc-tex-2',
      name: 'Plain Canvas',
      dimensions: { width: 1000, height: 800, dpi: 300 },
    });

    const [, payload] = mockWebInvoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload.canvasTexture).toBeNull();
  });

  it('wasm create_document dispatcher parses canvasTexture and passes it through (not None)', async () => {
    // @ts-expect-error node built-in available in vitest runtime without @types/node
    const fs = await import('node:fs');
    // @ts-expect-error node built-in available in vitest runtime without @types/node
    const path = await import('node:path');
    const repoRoot = path.resolve(
      (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? '.'
    );
    const src = fs.readFileSync(
      path.join(repoRoot, 'crates/ink-wasm/src/commands.rs'),
      'utf8'
    );

    const start = src.indexOf('"native_engine_create_document" =>');
    expect(start, 'create_document dispatch arm must exist').toBeGreaterThan(-1);
    const nextArm = src.indexOf('"native_engine_switch_document" =>', start);
    const handler = src.slice(start, nextArm > start ? nextArm : start + 4000);

    // The handler must parse the bridge's canvasTexture argument...
    expect(handler).toContain('typed_arg(&args, "canvasTexture")');
    // ...and pass it through to create_document_with_texture (not a hard-coded None).
    const callIdx = handler.indexOf('create_document_with_texture(');
    expect(callIdx, 'create_document_with_texture must be called').toBeGreaterThan(-1);
    const callRegion = handler.slice(callIdx, callIdx + 400);
    expect(callRegion).toContain('canvas_texture,');
    expect(callRegion).not.toContain('None,');
  });
});