import type { CropRect, ImageNode } from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import { computeHomography, type Point2D } from '../utils/geo.ts';

declare module '../core/plugins/types.ts' {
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

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

/** Registers normalized image crop and perspective homography warp commands. */
export function cropPlugin(): PluginDefinition {
  return {
    id: 'paperkit.crop',
    setup(ctx) {
      ctx.commands.register('edit.setCrop', (nodeId, crop) => {
        const x = clamp01(crop.x);
        const y = clamp01(crop.y);
        const width = Math.min(1 - x, Math.max(0.001, crop.width));
        const height = Math.min(1 - y, Math.max(0.001, crop.height));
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
