import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DPI,
  MAX_DPI,
  MIN_DPI,
  clampDpi,
  fromPx,
  mmToPt,
  ptToMm,
  ptToPx,
  pxToPt,
  toPx,
} from '../../src/utils/units.ts';
import {
  applyHomography,
  computeHomography,
  computeRotatedRectAabb,
  computeUnionBounds,
  dist,
  dot,
  fitContain,
  snapAngle,
} from '../../src/utils/geo.ts';
import {
  IDENTITY_MAT2D,
  composeNodeMatrix,
  decomposeMat2D,
  invertMat2D,
  multiplyMat2D,
  transformPoint,
} from '../../src/utils/matrix.ts';
import { colorToFloat4, parseColor } from '../../src/utils/color.ts';
import { packRects } from '../../src/utils/packer.ts';

describe('units', () => {
  it('clamps DPI safely and falls back to DEFAULT_DPI on non-finite input', () => {
    expect(clampDpi(Number.NaN)).toBe(DEFAULT_DPI);
    expect(clampDpi(Number.POSITIVE_INFINITY)).toBe(DEFAULT_DPI);
    expect(clampDpi(10)).toBe(MIN_DPI);
    expect(clampDpi(2000)).toBe(MAX_DPI);
    expect(clampDpi(600)).toBe(600);
  });

  it('converts mm/cm/in/pt/px to canonical px and back', () => {
    expect(toPx(210, 'mm', 300)).toBeCloseTo(2480.315, 3);
    expect(fromPx(2480.31496, 'mm', 300)).toBeCloseTo(210, 3);
    expect(toPx(2.54, 'cm', 300)).toBeCloseTo(300, 6);
    expect(fromPx(300, 'cm', 300)).toBeCloseTo(2.54, 6);
    expect(toPx(2, 'in', 150)).toBe(300);
    expect(fromPx(300, 'in', 150)).toBe(2);
    expect(toPx(42, 'px', 600)).toBe(42);
    expect(fromPx(42, 'px', 600)).toBe(42);
    expect(pxToPt(toPx(72, 'pt', 300), 300)).toBeCloseTo(72, 6);
    expect(ptToPx(72, 300)).toBeCloseTo(300, 6);
    expect(ptToMm(mmToPt(25.4))).toBeCloseTo(25.4, 6);
  });
});

