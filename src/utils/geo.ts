/** Immutable 2D Cartesian point. */
export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/** Immutable 2D dimensions. */
export interface Size2D {
  readonly width: number;
  readonly height: number;
}

/** Immutable axis-aligned 2D rectangle. */
export interface Rect2D {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 3x3 row-major projective homography matrix. */
export type HomographyMatrix = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

const IDENTITY_HOMOGRAPHY: HomographyMatrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** Compute the 2D dot product of vectors `a` and `b`. */
export function dot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

/** Compute the Euclidean distance between two 2D points. */
export function dist(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Fit `src` proportionally inside `dst` while centering the resulting rectangle. */
export function fitContain(src: Size2D, dst: Size2D): Rect2D {
  if (src.width <= 0 || src.height <= 0 || dst.width <= 0 || dst.height <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const scale = Math.min(dst.width / src.width, dst.height / src.height);
  const width = src.width * scale;
  const height = src.height * scale;
  return {
    x: (dst.width - width) / 2,
    y: (dst.height - height) / 2,
    width,
    height,
  };
}

/** Snap `angleDeg` to the nearest multiple of `stepDeg` when within `thresholdDeg`. */
export function snapAngle(
  angleDeg: number,
  stepDeg: number = 45,
  thresholdDeg?: number,
): number {
  if (!Number.isFinite(angleDeg) || stepDeg <= 0) {
    return angleDeg;
  }
  const nearest = Math.round(angleDeg / stepDeg) * stepDeg;
  if (thresholdDeg !== undefined && Math.abs(angleDeg - nearest) > thresholdDeg) {
    return angleDeg;
  }
  return nearest;
}

/** Compute the axis-aligned bounding box of `rect` rotated around its center by `rotationDeg`. */
export function computeRotatedRectAabb(rect: Rect2D, rotationDeg: number): Rect2D {
  if (rotationDeg === 0) {
    return rect;
  }
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const width = rect.width * cos + rect.height * sin;
  const height = rect.width * sin + rect.height * cos;
  return {
    x: cx - width / 2,
    y: cy - height / 2,
    width,
    height,
  };
}

/** Compute the bounding union of a list of rectangles, or `null` when empty. */
export function computeUnionBounds(rects: readonly Rect2D[]): Rect2D | null {
  if (rects.length === 0) {
    return null;
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/**
 * Compute a 3x3 projective homography mapping 4 source points to 4 destination points.
 * Falls back to identity if the linear system is degenerate.
 */
export function computeHomography(
  src: readonly [Point2D, Point2D, Point2D, Point2D],
  dst: readonly [Point2D, Point2D, Point2D, Point2D],
): HomographyMatrix {
  const a: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;
    a.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    a.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  // Gaussian elimination with partial pivoting on 8x8 system
  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(a[col][col]);
    for (let row = col + 1; row < 8; row++) {
      const v = Math.abs(a[row][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-12) {
      return IDENTITY_HOMOGRAPHY;
    }
    if (pivotRow !== col) {
      const tmpRow = a[col];
      a[col] = a[pivotRow];
      a[pivotRow] = tmpRow;
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }

    const pivot = a[col][col];
    for (let row = col + 1; row < 8; row++) {
      const factor = a[row][col] / pivot;
      if (factor === 0) continue;
      for (let k = col; k < 8; k++) {
        a[row][k] -= factor * a[col][k];
      }
      b[row] -= factor * b[col];
    }
  }

  const h = new Array<number>(8).fill(0);
  for (let row = 7; row >= 0; row--) {
    let sum = b[row];
    for (let col = row + 1; col < 8; col++) {
      sum -= a[row][col] * h[col];
    }
    h[row] = sum / a[row][row];
  }

  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/** Apply a 3x3 row-major homography matrix to a 2D point. */
export function applyHomography(h: readonly number[], p: Point2D): Point2D {
  const w = (h[6] ?? 0) * p.x + (h[7] ?? 0) * p.y + (h[8] ?? 1);
  if (Math.abs(w) < 1e-9) {
    return { x: p.x, y: p.y };
  }
  return {
    x: ((h[0] ?? 1) * p.x + (h[1] ?? 0) * p.y + (h[2] ?? 0)) / w,
    y: ((h[3] ?? 0) * p.x + (h[4] ?? 1) * p.y + (h[5] ?? 0)) / w,
  };
}
