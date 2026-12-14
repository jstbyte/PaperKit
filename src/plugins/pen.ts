import {
  createDefaultPathNode,
  type Paint,
  type PathNode,
  type StrokeStyle,
} from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import type { OverlayPrimitive } from '../core/render/types.ts';
import {
  fitCubicBeziers,
  simplifyPolylineRDP,
} from '../utils/bezier.ts';
import { dist, type Point2D } from '../utils/geo.ts';
import { computePathBounds, type PathCommand } from '../utils/path.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'pen.setMode': (mode: 'pen.bezier' | 'pen.freehand' | null) => void;
    'pen.setStyle': (style: {
      readonly stroke?: StrokeStyle | null;
      readonly fill?: Paint | null;
    }) => void;
    'pen.commit': () => PathNode | null;
    'pen.cancel': () => void;
  }
}

/** Options for `penPlugin`. */
export interface PenPluginOptions {
  readonly defaultStroke?: StrokeStyle | null;
  readonly defaultFill?: Paint | null;
  readonly closeSnapPx?: number;
  readonly freehandSimplifyPx?: number;
  readonly freehandFitErrorPx?: number;
}

interface BezierAnchor {
  readonly x: number;
  readonly y: number;
  inHandle?: Point2D;
  outHandle?: Point2D;
}

function buildCommandsFromAnchors(
  anchors: readonly BezierAnchor[],
  closed: boolean,
): PathCommand[] {
  if (anchors.length === 0) return [];
  const cmds: PathCommand[] = [{ kind: 'M', x: anchors[0].x, y: anchors[0].y }];

  const pushSeg = (a: BezierAnchor, b: BezierAnchor): void => {
    if (a.outHandle || b.inHandle) {
      const c1 = a.outHandle ?? { x: a.x, y: a.y };
      const c2 = b.inHandle ?? { x: b.x, y: b.y };
      cmds.push({
        kind: 'C',
        c1x: c1.x,
        c1y: c1.y,
        c2x: c2.x,
        c2y: c2.y,
        x: b.x,
        y: b.y,
      });
    } else {
      cmds.push({ kind: 'L', x: b.x, y: b.y });
    }
  };

  for (let i = 1; i < anchors.length; i++) {
    pushSeg(anchors[i - 1], anchors[i]);
  }
  if (closed && anchors.length >= 2) {
    pushSeg(anchors[anchors.length - 1], anchors[0]);
    cmds.push({ kind: 'Z' });
  }
  return cmds;
}

function normalizePathCommands(
  cmds: readonly PathCommand[],
  offsetX: number,
  offsetY: number,
): readonly PathCommand[] {
  return cmds.map((c): PathCommand => {
    switch (c.kind) {
      case 'M':
        return { kind: 'M', x: c.x - offsetX, y: c.y - offsetY };
      case 'L':
        return { kind: 'L', x: c.x - offsetX, y: c.y - offsetY };
      case 'Q':
        return {
          kind: 'Q',
          cx: c.cx - offsetX,
          cy: c.cy - offsetY,
          x: c.x - offsetX,
          y: c.y - offsetY,
        };
      case 'C':
        return {
          kind: 'C',
          c1x: c.c1x - offsetX,
          c1y: c.c1y - offsetY,
          c2x: c2Offset(c.c2x, offsetX),
          c2y: c2Offset(c.c2y, offsetY),
          x: c.x - offsetX,
          y: c.y - offsetY,
        };
      case 'Z':
        return c;
    }
  });
}

function c2Offset(v: number, off: number): number {
  return v - off;
}

/**
 * Dual-mode vector authoring plugin registering `'pen.bezier'` (anchor + cubic
 * handle pen) and `'pen.freehand'` (incremental polyline -> RDP + cubic fit).
 */
