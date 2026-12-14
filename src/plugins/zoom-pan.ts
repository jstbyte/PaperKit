import type { PluginDefinition } from '../core/plugins/types.ts';
import { computeNodesBounds } from '../core/document/types.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'zoom.in': () => void;
    'zoom.out': () => void;
    'view.fit': (pageId?: string) => void;
  }
}

/** Options for `zoomPanPlugin`. */
export interface ZoomPanPluginOptions {
  readonly target?: EventTarget;
  readonly zoomStep?: number;
  readonly wheelSensitivity?: number;
  readonly fitPaddingPx?: number;
}

/**
 * Registers zoom/fit commands and optional DOM wheel zoom + Space-drag pan listeners.
 */
export function zoomPanPlugin(
  options: ZoomPanPluginOptions = {},
): PluginDefinition {
  const zoomStep = options.zoomStep ?? 1.2;
  const wheelSensitivity = options.wheelSensitivity ?? 0.0015;
  const fitPaddingPx = options.fitPaddingPx ?? 32;

  return {
    id: 'paperkit.zoom-pan',
    setup(ctx) {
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

      if (options.target) {
        const target = options.target;
        let spaceHeld = false;
        let panning = false;
        let lastX = 0;
        let lastY = 0;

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
          if (spaceHeld || pe.button === 1) {
            panning = true;
            lastX = pe.clientX;
            lastY = pe.clientY;
            ctx.interaction.setCursor('grabbing');
          }
        });

        ctx.onDom(target, 'pointermove', (ev) => {
          if (!panning) return;
          const pe = ev as PointerEvent;
          ctx.viewport.panBy(pe.clientX - lastX, pe.clientY - lastY);
          lastX = pe.clientX;
          lastY = pe.clientY;
        });

        ctx.onDom(target, 'pointerup', () => {
          if (!panning) return;
          panning = false;
          ctx.interaction.setCursor(spaceHeld ? 'grab' : 'default');
        });
      }
    },
  };
}
