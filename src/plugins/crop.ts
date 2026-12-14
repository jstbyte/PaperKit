import type { CropRect, ImageNode } from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import { computeHomography, type Point2D } from '../utils/geo.ts';

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'edit.setCrop': (nodeId: string, crop: CropRect) => void;
    'edit.warpPerspective': (
      nodeId: string,
      dstCorners: readonly [Point2D, Point2D, Point2D, Point2D],
    ) => void;
  }
}

const UNIT_CORNERS: readonly [Point2D, Point2D, Point2D, Point2D] = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

function sanitizeFinite(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

/** Registers normalized image crop and perspective homography warp commands. */
export function cropPlugin(): PluginDefinition {
  return {
    id: 'paperkit.crop',
    setup(ctx) {
      ctx.commands.register('edit.setCrop', (nodeId, crop) => {
        const x = sanitizeFinite(crop.x, 0);
        const y = sanitizeFinite(crop.y, 0);
        const width = Math.max(0.001, sanitizeFinite(crop.width, 1));
        const height = Math.max(0.001, sanitizeFinite(crop.height, 1));
        ctx.doc.updateNode(nodeId, (n) => {
          if (n.kind !== 'image') return n;
          return {
            ...(n as ImageNode),
            crop: { x, y, width, height },
          };
        });
      });

      ctx.commands.register('edit.warpPerspective', (nodeId, dstCorners) => {
        const invH = computeHomography(dstCorners, UNIT_CORNERS);
        ctx.doc.updateNode(nodeId, (n) => {
          if (n.kind !== 'image') return n;
          return {
            ...(n as ImageNode),
            homography: invH,
          };
        });
      });
    },
  };
}
