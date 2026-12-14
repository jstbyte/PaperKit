import {
  createDefaultShapeNode,
  type Paint,
  type ShapeKind,
  type ShapeNode,
  type StrokeStyle,
} from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { Point2D, Rect2D } from '../utils/geo.ts';

/** Options for `shapes.create`. */
export interface CreateShapeOptions {
  readonly shape: ShapeKind;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fill?: Paint | null;
  readonly stroke?: StrokeStyle | null;
  readonly cornerRadius?: number;
  readonly sides?: number;
}

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'shapes.create': (options: CreateShapeOptions) => ShapeNode;
    'shapes.setDrawShape': (shape: ShapeKind) => void;
  }
}

/**
 * Registers `shapes.create` command and interactive `'shapes.draw'` mode
 * supporting `rect`, `ellipse`, `polygon`, and `line` with `Shift` 1:1 constraint.
 */
export function shapesPlugin(): PluginDefinition {
  return {
    id: 'paperkit.shapes',
    setup(ctx) {
      let currentShape: ShapeKind = 'rect';
      let startPt: Point2D | null = null;
      let previewRect: Rect2D | null = null;

      ctx.commands.register('shapes.create', (opts) => {
        const node = createDefaultShapeNode(opts.shape, {
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: Math.max(1, opts.width ?? 160),
          height: Math.max(1, opts.height ?? 160),
          fill: opts.fill,
          stroke: opts.stroke,
          cornerRadius: opts.cornerRadius,
          sides: opts.sides,
        });
        ctx.doc.addNodes([node]);
        return node;
      });

      ctx.commands.register('shapes.setDrawShape', (shape) => {
        currentShape = shape;
        ctx.interaction.activateMode('shapes.draw');
      });

      ctx.interaction.registerMode({
        id: 'shapes.draw',
        onEnter: () => ctx.interaction.setCursor('crosshair'),
        onExit: () => {
          startPt = null;
          previewRect = null;
          ctx.interaction.setCursor('default');
          ctx.render.requestRender();
        },
        onPointerDown: (e) => {
          startPt = e.canvasPt;
          previewRect = { x: e.canvasPt.x, y: e.canvasPt.y, width: 1, height: 1 };
          ctx.render.requestRender();
          return true;
        },
        onPointerMove: (e) => {
          if (!startPt) return false;
          let dx = e.canvasPt.x - startPt.x;
          let dy = e.canvasPt.y - startPt.y;
          if (e.shiftKey) {
            const side = Math.max(Math.abs(dx), Math.abs(dy));
            dx = Math.sign(dx || 1) * side;
            dy = Math.sign(dy || 1) * side;
          }
          previewRect = {
            x: dx >= 0 ? startPt.x : startPt.x + dx,
            y: dy >= 0 ? startPt.y : startPt.y + dy,
            width: Math.max(1, Math.abs(dx)),
            height: Math.max(1, Math.abs(dy)),
          };
          ctx.render.requestRender();
          return true;
        },
        onPointerUp: () => {
          if (!previewRect) return false;
          const node = createDefaultShapeNode(currentShape, {
            x: previewRect.x,
            y: previewRect.y,
            width: previewRect.width,
            height: previewRect.height,
          });
          ctx.doc.addNodes([node]);
          startPt = null;
          previewRect = null;
          ctx.interaction.activateMode(null);
          return true;
        },
      });

      ctx.render.registerOverlay((_doc, vp, phase) => {
        if (phase !== 'after-nodes' || !previewRect) return [];
        return [
          {
            kind: 'rect',
            space: 'canvas',
            rect: previewRect,
            fill: 'rgba(59, 130, 246, 0.25)',
            stroke: '#2563eb',
            strokeWidth: 1.5 / Math.max(0.01, vp.zoom),
          },
        ];
      });
    },
  };
}
