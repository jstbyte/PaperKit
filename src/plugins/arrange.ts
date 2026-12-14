import {
  computeNodesBounds,
  getInteractiveSelectedNodes,
  isInteractiveNode,
  type SceneNode,
} from '../core/document/types.ts';
import { getCachedNodeAabb } from '../core/input/hit-test.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { Rect2D } from '../utils/geo.ts';
import { packRects, type PackAlignment } from '../utils/packer.ts';

/** Options for `layout.arrange`. */
export interface ArrangeOptions {
  readonly alignment?: PackAlignment;
  readonly gap?: number;
  readonly padding?: number;
  readonly ids?: readonly string[];
}

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'layout.arrange': (options?: ArrangeOptions) => void;
  }
}

/** Shelf-packs selected or page nodes neatly without overlap via `packRects`. */
export function arrangePlugin(): PluginDefinition {
  return {
    id: 'paperkit.arrange',
    setup(ctx) {
      ctx.commands.register('layout.arrange', (options = {}) => {
        const doc = ctx.doc.state$.get();
        let targets: readonly SceneNode[];
        if (options.ids) {
          const idSet = new Set(options.ids);
          targets = doc.nodes.filter((n) => idSet.has(n.id) && isInteractiveNode(n));
        } else {
          const selected = getInteractiveSelectedNodes(doc);
          targets =
            selected.length > 0 ? selected : doc.nodes.filter(isInteractiveNode);
        }
        if (targets.length === 0) return;

        let container: Rect2D | null = null;
        if (doc.surfaceMode === 'paged') {
          const page =
            doc.pages.find((p) => p.id === doc.activePageId) ?? doc.pages[0];
          if (page) {
            const m = Math.max(0, page.margin);
            const innerW = Math.max(0, page.width - m * 2);
            const innerH = Math.max(0, page.height - m * 2);
            container =
              innerW > 0 && innerH > 0
                ? { x: page.x + m, y: page.y + m, width: innerW, height: innerH }
                : { x: page.x, y: page.y, width: page.width, height: page.height };
          }
        }
        if (!container) {
          container = computeNodesBounds(targets);
        }
        if (!container) return;

        const aabbs = targets.map((n) => getCachedNodeAabb(n));
        const packed = packRects(container, aabbs, {
          alignment: options.alignment ?? 'left',
          gap: options.gap ?? 16,
          padding: options.padding ?? 0,
        });

        const posById = new Map<string, { readonly dx: number; readonly dy: number }>();
        for (let i = 0; i < targets.length; i++) {
          posById.set(targets[i].id, {
            dx: packed[i].x - aabbs[i].x,
            dy: packed[i].y - aabbs[i].y,
          });
        }

        ctx.doc.updateNodes(
          targets.map((n) => n.id),
          (node) => {
            const delta = posById.get(node.id);
            if (!delta || (delta.dx === 0 && delta.dy === 0)) return node;
            return { ...node, x: node.x + delta.dx, y: node.y + delta.dy };
          },
        );
      });
    },
  };
}
