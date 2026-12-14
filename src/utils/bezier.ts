import type { Point2D, Rect2D } from './geo.ts';
import type { PathCommand } from './path.ts';

/** Evaluate a quadratic Bezier curve at parameter `t` in `[0, 1]`. */
export function evalQuadratic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  t: number,
): Point2D {
  const mt = 1 - t;
  const a = mt * mt;
  const b = 2 * mt * t;
  const c = t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x,
    y: a * p0.y + b * p1.y + c * p2.y,
  };
}

/** Evaluate a cubic Bezier curve at parameter `t` in `[0, 1]`. */
export function evalCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  const a = mt2 * mt;
  const b = 3 * mt2 * t;
  const c = 3 * mt * t2;
  const d = t2 * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** Split a cubic Bezier curve at parameter `t` using de Casteljau's algorithm. */
export function splitCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): readonly [
  readonly [Point2D, Point2D, Point2D, Point2D],
  readonly [Point2D, Point2D, Point2D, Point2D],
] {
  const lerp = (a: Point2D, b: Point2D): Point2D => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  const q0 = lerp(p0, p1);
  const q1 = lerp(p1, p2);
  const q2 = lerp(p2, p3);
  const r0 = lerp(q0, q1);
  const r1 = lerp(q1, q2);
  const s = lerp(r0, r1);
  return [
    [p0, q0, r0, s],
    [s, r1, q2, p3],
  ];
}

function solveQuadraticRoots(a: number, b: number, c: number): number[] {
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) < 1e-12) return [];
    const t = -c / b;
    return t > 0 && t < 1 ? [t] : [];
  }
  const disc = b * b - 4 * a * c;
  if (disc < 0) return [];
  const sqrtD = Math.sqrt(disc);
  const roots: number[] = [];
  const t1 = (-b - sqrtD) / (2 * a);
  const t2 = (-b + sqrtD) / (2 * a);
  if (t1 > 0 && t1 < 1) roots.push(t1);
  if (t2 > 0 && t2 < 1 && Math.abs(t2 - t1) > 1e-9) roots.push(t2);
  return roots;
}

/** Compute the tight axis-aligned bounding box of a cubic Bezier segment. */
export function cubicBounds(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
): Rect2D {
  let minX = Math.min(p0.x, p3.x);
  let maxX = Math.max(p0.x, p3.x);
  let minY = Math.min(p0.y, p3.y);
  let maxY = Math.max(p0.y, p3.y);

  const ax = 3 * (-p0.x + 3 * p1.x - 3 * p2.x + p3.x);
  const bx = 6 * (p0.x - 2 * p1.x + p2.x);
  const cx = 3 * (p1.x - p0.x);
  for (const t of solveQuadraticRoots(ax, bx, cx)) {
    const pt = evalCubic(p0, p1, p2, p3, t);
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
  }

  const ay = 3 * (-p0.y + 3 * p1.y - 3 * p2.y + p3.y);
  const by = 6 * (p0.y - 2 * p1.y + p2.y);
  const cy = 3 * (p1.y - p0.y);
  for (const t of solveQuadraticRoots(ay, by, cy)) {
    const pt = evalCubic(p0, p1, p2, p3, t);
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function pointToLineDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / Math.sqrt(lenSq);
}

/** Adaptively flatten a cubic Bezier segment into a polyline within `tolerancePx`. */
export function flattenCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  tolerancePx: number = 0.5,
): Point2D[] {
  const tol = Math.max(1e-3, tolerancePx);
  const out: Point2D[] = [p0];

  function recurse(
    a0: Point2D,
    a1: Point2D,
    a2: Point2D,
    a3: Point2D,
    depth: number,
  ): void {
    const d1 = pointToLineDistance(a1, a0, a3);
    const d2 = pointToLineDistance(a2, a0, a3);
    if ((d1 <= tol && d2 <= tol) || depth >= 14) {
      out.push(a3);
      return;
    }
    const [left, right] = splitCubic(a0, a1, a2, a3, 0.5);
    recurse(left[0], left[1], left[2], left[3], depth + 1);
    recurse(right[0], right[1], right[2], right[3], depth + 1);
  }

  recurse(p0, p1, p2, p3, 0);
  return out;
}

