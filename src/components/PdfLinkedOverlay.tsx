/**
 * TASK-214 — On-screen `PdfLinked` layer renderer.
 *
 * Renders visible `pdf-linked` layers from RGBA tiles produced by the
 * dedicated PDFium WASM Web Worker (cached in `PdfTileCache`).
 *
 * - Strictly metadata-only: never allocates a `SparseLayerGrid` or touches ink.
 * - Preserves Invariant 1: returns `null` and does NOT initialize the PDF
 *   worker or fetch `pdfium.wasm` when no visible `PdfLinked` layer exists.
 * - Respects `cropRect`, `transform`, `opacity`, `blendMode`, and `renderBg`
 *   (`"transparent"` vs `"opaque"`).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BlendMode, CanvasDimensions, LayerItem, PdfLinkedMeta } from '../types/editor';
import { getPdfLinkedMeta, isPdfLinkedLayer } from '../types/editor';
import {
  computePdfPageFitBox,
  formatPdfLayerCssTransform,
  getPdfRendererClient,
  quantizeZoomTier,
  type PdfRendererClient,
  type PdfRenderedTile,
} from '../services/pdf';
import { uploadPdfTileToEngine, type PdfUploadRect } from '../services/pdf/pdfEngineUpload';
import { formatArtboardTransform } from './canvasArea/types';

export interface PdfLinkedOverlayProps {
  docId: string | null | undefined;
  layers: ReadonlyArray<LayerItem>;
  dimensions: CanvasDimensions;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  isLayerEffectivelyVisible?: (layer: LayerItem) => boolean;
  getEffectiveOpacity?: (layer: LayerItem) => number;
  /** Optional injected client (for unit tests). */
  client?: PdfRendererClient;
  /**
   * Optional placement filter used by `CanvasArea` so `PdfLinked` layers below
   * ink paint behind the ink canvas while layers above ink paint in front.
   */
  placement?: 'all' | 'underlay' | 'overlay';
  /** Called whenever a tile finishes rendering so sibling overlays learn page dimensions. */
  onPageSizeResolved?: (sourceId: string, pageIndex: number, size: { widthPt: number; heightPt: number }) => void;
}

const CSS_BLEND_MODE_MAP: Partial<Record<BlendMode, React.CSSProperties['mixBlendMode']>> = {
  normal: 'normal',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  'color-dodge': 'color-dodge',
  'color-burn': 'color-burn',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
};

/** Map app `BlendMode` to a CSS `mix-blend-mode` value. */
export function mapBlendModeToCss(blendMode: BlendMode | undefined): React.CSSProperties['mixBlendMode'] {
  if (!blendMode) return 'normal';
  return CSS_BLEND_MODE_MAP[blendMode] ?? 'normal';
}

/**
 * TASK-214 follow-up: normalize a tile-render failure (worker crash, wasm fetch
 * 404, pdfium error, …) into the message shown in the layer's error badge and
 * logged to the console. Exported for unit tests.
 */
export function formatPdfTileErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Partition `PdfLinked` layers relative to the lowest visible ink/tile layer
 * so PDF backgrounds render behind ink while PDF overlays render above ink.
 */
export function partitionPdfLinkedLayersByInkOrder(
  layers: ReadonlyArray<LayerItem>,
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean = (l) => l.visible
): { underlay: LayerItem[]; overlay: LayerItem[] } {
  const underlay: LayerItem[] = [];
  const overlay: LayerItem[] = [];

  // In this app's layer list convention, index 0 is bottommost or topmost?
  // Find the lowest visible non-pdf-linked drawable layer; any PdfLinked layer
  // that appears below it is an underlay, otherwise an overlay.
  const firstInkIndex = layers.findIndex(
    (l) => !isPdfLinkedLayer(l) && l.type !== 'folder' && isLayerEffectivelyVisible(l)
  );

  layers.forEach((layer, idx) => {
    if (!isPdfLinkedLayer(layer) || !isLayerEffectivelyVisible(layer)) return;
    if (!getPdfLinkedMeta(layer)) return;
    if (firstInkIndex === -1 || idx <= firstInkIndex) {
      underlay.push(layer);
    } else {
      overlay.push(layer);
    }
  });

  return { underlay, overlay };
}

interface PdfLinkedTileCanvasProps {
  docId: string;
  layer: LayerItem;
  meta: PdfLinkedMeta;
  dimensions: CanvasDimensions;
  zoomTier: number;
  effectiveOpacity: number;
  client: PdfRendererClient;
  zIndex: number;
  onPageSizeResolved?: (sourceId: string, pageIndex: number, size: { widthPt: number; heightPt: number }) => void;
}