describe('geo', () => {
  it('computes dot, dist, fitContain, snapAngle, rotated AABB, and union bounds', () => {
    expect(dot({ x: 2, y: 3 }, { x: 4, y: -1 })).toBe(5);
    expect(dist({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(fitContain({ width: 200, height: 100 }, { width: 100, height: 100 })).toEqual({
      x: 0,
      y: 25,
      width: 100,
      height: 50,
    });
    expect(snapAngle(44, 45, 5)).toBe(45);
    expect(snapAngle(30, 45, 5)).toBe(30);

    const aabb = computeRotatedRectAabb({ x: 0, y: 0, width: 100, height: 50 }, 90);
    expect(aabb.x).toBeCloseTo(25, 5);
    expect(aabb.y).toBeCloseTo(-25, 5);
    expect(aabb.width).toBeCloseTo(50, 5);
    expect(aabb.height).toBeCloseTo(100, 5);

    expect(computeUnionBounds([])).toBeNull();
    expect(
      computeUnionBounds([
        { x: 10, y: 20, width: 30, height: 40 },
        { x: -5, y: 50, width: 20, height: 30 },
      ]),
    ).toEqual({ x: -5, y: 20, width: 45, height: 60 });
  });

  it('computes and applies 2D homography accurately', () => {
    const src = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ] as const;
    const dst = [
      { x: 100, y: 50 },
      { x: 220, y: 70 },
      { x: 200, y: 190 },
      { x: 90, y: 170 },
    ] as const;
    const h = computeHomography(src, dst);
    for (let i = 0; i < 4; i++) {
      const mapped = applyHomography(h, src[i]);
      expect(mapped.x).toBeCloseTo(dst[i].x, 4);
      expect(mapped.y).toBeCloseTo(dst[i].y, 4);
    }
  });
});

describe('matrix', () => {
  it('composes, multiplies, inverts, and decomposes node transforms', () => {
    const m = composeNodeMatrix({
      x: 100,
      y: 50,
      width: 80,
      height: 40,
      rotationDeg: 35,
      flipX: true,
      flipY: false,
    });
    const inv = invertMat2D(m);
    expect(inv).not.toBeNull();
    const localPt = { x: 12, y: 31 };
    const worldPt = transformPoint(m, localPt);
    const roundTripped = transformPoint(inv!, worldPt);
    expect(roundTripped.x).toBeCloseTo(localPt.x, 5);
    expect(roundTripped.y).toBeCloseTo(localPt.y, 5);

    const id = multiplyMat2D(m, inv!);
    for (let i = 0; i < 6; i++) {
      expect(id[i]).toBeCloseTo(IDENTITY_MAT2D[i], 5);
    }

    const simple = composeNodeMatrix({
      x: 10,
      y: 20,
      width: 100,
      height: 60,
      rotationDeg: 90,
      flipX: false,
      flipY: false,
    });
    const dec = decomposeMat2D(simple);
    expect(dec.rotationDeg).toBeCloseTo(90, 5);
    expect(dec.scaleX).toBeCloseTo(1, 5);
    expect(dec.scaleY).toBeCloseTo(1, 5);
  });
});

describe('color', () => {
  it('parses hex and rgb/rgba strings and returns null on invalid input', () => {
    expect(parseColor('#2563eb')).toEqual({ r: 37, g: 99, b: 235, a: 255 });
    expect(parseColor('#0f8')).toEqual({ r: 0, g: 255, b: 136, a: 255 });
    expect(parseColor('#0f84')).toEqual({ r: 0, g: 255, b: 136, a: 68 });
    expect(parseColor('#11223344')).toEqual({ r: 17, g: 34, b: 51, a: 68 });
    expect(parseColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 255 });
    expect(parseColor('rgba(255, 0, 128, 0.5)')).toEqual({ r: 255, g: 0, b: 128, a: 128 });
    expect(parseColor(null)).toBeNull();
    expect(parseColor('not-a-color')).toBeNull();

    const f4 = colorToFloat4({ r: 255, g: 0, b: 255, a: 255 }, 0.5);
    expect(f4[0]).toBeCloseTo(1, 5);
    expect(f4[1]).toBe(0);
    expect(f4[2]).toBeCloseTo(1, 5);
    expect(f4[3]).toBeCloseTo(0.5, 5);
  });
});

describe('packer', () => {
  it('packs rectangles on shelves cleanly for left, center, right, and all alignments', () => {
    const container = { x: 10, y: 20, width: 200, height: 300 };
    const items = [
      { x: 0, y: 0, width: 60, height: 40 },
      { x: 0, y: 0, width: 80, height: 50 },
      { x: 0, y: 0, width: 90, height: 30 },
    ];

    const left = packRects(container, items, { alignment: 'left', gap: 10 });
    expect(left).toEqual([
      { x: 10, y: 20, width: 60, height: 40 },
      { x: 80, y: 20, width: 80, height: 50 },
      { x: 10, y: 80, width: 90, height: 30 },
    ]);

    const center = packRects(container, items, { alignment: 'center', gap: 10 });
    // Row 1 total width = 60 + 10 + 80 = 150 -> offset (200 - 150) / 2 = 25 -> x=35
    expect(center[0].x).toBe(35);
    expect(center[1].x).toBe(105);
    // Row 2 total width = 90 -> offset (200 - 90) / 2 = 55 -> x=65
    expect(center[2].x).toBe(65);

    const right = packRects(container, items, { alignment: 'right', gap: 10 });
    expect(right[1].x + right[1].width).toBe(210);
    expect(right[2].x + right[2].width).toBe(210);

    const all = packRects(container, items, { alignment: 'all', gap: 10 });
    expect(all[0].x).toBe(10);
    expect(all[1].x + all[1].width).toBe(210);
    expect(all[2].x).toBe(65);
  });
});
