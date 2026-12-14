import { cubicBounds, evalQuadratic, flattenCubic } from './bezier.ts';
import type { Point2D, Rect2D } from './geo.ts';

/** Canonical absolute 2D vector path command union. */
export type PathCommand =
  | { readonly kind: 'M'; readonly x: number; readonly y: number }
  | { readonly kind: 'L'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'Q';
      readonly cx: number;
      readonly cy: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'C';
      readonly c1x: number;
      readonly c1y: number;
      readonly c2x: number;
      readonly c2y: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: 'Z' };

/** Flattened polyline contour paired with its closure flag. */
export interface FlattenedContour {
  readonly points: readonly Point2D[];
  readonly closed: boolean;
}

const TOKEN_RE = /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;

function arcToCubicSegments(
  x0: number,
  y0: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  largeArc: boolean,
  sweep: boolean,
  x: number,
  y: number,
): PathCommand[] {
  if (x0 === x && y0 === y) {
    return [];
  }
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9) {
    return [{ kind: 'L', x, y }];
  }

  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x0 - x) / 2;
  const dy2 = (y0 - y) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;

  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1pSq - ry2 * x1pSq);
  const den = rx2 * y1pSq + ry2 * x1pSq;
  const factor = den > 1e-12 ? Math.sqrt(num / den) : 0;
  const sign = largeArc === sweep ? -1 : 1;
  const cxp = sign * factor * ((rx * y1p) / ry);
  const cyp = sign * factor * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x0 + x) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y0 + y) / 2;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dotV = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = len > 1e-12 ? Math.max(-1, Math.min(1, dotV / len)) : 1;
    const ang = Math.acos(ratio);
    return ux * vy - uy * vx < 0 ? -ang : ang;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweep && dTheta < 0) dTheta += Math.PI * 2;

  const segCount = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segCount;
  const t = (4 / 3) * Math.tan(delta / 4);
  const cmds: PathCommand[] = [];

  for (let i = 0; i < segCount; i++) {
    const a1 = theta1 + i * delta;
    const a2 = a1 + delta;
    const c1 = Math.cos(a1);
    const s1 = Math.sin(a1);
    const c2 = Math.cos(a2);
    const s2 = Math.sin(a2);

    const p1x = c1 - t * s1;
    const p1y = s1 + t * c1;
    const p2x = c2 + t * s2;
    const p2y = s2 - t * c2;

    const mapPt = (px: number, py: number): Point2D => ({
      x: cosPhi * rx * px - sinPhi * ry * py + cx,
      y: sinPhi * rx * px + cosPhi * ry * py + cy,
    });

    const cp1 = mapPt(p1x, p1y);
    const cp2 = mapPt(p2x, p2y);
    const end = i === segCount - 1 ? { x, y } : mapPt(c2, s2);
    cmds.push({
      kind: 'C',
      c1x: cp1.x,
      c1y: cp1.y,
      c2x: cp2.x,
      c2y: cp2.y,
      x: end.x,
      y: end.y,
    });
  }
  return cmds;
}

