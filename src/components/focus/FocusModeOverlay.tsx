import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Contrast, Eye, FlipHorizontal, RotateCcw, Settings2, X } from 'lucide-react';
import { CanvasColorMode } from '../../types/editor';
import {
  uiStoreActions,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { CAMERA_CHANGE_EVENT, CameraTransformState } from '../../hooks/useCanvasNavigation';
import { WorkspaceCommandHandlers } from '../CommandBar';
import { ToggleSwitch } from '../ui';
import { FocusBrushSlidersHud } from './FocusBrushSlidersHud';
import { FocusQuickActionDock } from './FocusQuickActionDock';
import { FocusFloatingColorCard } from './FocusFloatingColorCard';
import { FocusToolRail } from './FocusToolRail';
import { getFocusHudSurfaceStyle, notifyOccludersDirty } from './focusHudUtils';
import { isImeComposing, useI18n } from '../../i18n';

export interface FocusModeOverlayProps {
  colorMode: CanvasColorMode;
  commandHandlers: WorkspaceCommandHandlers;
  onTransformSelection?: () => void;
  onToggleTransparentColor?: () => void;
}

const GEAR_POPOVER_WIDTH = 248;
const GEAR_POPOVER_EST_HEIGHT = 340;

const FocusModeOverlayActive: React.FC<FocusModeOverlayProps> = React.memo(
  ({ colorMode, commandHandlers, onTransformSelection, onToggleTransparentColor }) => {
    const { t } = useI18n();
    const focusHud = useWorkspaceStore((s) => s.focusHud);
    const leftHandedMode = useWorkspaceStore((s) => s.leftHandedMode);
    const floatingOpacity = useUiStore((s) => s.appSettings.appearance.floatingOpacity);
    const isDrawing = useUiStore((s) => s.isDrawing);

    const [gearOpen, setGearOpen] = useState(false);
    const [liveFlip, setLiveFlip] = useState<{ flipX: boolean; flipY: boolean }>({
      flipX: Boolean(commandHandlers.flipX),
      flipY: Boolean(commandHandlers.flipY),
    });
    const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({
      top: 44,
      left: 16,
    });
    const gearBtnRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);

    const isAutoFaded = focusHud.autoFadeWhileDrawing && isDrawing && !gearOpen;
    const hasCustomPositions = Object.keys(focusHud.hudPositions).length > 0;
    const showFlipBadge = focusHud.hideHeaderInFocus && (liveFlip.flipX || liveFlip.flipY);
    const showValueBadge = focusHud.hideHeaderInFocus && Boolean(commandHandlers.valueCheckEnabled);
    const showViewIndicators = showFlipBadge || showValueBadge;

    useEffect(() => {
      setLiveFlip({
        flipX: Boolean(commandHandlers.flipX),
        flipY: Boolean(commandHandlers.flipY),
      });
    }, [commandHandlers.flipX, commandHandlers.flipY]);

    useEffect(() => {
      if (typeof window === 'undefined') return;
      const handleCameraChange = (ev: Event) => {
        const detail = (ev as CustomEvent<CameraTransformState>).detail;
        if (!detail) return;
        const nextX = Boolean(detail.flipX);
        const nextY = Boolean(detail.flipY);
        setLiveFlip((prev) =>
          prev.flipX === nextX && prev.flipY === nextY ? prev : { flipX: nextX, flipY: nextY }
        );
      };
      window.addEventListener(CAMERA_CHANGE_EVENT, handleCameraChange);
      return () => window.removeEventListener(CAMERA_CHANGE_EVENT, handleCameraChange);
    }, []);

    useEffect(() => {
      notifyOccludersDirty();
      return () => notifyOccludersDirty();
    }, [
      gearOpen,
      leftHandedMode,
      showViewIndicators,
      focusHud.showToolRail,
      focusHud.showBrushSlidersHud,
      focusHud.showQuickActionDock,
      focusHud.showFloatingColorWheel,
      focusHud.hideHeaderInFocus,
    ]);

    const computeGearPopoverPos = useCallback(() => {
      if (typeof window === 'undefined') return { top: 44, left: 16 };
      const btn = gearBtnRef.current;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 10;
      if (!btn) {
        return {
          top: 44,
          left: leftHandedMode ? pad : Math.max(pad, vw - GEAR_POPOVER_WIDTH - pad),
        };
      }
      const rect = btn.getBoundingClientRect();
      let left = leftHandedMode ? rect.left : rect.right - GEAR_POPOVER_WIDTH;
      left = Math.max(pad, Math.min(vw - GEAR_POPOVER_WIDTH - pad, Math.round(left)));
      let top = Math.round(rect.bottom + 6);
      if (top + GEAR_POPOVER_EST_HEIGHT > vh - pad) {
        top = Math.max(pad, vh - GEAR_POPOVER_EST_HEIGHT - pad);
      }
      return { top, left };
    }, [leftHandedMode]);

    useEffect(() => {
      if (!gearOpen) return;
      const handleOutside = (e: MouseEvent) => {
        const target = e.target as Node;
        if (gearBtnRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
        setGearOpen(false);
      };
      const handleKey = (e: KeyboardEvent) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          setGearOpen(false);
        }
      };
      const handleResize = () => setPopoverPos(computeGearPopoverPos());
      window.addEventListener('mousedown', handleOutside);
      window.addEventListener('keydown', handleKey);
      window.addEventListener('resize', handleResize);
      return () => {
        window.removeEventListener('mousedown', handleOutside);
        window.removeEventListener('keydown', handleKey);
        window.removeEventListener('resize', handleResize);
      };
    }, [computeGearPopoverPos, gearOpen]);

    const exitClusterStyle = getFocusHudSurfaceStyle(floatingOpacity, isAutoFaded);

    return (
      <div
        data-testid="focus-mode-overlay"
        data-preset={focusHud.preset}
        data-left-handed={String(leftHandedMode)}
        data-auto-faded={String(isAutoFaded)}
        data-hud-blur={floatingOpacity < 0.98 ? 'true' : 'false'}
        className="pointer-events-none absolute inset-0 z-40 overflow-hidden select-none"
      >
        {/* Unobtrusive Top-Right (or Top-Left in LH) Exit Focus Pill + Focus HUD Gear */}
        <div
          data-testid="focus-exit-cluster"
          data-native-occluder="true"
          data-anchor-side={leftHandedMode ? 'left' : 'right'}
          data-auto-faded={String(isAutoFaded)}
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          style={exitClusterStyle}
          className={`absolute top-3 ${
            leftHandedMode ? 'left-3' : 'right-3'
          } z-45 min-h-11 px-1.5 rounded-full border border-ui-default shadow-ui-floating flex items-center gap-0.5 transition-opacity duration-150 ui-icon-stroke`}
        >
          <button
            type="button"
            data-testid="focus-exit-pill"
            onClick={() => workspaceStoreActions.setPalettesHidden(false)}
            title={t('Exit Focus Mode (Tab)')}
            aria-label={t('Exit Focus Mode (Tab)')}
            className="min-h-11 px-3.5 rounded-full text-[11px] font-medium text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Eye className="w-3 h-3 text-ui-accent shrink-0" />
            <span>{t('Exit Focus')}</span>
            <span className="text-[9.5px] font-ui-mono text-ui-muted">(Tab)</span>
          </button>

          <span aria-hidden="true" className="h-3.5 w-px bg-ui-subtle shrink-0" />

          <button
            ref={gearBtnRef}
            type="button"
            data-testid="focus-hud-gear-btn"
            aria-label={t('Focus Mode HUD Settings')}
            aria-expanded={gearOpen}
            title={t('Customize Focus Mode HUDs')}
            onClick={() => {
              setGearOpen((prev) => {
                if (!prev) {
                  setPopoverPos(computeGearPopoverPos());
                  return true;
                }
                return false;
              });
            }}
            className={`w-5 h-5 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
              gearOpen
                ? 'bg-ui-control-active text-ui-accent'
                : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            <Settings2 className="w-3 h-3" />
          </button>
        </div>

        {/* Minimal View-State Warning Badges when Top Header is Hidden in Focus Mode */}
        {showViewIndicators && (
          <div
            data-testid="focus-view-state-indicators"
            data-native-occluder="true"
            data-auto-faded={String(isAutoFaded)}
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            style={exitClusterStyle}
            className="absolute top-3 left-1/2 -translate-x-1/2 z-45 h-7 px-1.5 rounded-full border border-ui-accent-border shadow-ui-floating flex items-center gap-1 transition-opacity duration-150 ui-icon-stroke"
          >
            {showFlipBadge && (
              <button
                type="button"
                data-testid="focus-flip-indicator"
                onClick={() => {
                  if (liveFlip.flipX) commandHandlers.onFlipHorizontal?.();
                  if (liveFlip.flipY) commandHandlers.onFlipVertical?.();
                }}
                title={t('View Mirror is active — click to reset view flip')}
                className="h-5 px-1.5 rounded-full text-[10px] font-ui-mono uppercase text-ui-accent hover:bg-ui-control-hover flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
              >
                <FlipHorizontal className="w-3 h-3 shrink-0" />
                <span>
                  {liveFlip.flipX && liveFlip.flipY
                    ? t('Flip H+V')
                    : liveFlip.flipX
                      ? t('Flip H')
                      : t('Flip V')}
                </span>
              </button>
            )}
            {showFlipBadge && showValueBadge && (
              <span aria-hidden="true" className="h-3.5 w-px bg-ui-subtle shrink-0" />
            )}
            {showValueBadge && (
              <button
                type="button"
                data-testid="focus-value-check-indicator"
                onClick={() => commandHandlers.onToggleValueCheck?.()}
                title={t('Live Value Check (B/W) is active — click or press Shift+Y to return to Color')}
                className="h-5 px-1.5 rounded-full text-[10px] font-ui-mono uppercase text-ui-accent hover:bg-ui-control-hover flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Contrast className="w-3 h-3 shrink-0" />
                <span>{t('Value B/W')}</span>
              </button>
            )}
          </div>
        )}

        {/* On-the-Spot Focus HUD Toggles Popover */}
        {gearOpen &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={popoverRef}
              role="dialog"
              aria-label={t('Focus Mode HUD Options')}
              data-testid="focus-hud-settings-popover"
              data-native-occluder="true"
              onPointerDown={(e) => e.stopPropagation()}
              onWheel={(e) => e.stopPropagation()}
              style={{
                position: 'fixed',
                top: popoverPos.top,
                left: popoverPos.left,
                width: GEAR_POPOVER_WIDTH,
                zIndex: 1000,
              }}
              className="rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-2.5 text-[11px] text-ui-primary space-y-2.5 select-none ui-icon-stroke"
            >
              <div className="flex items-center justify-between pb-1.5 border-b border-ui-subtle">
                <span className="font-medium text-xs text-ui-primary">{t('Focus Mode HUDs')}</span>
                <button
                  type="button"
                  onClick={() => setGearOpen(false)}
                  aria-label={t('Close Focus HUD Options')}
                  className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>

              {/* Quick Presets */}
              <div className="grid grid-cols-2 gap-1 bg-ui-input p-0.5 rounded-ui-sm border border-ui-subtle">
                <button
                  type="button"
                  data-testid="focus-popover-preset-atelier-hud"
                  aria-pressed={focusHud.preset === 'atelier-hud'}
                  onClick={() => workspaceStoreActions.applyFocusHudPreset('atelier-hud')}
                  className={`h-6 rounded-ui-xs text-[10.5px] font-medium transition-colors cursor-pointer ${
                    focusHud.preset === 'atelier-hud'
                      ? 'bg-ui-control-active text-ui-primary border border-ui-accent-border'
                      : 'text-ui-muted hover:text-ui-primary border border-transparent'
                  }`}
                >
                  {t('Atelier HUD')}
                </button>
                <button
                  type="button"
                  data-testid="focus-popover-preset-pure-canvas"
                  aria-pressed={focusHud.preset === 'pure-canvas'}
                  onClick={() => workspaceStoreActions.applyFocusHudPreset('pure-canvas')}
                  className={`h-6 rounded-ui-xs text-[10.5px] font-medium transition-colors cursor-pointer ${
                    focusHud.preset === 'pure-canvas'
                      ? 'bg-ui-control-active text-ui-primary border border-ui-accent-border'
                      : 'text-ui-muted hover:text-ui-primary border border-transparent'
                  }`}
                >
                  {t('Pure Canvas')}
                </button>
              </div>

              {/* Individual Micro-HUD Toggles */}
              <div className="space-y-1">
                <ToggleSwitch
                  data-testid="focus-popover-toggle-tool-rail"
                  size="xs"
                  label={t('Tool Rail')}
                  checked={focusHud.showToolRail}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ showToolRail: checked })
                  }
                />
                <ToggleSwitch
                  data-testid="focus-popover-toggle-brush-sliders"
                  size="xs"
                  label={t('Brush Sliders HUD')}
                  checked={focusHud.showBrushSlidersHud}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ showBrushSlidersHud: checked })
                  }
                />
                <ToggleSwitch
                  data-testid="focus-popover-toggle-quick-dock"
                  size="xs"
                  label={t('Quick Action Dock')}
                  checked={focusHud.showQuickActionDock}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ showQuickActionDock: checked })
                  }
                />
                <ToggleSwitch
                  data-testid="focus-popover-toggle-color-wheel"
                  size="xs"
                  label={t('Floating Color Wheel')}
                  checked={focusHud.showFloatingColorWheel}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ showFloatingColorWheel: checked })
                  }
                />
                <ToggleSwitch
                  data-testid="focus-popover-toggle-quick-brushes"
                  size="xs"
                  label={t('Quick Brush Panel')}
                  checked={focusHud.keepQuickBrushPanel}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ keepQuickBrushPanel: checked })
                  }
                />
              </div>

              <div className="pt-1.5 border-t border-ui-subtle space-y-1">
                <ToggleSwitch
                  data-testid="focus-popover-toggle-hide-header"
                  size="xs"
                  label={t('Hide Top Header Bar')}
                  checked={focusHud.hideHeaderInFocus}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ hideHeaderInFocus: checked })
                  }
                />
                <ToggleSwitch
                  data-testid="focus-popover-toggle-auto-fade"
                  size="xs"
                  label={t('Auto-Fade While Drawing')}
                  checked={focusHud.autoFadeWhileDrawing}
                  onChange={(checked) =>
                    workspaceStoreActions.updateFocusHud({ autoFadeWhileDrawing: checked })
                  }
                />
              </div>

              <div className="pt-1.5 border-t border-ui-subtle">
                <button
                  type="button"
                  data-testid="focus-reset-positions-btn"
                  onClick={() => {
                    workspaceStoreActions.resetFocusHudPositions();
                    uiStoreActions.showToast(t('Focus HUD positions reset'));
                  }}
                  className={`w-full h-6 px-2 rounded-ui-sm border text-[10px] flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                    hasCustomPositions
                      ? 'bg-ui-control hover:bg-ui-control-hover border-ui-default text-ui-primary'
                      : 'bg-ui-input hover:bg-ui-control-hover border-ui-subtle text-ui-muted hover:text-ui-primary'
                  }`}
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{t('Reset HUD Positions')}</span>
                </button>
              </div>
            </div>,
            document.body
          )}

        {/* Slim Floating Edge Tool Rail */}
        {focusHud.showToolRail && (
          <FocusToolRail
            leftHandedMode={leftHandedMode}
            floatingOpacity={floatingOpacity}
            isAutoFaded={isAutoFaded}
            customPosition={focusHud.hudPositions.toolRail}
            onTransformSelection={onTransformSelection}
            onToggleTransparentColor={onToggleTransparentColor}
          />
        )}

        {/* Compact Brush Sliders Micro-HUD */}
        {focusHud.showBrushSlidersHud && (
          <FocusBrushSlidersHud
            commandHandlers={commandHandlers}
            leftHandedMode={leftHandedMode}
            floatingOpacity={floatingOpacity}
            isAutoFaded={isAutoFaded}
            customPosition={focusHud.hudPositions.brushSliders}
          />
        )}

        {/* Bottom-Center Customizable Quick Action Capsule */}
        {focusHud.showQuickActionDock && (
          <FocusQuickActionDock
            commandHandlers={commandHandlers}
            floatingOpacity={floatingOpacity}
            isAutoFaded={isAutoFaded}
            customPosition={focusHud.hudPositions.quickActionDock}
          />
        )}

        {/* Draggable & Collapsible Floating Color Wheel Card */}
        {focusHud.showFloatingColorWheel && (
          <FocusFloatingColorCard
            colorMode={colorMode}
            leftHandedMode={leftHandedMode}
            floatingOpacity={floatingOpacity}
            isAutoFaded={isAutoFaded}
            customPosition={focusHud.hudPositions.colorWheel}
          />
        )}
      </div>
    );
  }
);
FocusModeOverlayActive.displayName = 'FocusModeOverlayActive';

/**
 * Isolated Focus Mode overlay container: renders strictly when Focus Mode (`palettesHidden`)
 * is active, incurring zero subscriptions or DOM overhead during normal workspace mode.
 */
export const FocusModeOverlay: React.FC<FocusModeOverlayProps> = React.memo((props) => {
  const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
  if (!palettesHidden) return null;
  return <FocusModeOverlayActive {...props} />;
});
FocusModeOverlay.displayName = 'FocusModeOverlay';
