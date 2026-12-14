import { describe, expect, it } from 'vitest';
import {
  cubicBounds,
  evalCubic,
  evalQuadratic,
  fitCubicBeziers,
  flattenCubic,
  simplifyPolylineRDP,
  splitCubic,
} from '../../src/utils/bezier.ts';
import {
  computePathBounds,
  distanceToPathStroke,
  isPointInPath,
  parseSvgPath,
  scalePathCommands,
  serializeSvgPath,
} from '../../src/utils/path.ts';
import {
  getCachedNodeMesh,
  tessellateFill,
  tessellateStroke,
} from '../../src/utils/tessellate.ts';
import type { Point2D } from '../../src/utils/geo.ts';

describe('bezier', () => {
  it('evaluates quadratic and cubic curves and splits cubics accurately', () => {
    const qMid = evalQuadratic({ x: 0, y: 0 }, { x: 50, y: 100 }, { x: 100, y: 0 }, 0.5);
    expect(qMid.x).toBeCloseTo(50, 6);
    expect(qMid.y).toBeCloseTo(50, 6);

    const p0 = { x: 0, y: 0 };
    const p1 = { x: 0, y: 100 };
    const p2 = { x: 100, y: 100 };
    const p3 = { x: 100, y: 0 };
    const mid = evalCubic(p0, p1, p2, p3, 0.5);
    expect(mid.x).toBeCloseTo(50, 6);
    expect(mid.y).toBeCloseTo(75, 6);

    const [left, right] = splitCubic(p0, p1, p2, p3, 0.5);
    expect(left[3].x).toBeCloseTo(mid.x, 6);
    expect(left[3].y).toBeCloseTo(mid.y, 6);
    expect(right[0].x).toBeCloseTo(mid.x, 6);
    expect(right[0].y).toBeCloseTo(mid.y, 6);

    const bounds = cubicBounds(p0, p1, p2, p3);
    expect(bounds.x).toBeCloseTo(0, 5);
    expect(bounds.y).toBeCloseTo(0, 5);
    expect(bounds.width).toBeCloseTo(100, 5);
    expect(bounds.height).toBeCloseTo(75, 5);

    const flat = flattenCubic(p0, p1, p2, p3, 0.5);
    expect(flat.length).toBeGreaterThan(4);
    expect(flat[0]).toEqual(p0);
    expect(flat[flat.length - 1]).toEqual(p3);
  });

  it('simplifies polylines with RDP and fits smooth cubic Beziers within error threshold', () => {
    const pts: Point2D[] = [];
    for (let i = 0; i <= 50; i++) {
      const t = (i / 50) * Math.PI;
      pts.push({ x: Math.cos(t) * 100, y: Math.sin(t) * 100 });
    }
    const simplified = simplifyPolylineRDP(pts, 1);
    expect(simplified.length).toBeLessThan(pts.length);

    const fitted = fitCubicBeziers(pts, 2);
    expect(fitted[0]?.kind).toBe('M');
    const cubicCount = fitted.filter((c) => c.kind === 'C').length;
    expect(cubicCount).toBeGreaterThanOrEqual(1);
    expect(cubicCount).toBeLessThan(12);

    // Verify fitted curve stays within errorThreshold of original arc
    for (const orig of pts) {
      expect(distanceToPathStroke(orig, fitted, false)).toBeLessThanOrEqual(2);
    }
  });
});

describe('path', () => {
  it('parses, serializes, scales, flattens, and computes bounds for SVG paths', () => {
    const d = 'M 0 0 L 100 0 C 100 50 50 100 0 100 Z';
    const cmds = parseSvgPath(d);
    expect(cmds).toHaveLength(4);
    expect(serializeSvgPath(cmds)).toBe(d);

    const bounds = computePathBounds(cmds);
    expect(bounds.x).toBeCloseTo(0, 4);
    expect(bounds.y).toBeCloseTo(0, 4);
    expect(bounds.width).toBeCloseTo(100, 4);
    expect(bounds.height).toBeCloseTo(100, 4);

    const scaled = scalePathCommands(cmds, 2, 0.5);
    const scaledBounds = computePathBounds(scaled);
    expect(scaledBounds.width).toBeCloseTo(200, 4);
    expect(scaledBounds.height).toBeCloseTo(50, 4);
  });

  it('distinguishes evenodd holes vs nonzero winding and measures stroke distance', () => {
    // Two concentric clockwise squares (same winding)
    const concentric = parseSvgPath(
      'M 0 0 L 100 0 L 100 100 L 0 100 Z M 25 25 L 75 25 L 75 75 L 25 75 Z',
    );
    expect(isPointInPath({ x: 50, y: 50 }, concentric, 'evenodd')).toBe(false);
    expect(isPointInPath({ x: 50, y: 50 }, concentric, 'nonzero')).toBe(true);
    expect(isPointInPath({ x: 10, y: 10 }, concentric, 'evenodd')).toBe(true);

    const openLine = parseSvgPath('M 0 0 L 100 0');
    expect(distanceToPathStroke({ x: 50, y: 5 }, openLine, false)).toBeCloseTo(5, 5);
    expect(distanceToPathStroke({ x: 50, y: 5 }, parseSvgPath('M 0 0 L 100 0 L 100 100'), true)).toBeCloseTo(5, 5);
  });
});