/** Parse an SVG path `d` string into normalized absolute `PathCommand`s. */
export function parseSvgPath(d: string): readonly PathCommand[] {
  const tokens = d.match(TOKEN_RE);
  if (!tokens) {
    return [];
  }

  const out: PathCommand[] = [];
  let idx = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let lastCubicCx = 0;
  let lastCubicCy = 0;
  let lastQuadCx = 0;
  let lastQuadCy = 0;
  let prevCmd = '';

  const isCommand = (tok: string): boolean => /^[a-zA-Z]$/.test(tok);
  const nextNum = (): number => {
    const v = Number(tokens[idx++]);
    return Number.isFinite(v) ? v : 0;
  };
  const hasMoreNums = (): boolean => idx < tokens.length && !isCommand(tokens[idx]);

  while (idx < tokens.length) {
    if (isCommand(tokens[idx])) {
      cmd = tokens[idx++];
    } else if (!cmd) {
      break;
    }

    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    switch (upper) {
      case 'M': {
        let first = true;
        while (hasMoreNums()) {
          const nx = nextNum() + (rel ? curX : 0);
          const ny = nextNum() + (rel ? curY : 0);
          if (first) {
            out.push({ kind: 'M', x: nx, y: ny });
            startX = nx;
            startY = ny;
            first = false;
            cmd = rel ? 'l' : 'L';
          } else {
            out.push({ kind: 'L', x: nx, y: ny });
          }
          curX = nx;
          curY = ny;
          prevCmd = first ? upper : 'L';
        }
        break;
      }
      case 'L': {
        while (hasMoreNums()) {
          const nx = nextNum() + (rel ? curX : 0);
          const ny = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'L', x: nx, y: ny });
          curX = nx;
          curY = ny;
          prevCmd = 'L';
        }
        break;
      }
      case 'H': {
        while (hasMoreNums()) {
          const nx = nextNum() + (rel ? curX : 0);
          out.push({ kind: 'L', x: nx, y: curY });
          curX = nx;
          prevCmd = 'L';
        }
        break;
      }
      case 'V': {
        while (hasMoreNums()) {
          const ny = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'L', x: curX, y: ny });
          curY = ny;
          prevCmd = 'L';
        }
        break;
      }
      case 'C': {
        while (hasMoreNums()) {
          const c1x = nextNum() + (rel ? curX : 0);
          const c1y = nextNum() + (rel ? curY : 0);
          const c2x = nextNum() + (rel ? curX : 0);
          const c2y = nextNum() + (rel ? curY : 0);
          const x = nextNum() + (rel ? curX : 0);
          const y = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'C', c1x, c1y, c2x, c2y, x, y });
          lastCubicCx = c2x;
          lastCubicCy = c2y;
          curX = x;
          curY = y;
          prevCmd = 'C';
        }
        break;
      }
      case 'S': {
        while (hasMoreNums()) {
          const c1x = prevCmd === 'C' || prevCmd === 'S' ? 2 * curX - lastCubicCx : curX;
          const c1y = prevCmd === 'C' || prevCmd === 'S' ? 2 * curY - lastCubicCy : curY;
          const c2x = nextNum() + (rel ? curX : 0);
          const c2y = nextNum() + (rel ? curY : 0);
          const x = nextNum() + (rel ? curX : 0);
          const y = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'C', c1x, c1y, c2x, c2y, x, y });
          lastCubicCx = c2x;
          lastCubicCy = c2y;
          curX = x;
          curY = y;
          prevCmd = 'S';
        }
        break;
      }
      case 'Q': {
        while (hasMoreNums()) {
          const cx = nextNum() + (rel ? curX : 0);
          const cy = nextNum() + (rel ? curY : 0);
          const x = nextNum() + (rel ? curX : 0);
          const y = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'Q', cx, cy, x, y });
          lastQuadCx = cx;
          lastQuadCy = cy;
          curX = x;
          curY = y;
          prevCmd = 'Q';
        }
        break;
      }
      case 'T': {
        while (hasMoreNums()) {
          const cx = prevCmd === 'Q' || prevCmd === 'T' ? 2 * curX - lastQuadCx : curX;
          const cy = prevCmd === 'Q' || prevCmd === 'T' ? 2 * curY - lastQuadCy : curY;
          const x = nextNum() + (rel ? curX : 0);
          const y = nextNum() + (rel ? curY : 0);
          out.push({ kind: 'Q', cx, cy, x, y });
          lastQuadCx = cx;
          lastQuadCy = cy;
          curX = x;
          curY = y;
          prevCmd = 'T';
        }
        break;
      }
      case 'A': {
        while (hasMoreNums()) {
          const rx = nextNum();
          const ry = nextNum();
          const rot = nextNum();
          const largeArc = nextNum() !== 0;
          const sweep = nextNum() !== 0;
          const x = nextNum() + (rel ? curX : 0);
          const y = nextNum() + (rel ? curY : 0);
          out.push(...arcToCubicSegments(curX, curY, rx, ry, rot, largeArc, sweep, x, y));
          curX = x;
          curY = y;
          prevCmd = 'A';
        }
        break;
      }
      case 'Z': {
        out.push({ kind: 'Z' });
        curX = startX;
        curY = startY;
        prevCmd = 'Z';
        break;
      }
      default:
        break;
    }
  }

  return out;
}

