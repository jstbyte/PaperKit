import {
  computeNodesBounds,
  getInteractiveSelectedNodes,
  isInteractiveNode,
  type SceneNode,
} from '../core/document/types.ts';
import { getCachedNodeAabb } from '../core/input/hit-test.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { Rect2D } from '../utils/geo.ts';

/** Supported alignment axes/edges for `node.align`. */
export type AlignTarget =
  | 'left'
  | 'centerX'
  | 'right'
  | 'top'
  | 'centerY'
  | 'bottom'
  | 'center';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'node.align': (target: AlignTarget, ids?: readonly string[]) => void;
  }
}

/**
 * Aligns selected nodes within the active page's margin box (single-node in paged mode)
 * or relative to the selection union bounding box (multi-node or infinite mode).
 */
export function alignPlugin(): PluginDefinition {
  return {
    id: 'paperkit.align',
    setup(ctx) {
      ctx.commands.register('node.align', (target, explicitIds) => {
        const doc = ctx.doc.state$.get();
        const targets: readonly SceneNode[] = explicitIds
          ? doc.nodes.filter((n) => explicitIds.includes(n.id) && isInteractiveNode(n))
          : getInteractiveSelectedNodes(doc);
        if (targets.length === 0) return;

        let container: Rect2D | null = null;
        if (targets.length === 1 && doc.surfaceMode === 'paged') {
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

        const targetIds = targets.map((n) => n.id);
        ctx.doc.updateNodes(targetIds, (node) => {
          const aabb = getCachedNodeAabb(node);
          let dx = 0;
          let dy = 0;

          if (target === 'left') {
            dx = container.x - aabb.x;
          } else if (target === 'right') {
            dx = container.x + container.width - (aabb.x + aabb.width);
          } else if (target === 'centerX' || target === 'center') {
            dx =
              container.x +
              container.width / 2 -
              (aabb.x + aabb.width / 2);
          }

          if (target === 'top') {
            dy = container.y - aabb.y;
          } else if (target === 'bottom') {
            dy = container.y + container.height - (aabb.y + aabb.height);
          } else if (target === 'centerY' || target === 'center') {
            dy =
              container.y +
              container.height / 2 -
              (aabb.y + aabb.height / 2);
          }

          if (dx === 0 && dy === 0) return node;
          return { ...node, x: node.x + dx, y: node.y + dy };
        });
      });
    },
  };
}