describe('tessellate', () => {
  it('tessellates concave polygons and polygons with holes cleanly', () => {
    const concave: Point2D[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 50, y: 40 },
      { x: 0, y: 100 },
    ];
    const concaveMesh = tessellateFill([concave], 'nonzero');
    expect(concaveMesh.indices.length).toBeGreaterThan(0);
    expect(concaveMesh.indices.length % 3).toBe(0);

    const outer: Point2D[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const hole: Point2D[] = [
      { x: 25, y: 25 },
      { x: 75, y: 25 },
      { x: 75, y: 75 },
      { x: 25, y: 75 },
    ];
    const holeMesh = tessellateFill([outer, hole], 'evenodd');
    expect(holeMesh.indices.length).toBeGreaterThanOrEqual(24); // 8 triangles for frame
    expect(holeMesh.indices.length % 3).toBe(0);
  });

  it('safely returns empty mesh for empty, collinear, or zero-area degenerate inputs (Review Focus #1)', () => {
    expect(tessellateFill([], 'nonzero').indices.length).toBe(0);
    expect(tessellateFill([[{ x: 0, y: 0 }, { x: 10, y: 0 }]], 'nonzero').indices.length).toBe(0);
    const collinear: Point2D[] = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 0 },
    ];
    const degenerate = tessellateFill([collinear], 'nonzero');
    expect(degenerate.indices.length).toBe(0);
    for (const v of degenerate.vertices) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it('tessellates strokes with caps, joins, dashes, and guards degenerate widths/points', () => {
    const poly: Point2D[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    for (const cap of ['butt', 'round', 'square'] as const) {
      for (const join of ['miter', 'round', 'bevel'] as const) {
        const mesh = tessellateStroke([poly], false, {
          width: 10,
          cap,
          join,
          miterLimit: 4,
        });
        expect(mesh.indices.length).toBeGreaterThan(0);
        expect(mesh.indices.length % 3).toBe(0);
        for (const v of mesh.vertices) {
          expect(Number.isFinite(v)).toBe(true);
        }
      }
    }

    const dashed = tessellateStroke([[{ x: 0, y: 0 }, { x: 100, y: 0 }]], false, {
      width: 6,
      dashArray: [10, 10],
      dashOffset: 0,
    });
    expect(dashed.indices.length).toBeGreaterThan(0);

    expect(tessellateStroke([poly], false, { width: 0 }).indices.length).toBe(0);
    expect(tessellateStroke([[{ x: 5, y: 5 }, { x: 5, y: 5 }]], false, { width: 10 }).indices.length).toBe(0);
  });

  it('caches tessellated node meshes in WeakMap across position/rotation clones', () => {
    const commands = parseSvgPath('M 0 0 L 100 0 L 100 100 L 0 100 Z');
    const nodeA = {
      kind: 'path' as const,
      x: 10,
      y: 20,
      width: 100,
      height: 100,
      viewBox: { width: 100, height: 100 },
      commands,
      closed: true,
      fillRule: 'nonzero' as const,
      fill: { kind: 'solid' as const, color: '#ff0000' },
      stroke: { color: '#000000', width: 4 },
    };
    const nodeMoved = { ...nodeA, x: 250, y: 400 };
    const mesh1 = getCachedNodeMesh(nodeA);
    const mesh2 = getCachedNodeMesh(nodeMoved);
    expect(mesh2).toBe(mesh1);
    expect(mesh1.fill.indices.length).toBeGreaterThan(0);
    expect(mesh1.stroke.indices.length).toBeGreaterThan(0);
  });
});