/** Serialize `PathCommand`s back to an SVG path `d` string. */
export function serializeSvgPath(cmds: readonly PathCommand[]): string {
  const parts: string[] = [];
  for (const c of cmds) {
    switch (c.kind) {
      case 'M':
        parts.push(`M ${c.x} ${c.y}`);
        break;
      case 'L':
        parts.push(`L ${c.x} ${c.y}`);
        break;
      case 'Q':
        parts.push(`Q ${c.cx} ${c.cy} ${c.x} ${c.y}`);
        break;
      case 'C':
        parts.push(`C ${c.c1x} ${c.c1y} ${c.c2x} ${c.c2y} ${c.x} ${c.y}`);
        break;
      case 'Z':
        parts.push('Z');
        break;
    }
  }
  return parts.join(' ');
}

/** Scale all coordinates of a `PathCommand` list by `(sx, sy)`. */
export function scalePathCommands(
  cmds: readonly PathCommand[],
  sx: number,
  sy: number,
): readonly PathCommand[] {
  return cmds.map((c): PathCommand => {
    switch (c.kind) {
      case 'M':
        return { kind: 'M', x: c.x * sx, y: c.y * sy };
      case 'L':
        return { kind: 'L', x: c.x * sx, y: c.y * sy };
      case 'Q':
        return { kind: 'Q', cx: c.cx * sx, cy: c.cy * sy, x: c.x * sx, y: c.y * sy };
      case 'C':
        return {
          kind: 'C',
          c1x: c.c1x * sx,
          c1y: c.c1y * sy,
          c2x: c.c2x * sx,
          c2y: c.c2y * sy,
          x: c.x * sx,
          y: c.y * sy,
        };
      case 'Z':
        return c;
    }
  });
}

function flattenQuadratic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  tolerance: number,
): Point2D[] {
  const c1: Point2D = {
    x: p0.x + (2 / 3) * (p1.x - p0.x),
    y: p0.y + (2 / 3) * (p1.y - p0.y),
  };
  const c2: Point2D = {
    x: p2.x + (2 / 3) * (p1.x - p2.x),
    y: p2.y + (2 / 3) * (p1.y - p2.y),
  };
  return flattenCubic(p0, c1, c2, p2, tolerance);
}

/** Flatten `PathCommand`s into polyline contours paired with closure flags. */
export function flattenPathContours(
  cmds: readonly PathCommand[],
  tolerance: number = 0.5,
): readonly FlattenedContour[] {
  const contours: FlattenedContour[] = [];
  let current: Point2D[] = [];
  let cur: Point2D = { x: 0, y: 0 };
  let start: Point2D = { x: 0, y: 0 };

  const pushCurrent = (closed: boolean): void => {
    if (current.length > 0) {
      contours.push({ points: current, closed });
      current = [];
    }
  };

  for (const c of cmds) {
    switch (c.kind) {
      case 'M':
        pushCurrent(false);
        cur = { x: c.x, y: c.y };
        start = cur;
        current = [cur];
        break;
      case 'L': {
        const next = { x: c.x, y: c.y };
        if (current.length === 0) current.push(cur);
        current.push(next);
        cur = next;
        break;
      }
      case 'Q': {
        const next = { x: c.x, y: c.y };
        if (current.length === 0) current.push(cur);
        const pts = flattenQuadratic(cur, { x: c.cx, y: c.cy }, next, tolerance);
        for (let i = 1; i < pts.length; i++) current.push(pts[i]);
        cur = next;
        break;
      }
      case 'C': {
        const next = { x: c.x, y: c.y };
        if (current.length === 0) current.push(cur);
        const pts = flattenCubic(
          cur,
          { x: c.c1x, y: c.c1y },
          { x: c.c2x, y: c.c2y },
          next,
          tolerance,
        );
        for (let i = 1; i < pts.length; i++) current.push(pts[i]);
        cur = next;
        break;
      }
      case 'Z':
        pushCurrent(true);
        cur = start;
        break;
    }
  }
  pushCurrent(false);
  return contours;
}

