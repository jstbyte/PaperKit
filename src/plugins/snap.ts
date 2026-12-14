import type { DocumentState } from '../core/document/types.ts';
import { getCachedNodeAabb } from '../core/input/hit-test.ts';
import type { SnapResult } from '../core/input/interaction-host.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { OverlayPrimitive } from '../core/render/types.ts';
import type { Rect2D } from '../utils/geo.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'snap.getEnabled': () => boolean;
    'snap.setEnabled': (enabled: boolean) => void;
    'snap.snapPosition': (
      bounds: Rect2D,
      excludeIds?: readonly string[],
    ) => SnapResult;
    'snap.clearGuides': () => void;
  }
}

/** Options for `snapPlugin`. */
export interface SnapPluginOptions {
  readonly enabled?: boolean;
  readonly thresholdPx?: number;
  readonly guideColor?: string;
}

/**
 * Registers a `SnapProvider` snapping dragged bounds to active page edges,
 * margins, centers, and sibling nodes, emitting guide `OverlayPrimitive`s.
 */
export function snapPlugin(options: SnapPluginOptions = {}): PluginDefinition {
  let enabled = options.enabled ?? true;
  const thresholdPx = options.thresholdPx ?? 8;
  const guideColor = options.guideColor ?? '#ec4899';
  let activeGuides: OverlayPrimitive[] = [];

  return {
    id: 'paperkit.snap',
    setup(ctx) {
      const computeSnap = (
        moving: Rect2D,
        doc: DocumentState,
        excludeIds: ReadonlySet<string>,
      ): SnapResult => {
        if (!enabled) {
          activeGuides = [];
          return { dx: 0, dy: 0, guides: [] };
        }

        const tol = thresholdPx / Math.max(0.01, ctx.viewport.zoom);
        const xTargets: number[] = [];
        const yTargets: number[] = [];

        if (doc.surfaceMode === 'paged') {
          const page =
            doc.pages.find((p) => p.id === doc.activePageId) ?? doc.pages[0];
          if (page) {
            xTargets.push(page.x, page.x + page.width / 2, page.x + page.width);
            yTargets.push(page.y, page.y + page.height / 2, page.y + page.height);
            if (page.margin > 0) {
              xTargets.push(page.x + page.margin, page.x + page.width - page.margin);
              yTargets.push(page.y + page.margin, page.y + page.height - page.margin);
            }
          }
        }

        for (const n of doc.nodes) {
          if (!n.visible || excludeIds.has(n.id)) continue;
          const b = getCachedNodeAabb(n);
          xTargets.push(b.x, b.x + b.width / 2, b.x + b.width);
          yTargets.push(b.y, b.y + b.height / 2, b.y + b.height);
        }

        const movingXs = [
          moving.x,
          moving.x + moving.width / 2,
          moving.x + moving.width,
        ];
        const movingYs = [
          moving.y,
          moving.y + moving.height / 2,
          moving.y + moving.height,
        ];

        let bestDx = 0;
        let bestAbsDx = tol + 1e-6;
        let snapLineX: number | null = null;
        for (const mx of movingXs) {
          for (const tx of xTargets) {
            const diff = tx - mx;
            if (Math.abs(diff) < bestAbsDx) {
              bestAbsDx = Math.abs(diff);
              bestDx = diff;
              snapLineX = tx;
            }
          }
        }

        let bestDy = 0;
        let bestAbsDy = tol + 1e-6;
        let snapLineY: number | null = null;
        for (const my of movingYs) {
          for (const ty of yTargets) {
            const diff = ty - my;
            if (Math.abs(diff) < bestAbsDy) {
              bestAbsDy = Math.abs(diff);
              bestDy = diff;
              snapLineY = ty;
            }
          }
        }

        const guides: OverlayPrimitive[] = [];
        const strokeWidth = 1 / Math.max(0.01, ctx.viewport.zoom);
        const span = 10000;
        if (snapLineX !== null) {
          guides.push({
            kind: 'line',
            space: 'canvas',
            x1: snapLineX,
            y1: -span,
            x2: snapLineX,
            y2: span,
            stroke: guideColor,
            strokeWidth,
          });
        } else {
          bestDx = 0;
        }
        if (snapLineY !== null) {
          guides.push({
            kind: 'line',
            space: 'canvas',
            x1: -span,
            y1: snapLineY,
            x2: span,
            y2: snapLineY,
            stroke: guideColor,
            strokeWidth,
          });
        } else {
          bestDy = 0;
        }

        activeGuides = guides;
        ctx.render.requestRender();
        return { dx: bestDx, dy: bestDy, guides };
      };

      ctx.interaction.registerSnapProvider(computeSnap);
      ctx.render.registerOverlay((_doc, _vp, phase) =>
        phase === 'after-nodes' ? activeGuides : [],
      );

      ctx.commands.register('snap.getEnabled', () => enabled);
      ctx.commands.register('snap.setEnabled', (next) => {
        enabled = next;
        if (!enabled) {
          activeGuides = [];
          ctx.render.requestRender();
        }
      });
      ctx.commands.register('snap.snapPosition', (bounds, excludeIds = []) =>
        computeSnap(bounds, ctx.doc.state$.get(), new Set(excludeIds)),
      );
      ctx.commands.register('snap.clearGuides', () => {
        if (activeGuides.length === 0) return;
        activeGuides = [];
        ctx.render.requestRender();
      });
    },
  };
}
