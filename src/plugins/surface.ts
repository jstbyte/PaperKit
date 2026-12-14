import type { PageSurface } from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { OverlayPrimitive } from '../core/render/types.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'surface.setMode': (mode: 'paged' | 'infinite') => void;
    'surface.addPage': (overrides?: Partial<PageSurface>) => PageSurface;
    'surface.setActivePage': (pageId: string | null) => void;
  }
}

/** Options for `surfacePlugin`. */
export interface SurfacePluginOptions {
  readonly shadowColor?: string;
  readonly borderColor?: string;
  readonly marginColor?: string;
  readonly bleedColor?: string;
  readonly showMargin?: boolean;
  readonly showBleed?: boolean;
}

/**
 * Renders page sheets, drop shadows, bleed lines, and margin guides as
 * backend-agnostic `before-nodes` `OverlayPrimitive`s when in `'paged'` mode.
 */
export function surfacePlugin(
  options: SurfacePluginOptions = {},
): PluginDefinition {
  const shadowColor = options.shadowColor ?? 'rgba(15, 23, 42, 0.14)';
  const borderColor = options.borderColor ?? '#cbd5e1';
  const marginColor = options.marginColor ?? 'rgba(37, 99, 235, 0.45)';
  const bleedColor = options.bleedColor ?? 'rgba(239, 68, 68, 0.5)';
  const showMargin = options.showMargin ?? true;
  const showBleed = options.showBleed ?? true;

  return {
    id: 'paperkit.surface',
    setup(ctx) {
      ctx.commands.register('surface.setMode', (mode) => ctx.doc.setSurfaceMode(mode));
      ctx.commands.register('surface.addPage', (overrides) => ctx.doc.addPage(overrides));
      ctx.commands.register('surface.setActivePage', (pageId) =>
        ctx.doc.setActivePage(pageId),
      );

      ctx.render.registerOverlay((doc, viewport, phase) => {
        if (phase !== 'before-nodes' || doc.surfaceMode !== 'paged' || doc.pages.length === 0) {
          return [];
        }
        const zoom = Math.max(0.01, viewport.zoom);
        const shadowOffset = 6 / zoom;
        const strokeW = 1 / zoom;
        const dash = [6 / zoom, 4 / zoom];
        const out: OverlayPrimitive[] = [];

        for (const page of doc.pages) {
          out.push({
            kind: 'rect',
            space: 'canvas',
            rect: {
              x: page.x + shadowOffset,
              y: page.y + shadowOffset,
              width: page.width,
              height: page.height,
            },
            fill: shadowColor,
          });
          out.push({
            kind: 'rect',
            space: 'canvas',
            rect: {
              x: page.x,
              y: page.y,
              width: page.width,
              height: page.height,
            },
            fill: page.backgroundColor ?? '#ffffff',
            stroke: borderColor,
            strokeWidth: strokeW,
          });
          if (showBleed && page.bleed && page.bleed > 0) {
            out.push({
              kind: 'rect',
              space: 'canvas',
              rect: {
                x: page.x - page.bleed,
                y: page.y - page.bleed,
                width: page.width + page.bleed * 2,
                height: page.height + page.bleed * 2,
              },
              stroke: bleedColor,
              strokeWidth: strokeW,
              dash,
            });
          }
          if (showMargin && page.margin > 0) {
            const innerW = Math.max(0, page.width - page.margin * 2);
            const innerH = Math.max(0, page.height - page.margin * 2);
            if (innerW > 0 && innerH > 0) {
              out.push({
                kind: 'rect',
                space: 'canvas',
                rect: {
                  x: page.x + page.margin,
                  y: page.y + page.margin,
                  width: innerW,
                  height: innerH,
                },
                stroke: marginColor,
                strokeWidth: strokeW,
                dash,
              });
            }
          }
        }
        return out;
      });
    },
  };
}
