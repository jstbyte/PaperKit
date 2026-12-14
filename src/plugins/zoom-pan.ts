import type { PointerInputEvent } from '../core/input/interaction-host.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import { computeNodesBounds } from '../core/document/types.ts';
import type { Point2D } from '../utils/geo.ts';

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'zoom.in': () => void;
    'zoom.out': () => void;
    'view.fit': (pageId?: string) => void;
    'zoomPan.touchPointerDown': (e: PointerInputEvent) => void;
    'zoomPan.touchPointerMove': (e: PointerInputEvent) => void;
    'zoomPan.touchPointerUp': (e: PointerInputEvent) => void;
  }
}

/** Options for `zoomPanPlugin`. */
export interface ZoomPanPluginOptions {
  readonly target?: EventTarget;
  readonly zoomStep?: number;
  readonly wheelSensitivity?: number;
  readonly fitPaddingPx?: number;
  readonly enableTouchPinch?: boolean;
  readonly enableOneFingerPan?: boolean;
}

const MIN_VIEWPORT_ZOOM = 0.02;
const MAX_VIEWPORT_ZOOM = 32;

/**
 * Registers zoom/fit commands, touch viewport pan/pinch-zoom commands,
 * and optional DOM wheel/pointer listeners.
 */
export function zoomPanPlugin(
  options: ZoomPanPluginOptions = {},
): PluginDefinition {
  const zoomStep = options.zoomStep ?? 1.2;
  const wheelSensitivity = options.wheelSensitivity ?? 0.0015;
  const fitPaddingPx = options.fitPaddingPx ?? 32;
  const enableTouchPinch = options.enableTouchPinch ?? true;
  const enableOneFingerPan = options.enableOneFingerPan ?? false;

  return {
    id: 'paperkit.zoom-pan',
    setup(ctx) {
      if (enableOneFingerPan) {
        ctx.interaction.setTouchOneFingerPanActive(true);
        ctx.track(() => ctx.interaction.setTouchOneFingerPanActive(false));
      }

      ctx.commands.register('zoom.in', () => ctx.viewport.zoomBy(zoomStep));
      ctx.commands.register('zoom.out', () => ctx.viewport.zoomBy(1 / zoomStep));
      ctx.commands.register('view.fit', (pageId) => {
        const doc = ctx.doc.state$.get();
        const targetPage =
          (pageId ? doc.pages.find((p) => p.id === pageId) : undefined) ??
          doc.pages.find((p) => p.id === doc.activePageId) ??
          doc.pages[0];
        if (targetPage && doc.surfaceMode === 'paged') {
          ctx.viewport.fitToPage(targetPage, fitPaddingPx);
          return;
        }
        const bounds = computeNodesBounds(doc.nodes);
        if (bounds) {
          ctx.viewport.fitToRect(bounds, fitPaddingPx);
        }
      });

      const touchPts = new Map<number, Point2D>();
      let pinchSession: {
        readonly startMid: Point2D;
        readonly startDist: number;
        readonly startZoom: number;
        readonly startPanX: number;
        readonly startPanY: number;
      } | null = null;
      let oneFingerLast: Point2D | null = null;

      const beginPinchSession = (): void => {
        const pts = Array.from(touchPts.values());
        if (pts.length !== 2) {
          pinchSession = null;
          return;
        }
        pinchSession = {
          startMid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
          startDist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
          startZoom: ctx.viewport.zoom,
          startPanX: ctx.viewport.panX,
          startPanY: ctx.viewport.panY,
        };
      };

      const onTouchPointerDown = (e: PointerInputEvent): void => {
        if (e.pointerType !== 'touch') return;
        const pt = { x: e.clientX, y: e.clientY };
        touchPts.set(e.pointerId, pt);
        if (touchPts.size === 2 && enableTouchPinch) {
          oneFingerLast = null;
          beginPinchSession();
        } else if (touchPts.size === 1 && enableOneFingerPan) {
          pinchSession = null;
          oneFingerLast = pt;
        } else {
          pinchSession = null;
          oneFingerLast = null;
        }
      };

      const onTouchPointerMove = (e: PointerInputEvent): void => {
        if (e.pointerType !== 'touch' || !touchPts.has(e.pointerId)) return;
        const pt = { x: e.clientX, y: e.clientY };
        touchPts.set(e.pointerId, pt);

        if (ctx.interaction.activeMode$.get() !== null) return;

        if (touchPts.size === 2 && enableTouchPinch) {
          if (ctx.interaction.isNodePinchActive) {
            pinchSession = null;
            return;
          }
          if (!pinchSession) {
            beginPinchSession();
            return;
          }
          const pts = Array.from(touchPts.values());
          const curMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
          const curDist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
          const canvasAnchorX =
            (pinchSession.startMid.x - pinchSession.startPanX) / pinchSession.startZoom;
          const canvasAnchorY =
            (pinchSession.startMid.y - pinchSession.startPanY) / pinchSession.startZoom;
          const nextZoom = Math.min(
            MAX_VIEWPORT_ZOOM,
            Math.max(MIN_VIEWPORT_ZOOM, pinchSession.startZoom * (curDist / pinchSession.startDist)),
          );
          const nextPanX = curMid.x - canvasAnchorX * nextZoom;
          const nextPanY = curMid.y - canvasAnchorY * nextZoom;
          ctx.viewport.setTransform(nextZoom, nextPanX, nextPanY);
          return;
        }

        if (touchPts.size === 1 && enableOneFingerPan) {
          if (ctx.interaction.isTouchNodeGestureActive) {
            oneFingerLast = pt;
            return;
          }
          if (oneFingerLast) {
            ctx.viewport.panBy(pt.x - oneFingerLast.x, pt.y - oneFingerLast.y);
          }
          oneFingerLast = pt;
        }
      };

      const onTouchPointerUp = (e: PointerInputEvent): void => {
        if (e.pointerType !== 'touch') return;
        touchPts.delete(e.pointerId);
        if (touchPts.size < 2) {
          pinchSession = null;
        }
        if (touchPts.size === 1 && enableOneFingerPan) {
          oneFingerLast = Array.from(touchPts.values())[0] ?? null;
        } else {
          oneFingerLast = null;
        }
      };

      ctx.commands.register('zoomPan.touchPointerDown', onTouchPointerDown);
      ctx.commands.register('zoomPan.touchPointerMove', onTouchPointerMove);
      ctx.commands.register('zoomPan.touchPointerUp', onTouchPointerUp);

      if (options.target) {
        const target = options.target;
        let spaceHeld = false;
        let panning = false;
        let lastX = 0;
        let lastY = 0;

        const toTouchInput = (pe: PointerEvent): PointerInputEvent => {
          const sx =
            typeof pe.offsetX === 'number' && Number.isFinite(pe.offsetX)
              ? pe.offsetX
              : pe.clientX;
          const sy =
            typeof pe.offsetY === 'number' && Number.isFinite(pe.offsetY)
              ? pe.offsetY
              : pe.clientY;
          return {
            pointerId: pe.pointerId,
            pointerType: pe.pointerType,
            clientX: sx,
            clientY: sy,
            canvasPt: ctx.viewport.screenToCanvas({ x: sx, y: sy }),
            button: pe.button,
            buttons: pe.buttons,
            shiftKey: pe.shiftKey,
            ctrlKey: pe.ctrlKey,
            metaKey: pe.metaKey,
            altKey: pe.altKey,
          };
        };

        ctx.onDom(target, 'wheel', (ev) => {
          const we = ev as WheelEvent;
          we.preventDefault();
          const factor = Math.exp(-we.deltaY * wheelSensitivity);
          ctx.viewport.zoomBy(factor, { x: we.offsetX, y: we.offsetY });
        }, { passive: false });

        ctx.onDom(target, 'keydown', (ev) => {
          const ke = ev as KeyboardEvent;
          const t = ke.target as { tagName?: string; isContentEditable?: boolean } | null;
          if (
            t &&
            (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')
          ) {
            return;
          }
          if (ke.code === 'Space' && !spaceHeld) {
            spaceHeld = true;
            ctx.interaction.setCursor('grab');
          }
        });

        ctx.onDom(target, 'keyup', (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.code === 'Space') {
            spaceHeld = false;
            panning = false;
            ctx.interaction.setCursor('default');
          }
        });

        ctx.onDom(target, 'pointerdown', (ev) => {
          const pe = ev as PointerEvent;
          if (pe.pointerType === 'touch') {
            onTouchPointerDown(toTouchInput(pe));
            return;
          }
          if (spaceHeld || pe.button === 1) {
            panning = true;
            lastX = pe.clientX;
            lastY = pe.clientY;
            ctx.interaction.setCursor('grabbing');
          }
        });

        ctx.onDom(target, 'pointermove', (ev) => {
          const pe = ev as PointerEvent;
          if (pe.pointerType === 'touch') {
            onTouchPointerMove(toTouchInput(pe));
            return;
          }
          if (!panning) return;
          ctx.viewport.panBy(pe.clientX - lastX, pe.clientY - lastY);
          lastX = pe.clientX;
          lastY = pe.clientY;
        });

        ctx.onDom(target, 'pointerup', (ev) => {
          const pe = ev as PointerEvent;
          if (pe.pointerType === 'touch') {
            onTouchPointerUp(toTouchInput(pe));
            return;
          }
          if (!panning) return;
          panning = false;
          ctx.interaction.setCursor(spaceHeld ? 'grab' : 'default');
        });

        ctx.onDom(target, 'pointercancel', (ev) => {
          const pe = ev as PointerEvent;
          if (pe.pointerType === 'touch') {
            onTouchPointerUp(toTouchInput(pe));
          }
        });
      }
    },
  };
}