/** Simplify a polyline using the Ramer-Douglas-Peucker algorithm. */
export function simplifyPolylineRDP(
  pts: readonly Point2D[],
  epsilon: number,
): Point2D[] {
  if (pts.length <= 2) {
    return pts.slice();
  }
  const eps = Math.max(0, epsilon);
  let maxDist = -1;
  let splitIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];

  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointToSegmentDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  if (maxDist > eps && splitIdx > 0) {
    const left = simplifyPolylineRDP(pts.slice(0, splitIdx + 1), eps);
    const right = simplifyPolylineRDP(pts.slice(splitIdx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

function pointToSegmentDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function normalize(v: Point2D): Point2D {
  const len = Math.hypot(v.x, v.y);
  if (len < 1e-12) return { x: 0, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

function sub(a: Point2D, b: Point2D): Point2D {
  return { x: a.x - b.x, y: a.y - b.y };
}

function add(a: Point2D, b: Point2D): Point2D {
  return { x: a.x + b.x, y: a.y + b.y };
}

function scalePt(a: Point2D, s: number): Point2D {
  return { x: a.x * s, y: a.y * s };
}

function dotPt(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

function evalCubicPrime(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const mt = 1 - t;
  const a = 3 * mt * mt;
  const b = 6 * mt * t;
  const c = 3 * t * t;
  return {
    x: a * (p1.x - p0.x) + b * (p2.x - p1.x) + c * (p3.x - p2.x),
    y: a * (p1.y - p0.y) + b * (p2.y - p1.y) + c * (p3.y - p2.y),
  };
}

function evalCubicDoublePrime(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const mt = 1 - t;
  return {
    x: 6 * mt * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x),
    y: 6 * mt * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y),
  };
}

function chordLengthParameterize(pts: readonly Point2D[], first: number, last: number): number[] {
  const u = new Array<number>(last - first + 1);
  u[0] = 0;
  for (let i = first + 1; i <= last; i++) {
    u[i - first] = u[i - first - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  const total = u[u.length - 1];
  if (total > 1e-12) {
    for (let i = 1; i < u.length; i++) {
      u[i] /= total;
    }
  } else {
    for (let i = 1; i < u.length; i++) {
      u[i] = i / Math.max(1, u.length - 1);
    }
  }
  return u;
}

function generateBezier(
  pts: readonly Point2D[],
  first: number,
  last: number,
  uPrime: readonly number[],
  tHat1: Point2D,
  tHat2: Point2D,
): readonly [Point2D, Point2D, Point2D, Point2D] {
  const count = last - first + 1;
  const a1: Point2D[] = new Array<Point2D>(count);
  const a2: Point2D[] = new Array<Point2D>(count);

  for (let i = 0; i < count; i++) {
    const u = uPrime[i];
    const mt = 1 - u;
    const b1 = 3 * u * mt * mt;
    const b2 = 3 * u * u * mt;
    a1[i] = scalePt(tHat1, b1);
    a2[i] = scalePt(tHat2, b2);
  }

  let c00 = 0;
  let c01 = 0;
  let c11 = 0;
  let x0 = 0;
  let x1 = 0;

  const p0 = pts[first];
  const p3 = pts[last];

  for (let i = 0; i < count; i++) {
    const u = uPrime[i];
    const mt = 1 - u;
    const b0 = mt * mt * mt;
    const b1 = 3 * u * mt * mt;
    const b2 = 3 * u * u * mt;
    const b3 = u * u * u;

    c00 += dotPt(a1[i], a1[i]);
    c01 += dotPt(a1[i], a2[i]);
    c11 += dotPt(a2[i], a2[i]);

    const tmp = sub(
      pts[first + i],
      add(scalePt(p0, b0 + b1), scalePt(p3, b2 + b3)),
    );
    x0 += dotPt(a1[i], tmp);
    x1 += dotPt(a2[i], tmp);
  }

  const detC0C1 = c00 * c11 - c01 * c01;
  const detC0X = c00 * x1 - c01 * x0;
  const detXC1 = x0 * c11 - x1 * c01;

  const alphaL = Math.abs(detC0C1) < 1e-12 ? 0 : detXC1 / detC0C1;
  const alphaR = Math.abs(detC0C1) < 1e-12 ? 0 : detC0X / detC0C1;

  const segLength = Math.hypot(p3.x - p0.x, p3.y - p0.y);
  const eps = 1e-6 * segLength;

  if (alphaL < eps || alphaR < eps) {
    const distThird = segLength / 3;
    return [
      p0,
      add(p0, scalePt(tHat1, distThird)),
      add(p3, scalePt(tHat2, distThird)),
      p3,
    ];
  }

  return [
    p0,
    add(p0, scalePt(tHat1, alphaL)),
    add(p3, scalePt(tHat2, alphaR)),
    p3,
  ];
}

function reparameterize(
  pts: readonly Point2D[],
  first: number,
  last: number,
  u: readonly number[],
  curve: readonly [Point2D, Point2D, Point2D, Point2D],
): number[] {
  const out = new Array<number>(last - first + 1);
  for (let i = first; i <= last; i++) {
    const ui = u[i - first];
    const q = evalCubic(curve[0], curve[1], curve[2], curve[3], ui);
    const q1 = evalCubicPrime(curve[0], curve[1], curve[2], curve[3], ui);
    const q2 = evalCubicDoublePrime(curve[0], curve[1], curve[2], curve[3], ui);
    const diff = sub(q, pts[i]);
    const denom = dotPt(q1, q1) + dotPt(diff, q2);
    if (Math.abs(denom) < 1e-12) {
      out[i - first] = ui;
    } else {
      out[i - first] = Math.max(0, Math.min(1, ui - dotPt(diff, q1) / denom));
    }
  }
  return out;
}

function computeMaxError(
  pts: readonly Point2D[],
  first: number,
  last: number,
  curve: readonly [Point2D, Point2D, Point2D, Point2D],
  u: readonly number[],
): { readonly maxErrorSq: number; readonly splitPoint: number } {
  let maxErrorSq = 0;
  let splitPoint = Math.floor((last + first) / 2);
  for (let i = first + 1; i < last; i++) {
    const p = evalCubic(curve[0], curve[1], curve[2], curve[3], u[i - first]);
    const dx = p.x - pts[i].x;
    const dy = p.y - pts[i].y;
    const errSq = dx * dx + dy * dy;
    if (errSq >= maxErrorSq) {
      maxErrorSq = errSq;
      splitPoint = i;
    }
  }
  return { maxErrorSq, splitPoint };
}

function fitCubicSegment(
  pts: readonly Point2D[],
  first: number,
  last: number,
  tHat1: Point2D,
  tHat2: Point2D,
  errorSq: number,
  out: PathCommand[],
): void {
  if (last - first === 1) {
    const p0 = pts[first];
    const p3 = pts[last];
    const distThird = Math.hypot(p3.x - p0.x, p3.y - p0.y) / 3;
    const p1 = add(p0, scalePt(tHat1, distThird));
    const p2 = add(p3, scalePt(tHat2, distThird));
    out.push({
      kind: 'C',
      c1x: p1.x,
      c1y: p1.y,
      c2x: p2.x,
      c2y: p2.y,
      x: p3.x,
      y: p3.y,
    });
    return;
  }

  let u = chordLengthParameterize(pts, first, last);
  let curve = generateBezier(pts, first, last, u, tHat1, tHat2);
  let err = computeMaxError(pts, first, last, curve, u);

  if (err.maxErrorSq < errorSq) {
    out.push({
      kind: 'C',
      c1x: curve[1].x,
      c1y: curve[1].y,
      c2x: curve[2].x,
      c2y: curve[2].y,
      x: curve[3].x,
      y: curve[3].y,
    });
    return;
  }

  const iterationError = errorSq * 4;
  if (err.maxErrorSq < iterationError) {
    for (let iter = 0; iter < 4; iter++) {
      u = reparameterize(pts, first, last, u, curve);
      curve = generateBezier(pts, first, last, u, tHat1, tHat2);
      err = computeMaxError(pts, first, last, curve, u);
      if (err.maxErrorSq < errorSq) {
        out.push({
          kind: 'C',
          c1x: curve[1].x,
          c1y: curve[1].y,
          c2x: curve[2].x,
          c2y: curve[2].y,
          x: curve[3].x,
          y: curve[3].y,
        });
        return;
      }
    }
  }

  const split = Math.max(first + 1, Math.min(last - 1, err.splitPoint));
  const tHatCenter = normalize(sub(pts[split - 1], pts[split + 1]));
  const revCenter = { x: -tHatCenter.x, y: -tHatCenter.y };
  fitCubicSegment(pts, first, split, tHat1, tHatCenter, errorSq, out);
  fitCubicSegment(pts, split, last, revCenter, tHat2, errorSq, out);
}

/**
 * Fit smooth cubic Bezier `PathCommand` segments to a sampled polyline
 * using Philip Schneider's curve-fitting algorithm.
 */
export function fitCubicBeziers(
  pts: readonly Point2D[],
  errorThreshold: number = 2,
): readonly PathCommand[] {
  const deduped: Point2D[] = [];
  for (const p of pts) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-4) {
      deduped.push(p);
    }
  }
  if (deduped.length === 0) {
    return [];
  }
  const cmds: PathCommand[] = [{ kind: 'M', x: deduped[0].x, y: deduped[0].y }];
  if (deduped.length === 1) {
    return cmds;
  }
  const tol = Math.max(0.1, errorThreshold);
  const tHat1 = normalize(sub(deduped[1], deduped[0]));
  const tHat2 = normalize(sub(deduped[deduped.length - 2], deduped[deduped.length - 1]));
  fitCubicSegment(deduped, 0, deduped.length - 1, tHat1, tHat2, tol * tol, cmds);
  return cmds;
}