export function penPlugin(options: PenPluginOptions = {}): PluginDefinition {
  let stroke: StrokeStyle | null = options.defaultStroke ?? {
    color: '#111827',
    width: 4,
    cap: 'round',
    join: 'round',
  };
  let fill: Paint | null = options.defaultFill ?? null;
  const closeSnapPx = options.closeSnapPx ?? 10;
  const freehandSimplifyPx = options.freehandSimplifyPx ?? 1.5;
  const freehandFitErrorPx = options.freehandFitErrorPx ?? 2;

  return {
    id: 'paperkit.pen',
    setup(ctx) {
      let anchors: BezierAnchor[] = [];
      let draggingAnchorIdx: number | null = null;
      let hoverPt: Point2D | null = null;
      let freehandPts: Point2D[] = [];

      const commitCommands = (
        rawCmds: readonly PathCommand[],
        closed: boolean,
      ): PathNode | null => {
        if (rawCmds.length < 2) return null;
        const bounds = computePathBounds(rawCmds);
        const width = Math.max(1, bounds.width);
        const height = Math.max(1, bounds.height);
        const localCmds = normalizePathCommands(rawCmds, bounds.x, bounds.y);
        const node = createDefaultPathNode(localCmds, {
          x: bounds.x,
          y: bounds.y,
          width,
          height,
          viewBox: { width, height },
          closed,
          fill: closed ? fill : null,
          stroke,
        });
        ctx.doc.addNodes([node]);
        return node;
      };

      const resetDrafts = (): void => {
        anchors = [];
        draggingAnchorIdx = null;
        hoverPt = null;
        freehandPts = [];
        ctx.render.requestRender();
      };

      ctx.interaction.registerMode({
        id: 'pen.bezier',
        onEnter: () => {
          ctx.interaction.setCursor('crosshair');
        },
        onExit: () => {
          resetDrafts();
          ctx.interaction.setCursor('default');
        },
        onPointerDown: (e) => {
          const snapTol = closeSnapPx / Math.max(0.01, ctx.viewport.zoom);
          if (anchors.length >= 3 && dist(e.canvasPt, anchors[0]) <= snapTol) {
            const cmds = buildCommandsFromAnchors(anchors, true);
            commitCommands(cmds, true);
            resetDrafts();
            return true;
          }
          anchors.push({ x: e.canvasPt.x, y: e.canvasPt.y });
          draggingAnchorIdx = anchors.length - 1;
          hoverPt = e.canvasPt;
          ctx.render.requestRender();
          return true;
        },
        onPointerMove: (e) => {
          hoverPt = e.canvasPt;
          if (draggingAnchorIdx !== null) {
            const anchor = anchors[draggingAnchorIdx];
            const dragDist = dist(e.canvasPt, anchor);
            if (dragDist > 2 / Math.max(0.01, ctx.viewport.zoom)) {
              anchor.outHandle = e.canvasPt;
              anchor.inHandle = {
                x: 2 * anchor.x - e.canvasPt.x,
                y: 2 * anchor.y - e.canvasPt.y,
              };
            }
          }
          ctx.render.requestRender();
          return true;
        },
        onPointerUp: () => {
          draggingAnchorIdx = null;
          ctx.render.requestRender();
          return true;
        },
        onKeyDown: (e) => {
          if (e.key === 'Enter') {
            if (anchors.length >= 2) {
              commitCommands(buildCommandsFromAnchors(anchors, false), false);
            }
            resetDrafts();
            return true;
          }
          if (e.key === 'Backspace') {
            if (anchors.length > 0) {
              anchors.pop();
              ctx.render.requestRender();
            }
            return true;
          }
          if (e.key === 'Escape') {
            resetDrafts();
            ctx.interaction.activateMode(null);
            return true;
          }
          return false;
        },
      });

      ctx.interaction.registerMode({
        id: 'pen.freehand',
        onEnter: () => {
          ctx.interaction.setCursor('crosshair');
        },
        onExit: () => {
          resetDrafts();
          ctx.interaction.setCursor('default');
        },
        onPointerDown: (e) => {
          freehandPts = [e.canvasPt];
          ctx.render.requestRender();
          return true;
        },
        onPointerMove: (e) => {
          if (freehandPts.length === 0) return false;
          const last = freehandPts[freehandPts.length - 1];
          const minStep = 1.5 / Math.max(0.01, ctx.viewport.zoom);
          if (dist(last, e.canvasPt) >= minStep) {
            freehandPts.push(e.canvasPt);
            ctx.render.requestRender();
          }
          return true;
        },
        onPointerUp: (e) => {
          if (freehandPts.length === 0) return false;
          if (dist(freehandPts[freehandPts.length - 1], e.canvasPt) > 0.5) {
            freehandPts.push(e.canvasPt);
          }
          if (freehandPts.length >= 2) {
            const simplified = simplifyPolylineRDP(freehandPts, freehandSimplifyPx);
            const fitted = fitCubicBeziers(simplified, freehandFitErrorPx);
            commitCommands(fitted, false);
          }
          freehandPts = [];
          ctx.render.requestRender();
          return true;
        },
      });

      ctx.render.registerOverlay((_doc, vp, phase) => {
        if (phase !== 'after-nodes') return [];
        const zoom = Math.max(0.01, vp.zoom);
        const out: OverlayPrimitive[] = [];

        if (freehandPts.length >= 2) {
          out.push({
            kind: 'polyline',
            space: 'canvas',
            points: freehandPts,
            stroke: stroke?.color ?? '#111827',
            strokeWidth: stroke?.width ?? 4,
          });
        }

        if (anchors.length > 0) {
          const cmds = buildCommandsFromAnchors(anchors, false);
          if (cmds.length >= 2) {
            out.push({
              kind: 'path',
              space: 'canvas',
              commands: cmds,
              stroke: stroke?.color ?? '#111827',
              strokeWidth: stroke?.width ?? 4,
            });
          }
          const last = anchors[anchors.length - 1];
          if (hoverPt) {
            out.push({
              kind: 'line',
              space: 'canvas',
              x1: last.x,
              y1: last.y,
              x2: hoverPt.x,
              y2: hoverPt.y,
              stroke: '#2563eb',
              strokeWidth: 1.5 / zoom,
              dash: [4 / zoom, 4 / zoom],
            });
          }
          const r = 4 / zoom;
          for (const a of anchors) {
            if (a.inHandle) {
              out.push({
                kind: 'line',
                space: 'canvas',
                x1: a.x,
                y1: a.y,
                x2: a.inHandle.x,
                y2: a.inHandle.y,
                stroke: '#2563eb',
                strokeWidth: 1 / zoom,
              });
              out.push({
                kind: 'circle',
                space: 'canvas',
                cx: a.inHandle.x,
                cy: a.inHandle.y,
                radius: r * 0.75,
                fill: '#ffffff',
                stroke: '#2563eb',
                strokeWidth: 1 / zoom,
              });
            }
            if (a.outHandle) {
              out.push({
                kind: 'line',
                space: 'canvas',
                x1: a.x,
                y1: a.y,
                x2: a.outHandle.x,
                y2: a.outHandle.y,
                stroke: '#2563eb',
                strokeWidth: 1 / zoom,
              });
              out.push({
                kind: 'circle',
                space: 'canvas',
                cx: a.outHandle.x,
                cy: a.outHandle.y,
                radius: r * 0.75,
                fill: '#ffffff',
                stroke: '#2563eb',
                strokeWidth: 1 / zoom,
              });
            }
            out.push({
              kind: 'circle',
              space: 'canvas',
              cx: a.x,
              cy: a.y,
              radius: r,
              fill: '#ffffff',
              stroke: '#2563eb',
              strokeWidth: 1.5 / zoom,
            });
          }
        }

        return out;
      });

      ctx.commands.register('pen.setMode', (mode) => {
        ctx.interaction.activateMode(mode);
      });
      ctx.commands.register('pen.setStyle', (style) => {
        if (style.stroke !== undefined) stroke = style.stroke;
        if (style.fill !== undefined) fill = style.fill;
      });
      ctx.commands.register('pen.commit', () => {
        const node =
          anchors.length >= 2
            ? commitCommands(buildCommandsFromAnchors(anchors, false), false)
            : null;
        resetDrafts();
        return node;
      });
      ctx.commands.register('pen.cancel', () => {
        resetDrafts();
        ctx.interaction.activateMode(null);
      });
    },
  };
}