/** Flatten `PathCommand`s into polyline point arrays (one per subpath). */
export function flattenPath(
  cmds: readonly PathCommand[],
  tolerance: number = 0.5,
): readonly (readonly Point2D[])[] {
  return flattenPathContours(cmds, tolerance).map((c) => c.points);
}

/** Compute the tight bounding box of a `PathCommand` list. */
export function computePathBounds(cmds: readonly PathCommand[]): Rect2D {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let hasPoint = false;
  let cur: Point2D = { x: 0, y: 0 };
  let start: Point2D = { x: 0, y: 0 };

  const include = (x: number, y: number): void => {
    hasPoint = true;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const c of cmds) {
    switch (c.kind) {
      case 'M':
        cur = { x: c.x, y: c.y };
        start = cur;
        include(cur.x, cur.y);
        break;
      case 'L':
        cur = { x: c.x, y: c.y };
        include(cur.x, cur.y);
        break;
      case 'Q': {
        const p1 = { x: c.cx, y: c.cy };
        const p2 = { x: c.x, y: c.y };
        const c1 = { x: cur.x + (2 / 3) * (p1.x - cur.x), y: cur.y + (2 / 3) * (p1.y - cur.y) };
        const c2 = { x: p2.x + (2 / 3) * (p1.x - p2.x), y: p2.y + (2 / 3) * (p1.y - p2.y) };
        const b = cubicBounds(cur, c1, c2, p2);
        include(b.x, b.y);
        include(b.x + b.width, b.y + b.height);
        cur = p2;
        break;
      }
      case 'C': {
        const p3 = { x: c.x, y: c.y };
        const b = cubicBounds(cur, { x: c.c1x, y: c.c1y }, { x: c.c2x, y: c.c2y }, p3);
        include(b.x, b.y);
        include(b.x + b.width, b.y + b.height);
        cur = p3;
        break;
      }
      case 'Z':
        cur = start;
        break;
    }
  }

  if (!hasPoint) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/** Test whether `pt` lies inside the filled region of `cmds` under `fillRule`. */
export function isPointInPath(
  pt: Point2D,
  cmds: readonly PathCommand[],
  fillRule: 'nonzero' | 'evenodd' = 'nonzero',
): boolean {
  const contours = flattenPathContours(cmds, 0.5);
  if (contours.length === 0) return false;

  if (fillRule === 'evenodd') {
    let inside = false;
    for (const { points } of contours) {
      if (points.length < 2) continue;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const xi = points[i].x;
        const yi = points[i].y;
        const xj = points[j].x;
        const yj = points[j].y;
        const intersect =
          yi > pt.y !== yj > pt.y &&
          pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi;
        if (intersect) inside = !inside;
      }
    }
    return inside;
  }

  let winding = 0;
  for (const { points } of contours) {
    if (points.length < 2) continue;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (a.y <= pt.y) {
        if (b.y > pt.y && (b.x - a.x) * (pt.y - a.y) - (pt.x - a.x) * (b.y - a.y) > 0) {
          winding++;
        }
      } else if (b.y <= pt.y && (b.x - a.x) * (pt.y - a.y) - (pt.x - a.x) * (b.y - a.y) < 0) {
        winding--;
      }
    }
  }
  return winding !== 0;
}

function distToSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Compute the minimum distance from `pt` to any stroke segment of `cmds`. */
export function distanceToPathStroke(
  pt: Point2D,
  cmds: readonly PathCommand[],
  closed: boolean = false,
): number {
  const contours = flattenPathContours(cmds, 0.5);
  let minDist = Number.POSITIVE_INFINITY;
  for (const contour of contours) {
    const pts = contour.points;
    if (pts.length === 0) continue;
    if (pts.length === 1) {
      minDist = Math.min(minDist, Math.hypot(pt.x - pts[0].x, pt.y - pts[0].y));
      continue;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      minDist = Math.min(minDist, distToSegment(pt, pts[i], pts[i + 1]));
    }
    if (closed || contour.closed) {
      minDist = Math.min(minDist, distToSegment(pt, pts[pts.length - 1], pts[0]));
    }
  }
  return minDist;
}

/** Evaluate a point on a quadratic Bezier (re-exported helper for internal consumers). */
export { evalQuadratic };