const PdfLinkedTileCanvas: React.FC<PdfLinkedTileCanvasProps> = ({
  docId,
  layer,
  meta,
  dimensions,
  zoomTier,
  effectiveOpacity,
  client,
  zIndex,
  onPageSizeResolved,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [tileMeta, setTileMeta] = useState<{
    pageWidthPt: number;
    pageHeightPt: number;
    width: number;
    height: number;
  } | null>(null);
  // TASK-214 follow-up: worker/init/render failures used to vanish into a
  // console.warn and a blank canvas. Track them so the layer can show a small,
  // non-intrusive error badge instead (pointer-events stay off — drawing is
  // never blocked by the badge).
  const [renderError, setRenderError] = useState<string | null>(null);
  // TASK-214 follow-up (task 2): last engine-uploaded rect, so a dimension
  // change (page switch) clears stale tiles before re-uploading.
  const lastUploadRectRef = useRef<PdfUploadRect | null>(null);

  const renderBg = meta.renderBg === 'transparent' ? 'transparent' : 'opaque';
  const cropKey = meta.cropRect ? meta.cropRect.join(',') : 'full';
  // TASK-214 follow-up (task 2): full-page layers without a transform are
  // engine-eligible — the engine compositor renders them 1:1 full-bleed UNDER
  // the ink layers (no opaque DOM canvas over the WebGPU canvas). Cropped or
  // transformed snippet layers keep the legacy DOM canvas path.
  const engineEligible = !meta.cropRect && !meta.transform;

  useEffect(() => {
    let cancelled = false;
    const req = {
      sourceId: meta.sourceId,
      pageIndex: meta.pageIndex,
      cropRect: meta.cropRect ? ([...meta.cropRect] as [number, number, number, number]) : null,
      zoomTier,
      renderBg,
    } as const;

    void client
      .renderTile(docId, req)
      .then(async (tile: PdfRenderedTile) => {
        if (cancelled) return;
        setRenderError(null);
        if (engineEligible) {
          // Engine upload path (TASK-214 task 2): resample the tile to the
          // page rect and ingest it into the engine's PdfLinked layer. The
          // DOM container stays transparent — the engine draws the PDF under
          // the ink, so strokes are never occluded.
          try {
            const result = await uploadPdfTileToEngine({
              docId,
              layerId: layer.id,
              tile,
              target: {
                x: 0,
                y: 0,
                width: dimensions.width,
                height: dimensions.height,
              },
              previous: lastUploadRectRef.current,
              isCancelled: () => cancelled,
            });
            if (cancelled) return;
            if (result.status === 'uploaded') {
              lastUploadRectRef.current = result.rect;
            } else if (result.status === 'engine-inactive') {
              // Bounded engine-ready wait expired — surface it; a later
              // zoom-tier change (or remount) retries the upload.
              setRenderError('engine backend not ready — PDF upload deferred');
            }
            // 'skipped-no-canvas' (jsdom tests): tile rendered, nothing to upload.
          } catch (err) {
            if (cancelled) return;
            const message = formatPdfTileErrorMessage(err);
            console.error(
              `[PdfLinkedOverlay] engine upload failed (doc=${docId} layer=${layer.id} page=${meta.pageIndex} zoomTier=${zoomTier}):`,
              err
            );
            setRenderError(message);
          }
        } else {
          // Legacy DOM path (cropped/transformed snippet layers).
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== tile.width) canvas.width = tile.width;
            if (canvas.height !== tile.height) canvas.height = tile.height;
            const ctx = canvas.getContext('2d');
            if (ctx && typeof ImageData !== 'undefined') {
              const clamped = new Uint8ClampedArray(tile.rgba.byteLength);
              clamped.set(tile.rgba);
              ctx.putImageData(new ImageData(clamped, tile.width, tile.height), 0, 0);
            }
          }
        }
        setTileMeta({
          pageWidthPt: tile.pageWidthPt,
          pageHeightPt: tile.pageHeightPt,
          width: tile.width,
          height: tile.height,
        });
        onPageSizeResolved?.(tile.sourceId, tile.pageIndex, {
          widthPt: tile.pageWidthPt,
          heightPt: tile.pageHeightPt,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        // TASK-214 follow-up: surface the failure loudly (structured console
        // error) AND on-screen, instead of failing silently to a blank canvas.
        const message = formatPdfTileErrorMessage(err);
        console.error(
          `[PdfLinkedOverlay] tile render failed (doc=${docId} source=${meta.sourceId} page=${meta.pageIndex} zoomTier=${zoomTier}):`,
          err
        );
        setRenderError(message);
      });

    return () => {
      cancelled = true;
    };
  }, [
    client,
    docId,
    meta.sourceId,
    meta.pageIndex,
    cropKey,
    zoomTier,
    renderBg,
    engineEligible,
    layer.id,
    dimensions.width,
    dimensions.height,
    onPageSizeResolved,
  ]);

  const pageW = tileMeta?.pageWidthPt ?? dimensions.width;
  const pageH = tileMeta?.pageHeightPt ?? dimensions.height;
  const fit = computePdfPageFitBox(meta.cropRect, pageW, pageH, dimensions.width, dimensions.height);
  const opacity = Math.max(0, Math.min(1, effectiveOpacity * (meta.opacity ?? 1)));
  const mixBlendMode = mapBlendModeToCss(meta.blendMode ?? layer.blendMode);
  const cssTransform = formatPdfLayerCssTransform(meta.transform);

  return (
    <div
      data-testid={`pdf-linked-layer-${layer.id}`}
      data-pdf-source-id={meta.sourceId}
      data-pdf-page-index={meta.pageIndex}
      data-pdf-render-bg={renderBg}
      data-pdf-engine={engineEligible ? 'engine' : 'dom'}
      className="absolute pointer-events-none select-none overflow-hidden"
      style={{
        left: `${fit.left}px`,
        top: `${fit.top}px`,
        width: `${fit.width}px`,
        height: `${fit.height}px`,
        // Engine-eligible layers: opacity/blend/background are applied by the
        // engine compositor on the layer itself — the DOM container must stay
        // transparent (TASK-214 task 2: no opaque white box over the canvas).
        opacity: engineEligible ? undefined : opacity,
        mixBlendMode: engineEligible ? undefined : mixBlendMode,
        backgroundColor: !engineEligible && renderBg === 'opaque' ? '#ffffff' : 'transparent',
        transform: cssTransform,
        transformOrigin: '0 0',
        zIndex,
      }}
    >
      {!engineEligible && (
        <canvas
          ref={canvasRef}
          className="w-full h-full block pointer-events-none"
          data-testid={`pdf-linked-canvas-${layer.id}`}
        />
      )}
      {renderError && (
        // TASK-214 follow-up: small, non-intrusive error state — the layer (and
        // therefore this badge) stays pointer-events-none so strokes are never
        // blocked; a later successful tile render clears it.
        <div
          data-testid={`pdf-linked-error-${layer.id}`}
          className="pointer-events-none absolute bottom-1 left-1 right-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] leading-tight text-white"
          title={renderError}
        >
          PDF render failed — {renderError}
        </div>
      )}
    </div>
  );
};

export const PdfLinkedOverlay: React.FC<PdfLinkedOverlayProps> = ({
  docId,
  layers,
  dimensions,
  pan,
  zoom,
  rotation,
  flipX,
  flipY,
  isLayerEffectivelyVisible = (l) => l.visible,
  getEffectiveOpacity = (l) => l.opacity,
  client,
  placement = 'all',
  onPageSizeResolved,
}) => {
  const visiblePdfLayers = useMemo(() => {
    if (placement === 'all') {
      return layers.filter(
        (l) => isPdfLinkedLayer(l) && isLayerEffectivelyVisible(l) && getPdfLinkedMeta(l) != null
      );
    }
    const { underlay, overlay } = partitionPdfLinkedLayersByInkOrder(layers, isLayerEffectivelyVisible);
    return placement === 'underlay' ? underlay : overlay;
  }, [layers, isLayerEffectivelyVisible, placement]);

  // Invariant 1: do NOT initialize the PDF worker or fetch pdfium.wasm unless
  // the document actually has a visible PdfLinked layer.
  if (!docId || visiblePdfLayers.length === 0) {
    return null;
  }

  const resolvedClient = client ?? getPdfRendererClient();
  const zoomTier = quantizeZoomTier(zoom);

  return (
    <div
      data-testid={`pdf-linked-overlay-${placement}`}
      className="absolute top-0 left-0 origin-top-left pointer-events-none select-none"
      style={{
        width: dimensions.width,
        height: dimensions.height,
        transform: formatArtboardTransform(pan, zoom, rotation, flipX, flipY, dimensions),
        transformOrigin: '0 0',
        zIndex: placement === 'overlay' ? 10 : 0,
      }}
    >
      {visiblePdfLayers.map((layer, index) => {
        const meta = getPdfLinkedMeta(layer);
        if (!meta) return null;
        return (
          <PdfLinkedTileCanvas
            key={layer.id}
            docId={docId}
            layer={layer}
            meta={meta}
            dimensions={dimensions}
            zoomTier={zoomTier}
            effectiveOpacity={getEffectiveOpacity(layer)}
            client={resolvedClient}
            zIndex={index + 1}
            onPageSizeResolved={onPageSizeResolved}
          />
        );
      })}
    </div>
  );
};
