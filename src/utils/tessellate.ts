import type { Point2D, Size2D } from './geo.ts';
import {
  flattenPathContours,
  scalePathCommands,
  type PathCommand,
} from './path.ts';

/** Indexed 2D triangle mesh with interleaved `(x, y)` `Float32Array` vertices. */
export interface TessellatedMesh {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
}

/** Stroke geometry options for `tessellateStroke`. */
export interface StrokeTessellationStyle {
  readonly width: number;
  readonly cap?: 'butt' | 'round' | 'square';
  readonly join?: 'miter' | 'round' | 'bevel';
  readonly miterLimit?: number;
  readonly dashArray?: readonly number[];
  readonly dashOffset?: number;
}

/** Cached fill + stroke triangle meshes for a vector node. */
export interface CachedNodeMesh {
  readonly fill: TessellatedMesh;
  readonly stroke: TessellatedMesh;
}

/** Structural input accepted by `getCachedNodeMesh`. */
export type MeshCacheableNode =
  | {
      readonly kind: 'path';
      readonly width: number;
      readonly height: number;
      readonly viewBox: Size2D;
      readonly commands: readonly PathCommand[];
      readonly closed: boolean;
      readonly fillRule: 'nonzero' | 'evenodd';
      readonly fill: unknown;
      readonly stroke: StrokeTessellationStyle | null;
    }
  | {
      readonly kind: 'shape';
      readonly shape: 'rect' | 'ellipse' | 'polygon' | 'line';
      readonly cornerRadius?: number;
      readonly sides?: number;
      readonly width: number;
      readonly height: number;
      readonly fill: unknown;
      readonly stroke: StrokeTessellationStyle | null;
    };

const EMPTY_MESH: TessellatedMesh = {
  vertices: new Float32Array(0),
  indices: new Uint32Array(0),
};

// ---------------------------------------------------------------------------
// Self-contained Earcut polygon triangulation with hole bridging
// ---------------------------------------------------------------------------

interface EarNode {
  i: number;
  x: number;
  y: number;
  prev: EarNode;
  next: EarNode;
  z: number;
  prevZ: EarNode | null;
  nextZ: EarNode | null;
  steiner: boolean;
}

function createEarNode(i: number, x: number, y: number): EarNode {
  const node: EarNode = {
    i,
    x,
    y,
    prev: null as unknown as EarNode,
    next: null as unknown as EarNode,
    z: 0,
    prevZ: null,
    nextZ: null,
    steiner: false,
  };
  node.prev = node;
  node.next = node;
  return node;
}

function signedArea(pts: readonly Point2D[]): number {
  let sum = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    sum += (pts[j].x - pts[i].x) * (pts[i].y + pts[j].y);
  }
  return sum;
}

function cleanRing(pts: readonly Point2D[]): Point2D[] {
  const cleaned: Point2D[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-6) {
      cleaned.push(p);
    }
  }
  if (
    cleaned.length > 1 &&
    Math.hypot(cleaned[0].x - cleaned[cleaned.length - 1].x, cleaned[0].y - cleaned[cleaned.length - 1].y) <= 1e-6
  ) {
    cleaned.pop();
  }
  return cleaned;
}

function area2(p: EarNode, q: EarNode, r: EarNode): number {
  return (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y);
}

function equalsNode(p1: EarNode, p2: EarNode): boolean {
  return p1.x === p2.x && p1.y === p2.y;
}

function insertNode(i: number, x: number, y: number, last: EarNode | null): EarNode {
  const p = createEarNode(i, x, y);
  if (!last) {
    p.prev = p;
    p.next = p;
  } else {
    p.next = last.next;
    p.prev = last;
    last.next.prev = p;
    last.next = p;
  }
  return p;
}

function removeNode(p: EarNode): void {
  p.next.prev = p.prev;
  p.prev.next = p.next;
  if (p.prevZ) p.prevZ.nextZ = p.nextZ;
  if (p.nextZ) p.nextZ.prevZ = p.prevZ;
}

function linkedList(
  pts: readonly Point2D[],
  startIdx: number,
  clockwise: boolean,
): EarNode | null {
  let last: EarNode | null = null;
  const isCw = signedArea(pts) > 0;
  if (clockwise === isCw) {
    for (let i = 0; i < pts.length; i++) {
      last = insertNode(startIdx + i, pts[i].x, pts[i].y, last);
    }
  } else {
    for (let i = pts.length - 1; i >= 0; i--) {
      last = insertNode(startIdx + i, pts[i].x, pts[i].y, last);
    }
  }
  if (last && equalsNode(last, last.next)) {
    removeNode(last);
    last = last.next;
  }
  return last;
}

function filterPoints(start: EarNode | null, end?: EarNode | null): EarNode | null {
  if (!start) return start;
  let endNode = end ?? start;
  let p = start;
  let again: boolean;
  do {
    again = false;
    if (!p.steiner && (equalsNode(p, p.next) || area2(p.prev, p, p.next) === 0)) {
      removeNode(p);
      p = endNode = p.prev;
      if (p === p.next) break;
      again = true;
    } else {
      p = p.next;
    }
  } while (again || p !== endNode);
  return endNode;
}

function pointInTriangle(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  px: number,
  py: number,
): boolean {
  return (
    (cx - px) * (ay - py) >= (ax - px) * (cy - py) &&
    (ax - px) * (by - py) >= (bx - px) * (ay - py) &&
    (bx - px) * (cy - py) >= (cx - px) * (by - py)
  );
}

function zOrder(x: number, y: number, minX: number, minY: number, invSize: number): number {
  let xi = Math.trunc((x - minX) * invSize);
  let yi = Math.trunc((y - minY) * invSize);
  xi = (xi | (xi << 8)) & 0x00ff00ff;
  xi = (xi | (xi << 4)) & 0x0f0f0f0f;
  xi = (xi | (xi << 2)) & 0x33333333;
  xi = (xi | (xi << 1)) & 0x55555555;
  yi = (yi | (yi << 8)) & 0x00ff00ff;
  yi = (yi | (yi << 4)) & 0x0f0f0f0f;
  yi = (yi | (yi << 2)) & 0x33333333;
  yi = (yi | (yi << 1)) & 0x55555555;
  return xi | (yi << 1);
}

function sortLinked(list: EarNode | null): EarNode | null {
  let inSize = 1;
  let listHead = list;
  let numMerges: number;
  do {
    let p = listHead;
    listHead = null;
    let tail: EarNode | null = null;
    numMerges = 0;
    while (p) {
      numMerges++;
      let q: EarNode | null = p;
      let pSize = 0;
      for (let i = 0; i < inSize; i++) {
        pSize++;
        q = q.nextZ;
        if (!q) break;
      }
      let qSize = inSize;
      while (pSize > 0 || (qSize > 0 && q)) {
        let e: EarNode;
        if (pSize !== 0 && (qSize === 0 || !q || p!.z <= q.z)) {
          e = p!;
          p = p!.nextZ;
          pSize--;
        } else {
          e = q!;
          q = q!.nextZ;
          qSize--;
        }
        if (tail) tail.nextZ = e;
        else listHead = e;
        e.prevZ = tail;
        tail = e;
      }
      p = q;
    }
    if (tail) tail.nextZ = null;
    inSize *= 2;
  } while (numMerges > 1);
  return listHead;
}

function indexCurve(start: EarNode, minX: number, minY: number, invSize: number): void {
  let p = start;
  do {
    if (p.z === 0) p.z = zOrder(p.x, p.y, minX, minY, invSize);
    p.prevZ = p.prev;
    p.nextZ = p.next;
    p = p.next;
  } while (p !== start);
  p.prevZ!.nextZ = null;
  p.prevZ = null;
  sortLinked(p);
}

function isEar(ear: EarNode): boolean {
  const a = ear.prev;
  const b = ear;
  const c = ear.next;
  if (area2(a, b, c) >= 0) return false;

  const ax = a.x;
  const bx = b.x;
  const cx = c.x;
  const ay = a.y;
  const by = b.y;
  const cy = c.y;

  const x0 = Math.min(ax, bx, cx);
  const y0 = Math.min(ay, by, cy);
  const x1 = Math.max(ax, bx, cx);
  const y1 = Math.max(ay, by, cy);

  let p = c.next;
  while (p !== a) {
    if (
      p.x >= x0 &&
      p.x <= x1 &&
      p.y >= y0 &&
      p.y <= y1 &&
      pointInTriangle(ax, ay, bx, by, cx, cy, p.x, p.y) &&
      area2(p.prev, p, p.next) >= 0
    ) {
      return false;
    }
    p = p.next;
  }
  return true;
}

function isEarHashed(
  ear: EarNode,
  minX: number,
  minY: number,
  invSize: number,
): boolean {
  const a = ear.prev;
  const b = ear;
  const c = ear.next;
  if (area2(a, b, c) >= 0) return false;

  const ax = a.x;
  const bx = b.x;
  const cx = c.x;
  const ay = a.y;
  const by = b.y;
  const cy = c.y;

  const x0 = Math.min(ax, bx, cx);
  const y0 = Math.min(ay, by, cy);
  const x1 = Math.max(ax, bx, cx);
  const y1 = Math.max(ay, by, cy);

  const minZ = zOrder(x0, y0, minX, minY, invSize);
  const maxZ = zOrder(x1, y1, minX, minY, invSize);

  let p = ear.prevZ;
  let n = ear.nextZ;

  while (p && p.z >= minZ && n && n.z <= maxZ) {
    if (
      p.x >= x0 &&
      p.x <= x1 &&
      p.y >= y0 &&
      p.y <= y1 &&
      p !== a &&
      p !== c &&
      pointInTriangle(ax, ay, bx, by, cx, cy, p.x, p.y) &&
      area2(p.prev, p, p.next) >= 0
    ) {
      return false;
    }
    p = p.prevZ;

    if (
      n.x >= x0 &&
      n.x <= x1 &&
      n.y >= y0 &&
      n.y <= y1 &&
      n !== a &&
      n !== c &&
      pointInTriangle(ax, ay, bx, by, cx, cy, n.x, n.y) &&
      area2(n.prev, n, n.next) >= 0
    ) {
      return false;
    }
    n = n.nextZ;
  }

  while (p && p.z >= minZ) {
    if (
      p.x >= x0 &&
      p.x <= x1 &&
      p.y >= y0 &&
      p.y <= y1 &&
      p !== a &&
      p !== c &&
      pointInTriangle(ax, ay, bx, by, cx, cy, p.x, p.y) &&
      area2(p.prev, p, p.next) >= 0
    ) {
      return false;
    }
    p = p.prevZ;
  }

  while (n && n.z <= maxZ) {
    if (
      n.x >= x0 &&
      n.x <= x1 &&
      n.y >= y0 &&
      n.y <= y1 &&
      n !== a &&
      n !== c &&
      pointInTriangle(ax, ay, bx, by, cx, cy, n.x, n.y) &&
      area2(n.prev, n, n.next) >= 0
    ) {
      return false;
    }
    n = n.nextZ;
  }

  return true;
}

function splitPolygon(a: EarNode, b: EarNode): EarNode {
  const a2 = createEarNode(a.i, a.x, a.y);
  const b2 = createEarNode(b.i, b.x, b.y);
  const an = a.next;
  const bp = b.prev;

  a.next = b;
  b.prev = a;
  a2.next = an;
  an.prev = a2;
  b2.next = a2;
  a2.prev = b2;
  bp.next = b2;
  b2.prev = bp;
  return b2;
}

function intersects(p1: EarNode, q1: EarNode, p2: EarNode, q2: EarNode): boolean {
  const o1 = Math.sign(area2(p1, q1, p2));
  const o2 = Math.sign(area2(p1, q1, q2));
  const o3 = Math.sign(area2(p2, q2, p1));
  const o4 = Math.sign(area2(p2, q2, q1));
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function onSegment(p: EarNode, q: EarNode, r: EarNode): boolean {
  return (
    q.x <= Math.max(p.x, r.x) &&
    q.x >= Math.min(p.x, r.x) &&
    q.y <= Math.max(p.y, r.y) &&
    q.y >= Math.min(p.y, r.y)
  );
}

function locallyInside(a: EarNode, b: EarNode): boolean {
  return area2(a.prev, a, a.next) < 0
    ? area2(a, b, a.next) >= 0 && area2(a, a.prev, b) >= 0
    : area2(a, b, a.prev) < 0 || area2(a, a.next, b) < 0;
}

function middleInside(a: EarNode, b: EarNode): boolean {
  let p = a;
  let inside = false;
  const px = (a.x + b.x) / 2;
  const py = (a.y + b.y) / 2;
  do {
    if (
      p.y > py !== p.next.y > py &&
      p.next.y !== p.y &&
      px < ((p.next.x - p.x) * (py - p.y)) / (p.next.y - p.y) + p.x
    ) {
      inside = !inside;
    }
    p = p.next;
  } while (p !== a);
  return inside;
}

function isValidDiagonal(a: EarNode, b: EarNode): boolean {
  return (
    a.next.i !== b.i &&
    a.prev.i !== b.i &&
    !intersectsPolygon(a, b) &&
    ((locallyInside(a, b) &&
      locallyInside(b, a) &&
      middleInside(a, b) &&
      (area2(a.prev, a, b.prev) !== 0 || area2(a, b.prev, b) !== 0)) ||
      (equalsNode(a, b) && area2(a.prev, a, a.next) > 0 && area2(b.prev, b, b.next) > 0))
  );
}

function intersectsPolygon(a: EarNode, b: EarNode): boolean {
  let p = a;
  do {
    if (
      p.i !== a.i &&
      p.next.i !== a.i &&
      p.i !== b.i &&
      p.next.i !== b.i &&
      intersects(p, p.next, a, b)
    ) {
      return true;
    }
    p = p.next;
  } while (p !== a);
  return false;
}

function cureLocalIntersections(start: EarNode, triangles: number[]): EarNode {
  let p = start;
  do {
    const a = p.prev;
    const b = p.next.next;
    if (
      !equalsNode(a, b) &&
      intersects(a, p, p.next, b) &&
      locallyInside(a, b) &&
      locallyInside(b, a)
    ) {
      triangles.push(a.i, p.i, b.i);
      removeNode(p);
      removeNode(p.next);
      p = start = b;
    }
    p = p.next;
  } while (p !== start);
  return filterPoints(p) ?? start;
}

function getLeftmost(start: EarNode): EarNode {
  let p = start;
  let leftmost = start;
  do {
    if (p.x < leftmost.x || (p.x === leftmost.x && p.y < leftmost.y)) {
      leftmost = p;
    }
    p = p.next;
  } while (p !== start);
  return leftmost;
}

function sectorContainsSector(m: EarNode, p: EarNode): boolean {
  return area2(m.prev, m, p.prev) < 0 && area2(p.next, m, m.next) < 0;
}

function findHoleBridge(hole: EarNode, outerNode: EarNode): EarNode | null {
  let p = outerNode;
  const hx = hole.x;
  const hy = hole.y;
  let qx = Number.NEGATIVE_INFINITY;
  let m: EarNode | null = null;

  do {
    if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
      const x = p.x + ((hy - p.y) * (p.next.x - p.x)) / (p.next.y - p.y);
      if (x <= hx && x > qx) {
        qx = x;
        m = p.x < p.next.x ? p : p.next;
        if (x === hx) return m;
      }
    }
    p = p.next;
  } while (p !== outerNode);

  if (!m) return null;

  const stop = m;
  const mx = m.x;
  const my = m.y;
  let tanMin = Number.POSITIVE_INFINITY;

  p = m;
  do {
    if (
      hx >= p.x &&
      p.x >= mx &&
      hx !== p.x &&
      pointInTriangle(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, p.x, p.y)
    ) {
      const tan = Math.abs(hy - p.y) / (hx - p.x);
      if (
        locallyInside(p, hole) &&
        (tan < tanMin ||
          (tan === tanMin && (p.x > m.x || (p.x === m.x && sectorContainsSector(m, p)))))
      ) {
        m = p;
        tanMin = tan;
      }
    }
    p = p.next;
  } while (p !== stop);

  return m;
}

function eliminateHole(hole: EarNode, outerNode: EarNode): EarNode {
  const bridge = findHoleBridge(hole, outerNode);
  if (!bridge) {
    return outerNode;
  }
  const bridgeReverse = splitPolygon(bridge, hole);
  filterPoints(bridgeReverse, bridgeReverse.next);
  return filterPoints(bridge, bridge.next) ?? bridge;
}

function earcutLinked(
  ear: EarNode | null,
  triangles: number[],
  minX: number,
  minY: number,
  invSize: number,
  pass: number,
): void {
  if (!ear) return;
  let cur: EarNode = ear;
  if (!pass && invSize > 0) {
    indexCurve(cur, minX, minY, invSize);
  }

  let stop: EarNode = cur;
  while (cur.prev !== cur.next) {
    const prev: EarNode = cur.prev;
    const next: EarNode = cur.next;
    if (invSize > 0 ? isEarHashed(cur, minX, minY, invSize) : isEar(cur)) {
      triangles.push(prev.i, cur.i, next.i);
      removeNode(cur);
      cur = next.next;
      stop = next.next;
      continue;
    }

    cur = next;
    if (cur === stop) {
      if (!pass) {
        earcutLinked(filterPoints(cur), triangles, minX, minY, invSize, 1);
      } else if (pass === 1) {
        const cured = cureLocalIntersections(filterPoints(cur) ?? cur, triangles);
        earcutLinked(cured, triangles, minX, minY, invSize, 2);
      } else if (pass === 2) {
        splitEarcut(cur, triangles, minX, minY, invSize);
      }
      break;
    }
  }
}

function splitEarcut(
  start: EarNode,
  triangles: number[],
  minX: number,
  minY: number,
  invSize: number,
): void {
  let a = start;
  do {
    let b = a.next.next;
    while (b !== a.prev) {
      if (a.i !== b.i && isValidDiagonal(a, b)) {
        let c = splitPolygon(a, b);
        a = filterPoints(a, a.next) ?? a;
        c = filterPoints(c, c.next) ?? c;
        earcutLinked(a, triangles, minX, minY, invSize, 0);
        earcutLinked(c, triangles, minX, minY, invSize, 0);
        return;
      }
      b = b.next;
    }
    a = a.next;
  } while (a !== start);
}

function pointInRing(pt: Point2D, ring: readonly Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    if (yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function triangulateOuterWithHoles(
  outer: readonly Point2D[],
  holes: readonly (readonly Point2D[])[],
  vertices: number[],
  indices: number[],
): void {
  const baseIdx = vertices.length / 2;
  for (const p of outer) {
    vertices.push(p.x, p.y);
  }
  let outerNode = linkedList(outer, baseIdx, true);
  if (!outerNode || outerNode.next === outerNode.prev) {
    return;
  }

  let nextIdx = baseIdx + outer.length;
  if (holes.length > 0) {
    const queue: EarNode[] = [];
    for (const h of holes) {
      for (const p of h) {
        vertices.push(p.x, p.y);
      }
      const list = linkedList(h, nextIdx, false);
      nextIdx += h.length;
      if (list) {
        if (list === list.next) list.steiner = true;
        queue.push(getLeftmost(list));
      }
    }
    queue.sort((a, b) => a.x - b.x || a.y - b.y);
    for (const hole of queue) {
      outerNode = eliminateHole(hole, outerNode);
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of outer) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const size = Math.max(maxX - minX, maxY - minY);
  const invSize = size > 1e-9 ? 32767 / size : 0;

  earcutLinked(outerNode, indices, minX, minY, invSize, 0);
}

/**
 * Triangulate one or more closed contours (with holes supported under `'evenodd'` or `'nonzero'`)
 * into an indexed 2D triangle mesh. Returns empty mesh for degenerate/collinear inputs.
 */
export function tessellateFill(
  contours: readonly (readonly Point2D[])[],
  fillRule: 'nonzero' | 'evenodd' = 'nonzero',
): TessellatedMesh {
  const validRings: { pts: Point2D[]; area: number }[] = [];
  for (const raw of contours) {
    const pts = cleanRing(raw);
    if (pts.length < 3) continue;
    const area = signedArea(pts);
    if (Math.abs(area) <= 1e-6) continue;
    validRings.push({ pts, area });
  }
  if (validRings.length === 0) {
    return EMPTY_MESH;
  }

  // Sort largest absolute area first so outer rings precede nested holes/islands.
  validRings.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));

  interface PolygonGroup {
    outer: Point2D[];
    outerSign: number;
    holes: Point2D[][];
  }

  const groups: PolygonGroup[] = [];
  const ringDepth = new Array<number>(validRings.length).fill(0);
  const parentOuterIdx = new Array<number>(validRings.length).fill(-1);

  for (let i = 0; i < validRings.length; i++) {
    const probe = validRings[i].pts[0];
    let depth = 0;
    let nearestParent = -1;
    for (let j = i - 1; j >= 0; j--) {
      if (pointInRing(probe, validRings[j].pts)) {
        depth++;
        if (nearestParent === -1) {
          nearestParent = j;
        }
      }
    }
    ringDepth[i] = depth;
    parentOuterIdx[i] = nearestParent;
  }

  const groupIndexByRing = new Map<number, number>();
  for (let i = 0; i < validRings.length; i++) {
    const r = validRings[i];
    const sign = Math.sign(r.area);
    if (fillRule === 'evenodd') {
      if (ringDepth[i] % 2 === 0) {
        groupIndexByRing.set(i, groups.length);
        groups.push({ outer: r.pts, outerSign: sign, holes: [] });
      } else {
        const parentGroup = groupIndexByRing.get(parentOuterIdx[i]);
        if (parentGroup !== undefined) {
          groups[parentGroup].holes.push(r.pts);
        }
      }
    } else {
      if (parentOuterIdx[i] === -1) {
        groupIndexByRing.set(i, groups.length);
        groups.push({ outer: r.pts, outerSign: sign, holes: [] });
      } else {
        // Walk up to nearest outer group
        let p = parentOuterIdx[i];
        while (p !== -1 && !groupIndexByRing.has(p)) {
          p = parentOuterIdx[p];
        }
        const gIdx = p !== -1 ? groupIndexByRing.get(p) : undefined;
        if (gIdx !== undefined) {
          if (sign !== groups[gIdx].outerSign) {
            groups[gIdx].holes.push(r.pts);
          }
          // Same sign inside nonzero outer is already filled; skip redundant overlap.
        } else {
          groupIndexByRing.set(i, groups.length);
          groups.push({ outer: r.pts, outerSign: sign, holes: [] });
        }
      }
    }
  }

  const vertices: number[] = [];
  const indices: number[] = [];
  for (const g of groups) {
    triangulateOuterWithHoles(g.outer, g.holes, vertices, indices);
  }

  if (indices.length === 0) {
    return EMPTY_MESH;
  }
  return {
    vertices: new Float32Array(vertices),
    indices: new Uint32Array(indices),
  };
}

// ---------------------------------------------------------------------------
// Stroke expansion (caps, joins, dashes)
// ---------------------------------------------------------------------------

function dedupePolyline(pts: readonly Point2D[]): Point2D[] {
  const out: Point2D[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-5) {
      out.push(p);
    }
  }
  return out;
}

function dashPolyline(
  pts: readonly Point2D[],
  closed: boolean,
  dashArray: readonly number[],
  dashOffset: number,
): Point2D[][] {
  const cleaned = dashArray.map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const pattern = cleaned.length % 2 === 0 ? cleaned : [...cleaned, ...cleaned];
  const totalLen = pattern.reduce((s, v) => s + v, 0);
  if (totalLen <= 1e-6 || pts.length < 2) {
    return [pts.slice()];
  }

  const segPts = closed ? [...pts, pts[0]] : pts;
  const safeOffset = Number.isFinite(dashOffset) ? dashOffset : 0;
  let offset = ((safeOffset % totalLen) + totalLen) % totalLen;
  let patIdx = 0;
  let drawing = true;
  while (offset >= pattern[patIdx]) {
    offset -= pattern[patIdx];
    patIdx = (patIdx + 1) % pattern.length;
    drawing = !drawing;
  }
  let remaining = pattern[patIdx] - offset;

  const out: Point2D[][] = [];
  let active: Point2D[] = drawing ? [segPts[0]] : [];

  for (let i = 0; i < segPts.length - 1; i++) {
    let cur = segPts[i];
    const next = segPts[i + 1];
    let segLen = Math.hypot(next.x - cur.x, next.y - cur.y);
    while (segLen > 1e-6) {
      if (remaining <= 1e-6) {
        patIdx = (patIdx + 1) % pattern.length;
        drawing = !drawing;
        remaining = pattern[patIdx];
        if (drawing) {
          active = [cur];
        } else if (active.length >= 2) {
          out.push(active);
          active = [];
        } else {
          active = [];
        }
        continue;
      }

      if (segLen <= remaining) {
        if (drawing) active.push(next);
        remaining -= segLen;
        segLen = 0;
      } else {
        const t = remaining / segLen;
        const mid = {
          x: cur.x + (next.x - cur.x) * t,
          y: cur.y + (next.y - cur.y) * t,
        };
        if (drawing) {
          active.push(mid);
          if (active.length >= 2) out.push(active);
          active = [];
        }
        cur = mid;
        segLen -= remaining;
        remaining = 0;
      }
    }
  }
  if (drawing && active.length >= 2) {
    out.push(active);
  }
  return out;
}

function pushTriangleFan(
  center: Point2D,
  pts: readonly Point2D[],
  vertices: number[],
  indices: number[],
): void {
  if (pts.length < 2) return;
  const cIdx = vertices.length / 2;
  vertices.push(center.x, center.y);
  const firstIdx = vertices.length / 2;
  for (const p of pts) {
    vertices.push(p.x, p.y);
  }
  for (let i = 0; i < pts.length - 1; i++) {
    indices.push(cIdx, firstIdx + i, firstIdx + i + 1);
  }
}

function addRoundArc(
  center: Point2D,
  from: Point2D,
  to: Point2D,
  radius: number,
  clockwise: boolean,
  vertices: number[],
  indices: number[],
): void {
  const a0 = Math.atan2(from.y - center.y, from.x - center.x);
  let a1 = Math.atan2(to.y - center.y, to.x - center.x);
  if (clockwise) {
    while (a1 < a0) a1 += Math.PI * 2;
  } else {
    while (a1 > a0) a1 -= Math.PI * 2;
  }
  const sweep = Math.abs(a1 - a0);
  const steps = Math.max(2, Math.min(16, Math.ceil(sweep / (Math.PI / 8))));
  const arcPts: Point2D[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    arcPts.push({ x: center.x + Math.cos(a) * radius, y: center.y + Math.sin(a) * radius });
  }
  pushTriangleFan(center, arcPts, vertices, indices);
}

/**
 * Expand polyline contours into an indexed triangle mesh for vector strokes,
 * supporting caps (`butt`/`round`/`square`), joins (`miter`/`round`/`bevel`), and dashes.
 */
export function tessellateStroke(
  contours: readonly (readonly Point2D[])[],
  closed: boolean,
  style: StrokeTessellationStyle,
): TessellatedMesh {
  if (!Number.isFinite(style.width) || style.width <= 0) {
    return EMPTY_MESH;
  }
  const halfW = style.width / 2;
  const cap = style.cap ?? 'butt';
  const join = style.join ?? 'miter';
  const miterLimit = Math.max(1, style.miterLimit ?? 4);

  const vertices: number[] = [];
  const indices: number[] = [];

  for (const rawContour of contours) {
    const base = dedupePolyline(rawContour);
    if (base.length < 2) continue;

    const pieces =
      style.dashArray && style.dashArray.length > 0
        ? dashPolyline(base, closed, style.dashArray, style.dashOffset ?? 0)
        : [base];
    const isDashed = Boolean(style.dashArray && style.dashArray.length > 0);

    for (const poly of pieces) {
      const n = poly.length;
      if (n < 2) continue;
      const isClosedPiece = closed && !isDashed && n >= 3;
      const segCount = isClosedPiece ? n : n - 1;

      const dirs: Point2D[] = [];
      const normals: Point2D[] = [];
      for (let i = 0; i < segCount; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % n];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        dirs.push({ x: ux, y: uy });
        normals.push({ x: -uy, y: ux });
      }

      // Segment quads
      for (let i = 0; i < segCount; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % n];
        const norm = normals[i];
        const nx = norm.x * halfW;
        const ny = norm.y * halfW;
        const baseV = vertices.length / 2;
        vertices.push(
          a.x + nx,
          a.y + ny,
          a.x - nx,
          a.y - ny,
          b.x + nx,
          b.y + ny,
          b.x - nx,
          b.y - ny,
        );
        indices.push(baseV, baseV + 1, baseV + 2, baseV + 1, baseV + 3, baseV + 2);
      }

      // Joins
      const joinStart = isClosedPiece ? 0 : 1;
      const joinEnd = isClosedPiece ? n : n - 1;
      for (let vi = joinStart; vi < joinEnd; vi++) {
        const prevSeg = (vi - 1 + segCount) % segCount;
        const nextSeg = vi % segCount;
        const n1 = normals[prevSeg];
        const n2 = normals[nextSeg];
        const d1 = dirs[prevSeg];
        const d2 = dirs[nextSeg];
        const p = poly[vi];

        const cross = d1.x * d2.y - d1.y * d2.x;
        if (Math.abs(cross) < 1e-5) continue;

        const outerSign = cross > 0 ? -1 : 1;
        const o1 = { x: p.x + n1.x * halfW * outerSign, y: p.y + n1.y * halfW * outerSign };
        const o2 = { x: p.x + n2.x * halfW * outerSign, y: p.y + n2.y * halfW * outerSign };

        if (join === 'bevel') {
          pushTriangleFan(p, [o1, o2], vertices, indices);
        } else if (join === 'round') {
          addRoundArc(p, o1, o2, halfW, cross < 0, vertices, indices);
        } else {
          // Miter
          const mx = n1.x + n2.x;
          const my = n1.y + n2.y;
          const mLen = Math.hypot(mx, my);
          const bisX = mLen > 1e-6 ? mx / mLen : n1.x;
          const bisY = mLen > 1e-6 ? my / mLen : n1.y;
          const denom = bisX * n1.x + bisY * n1.y;
          const miterLen = denom > 1e-4 ? halfW / denom : Number.POSITIVE_INFINITY;
          if (miterLen <= miterLimit * halfW) {
            const miterPt = {
              x: p.x + bisX * miterLen * outerSign,
              y: p.y + bisY * miterLen * outerSign,
            };
            pushTriangleFan(p, [o1, miterPt, o2], vertices, indices);
          } else {
            pushTriangleFan(p, [o1, o2], vertices, indices);
          }
        }
      }

      // Caps for open polylines
      if (!isClosedPiece) {
        const startPt = poly[0];
        const startDir = dirs[0];
        const startNorm = normals[0];
        const endPt = poly[n - 1];
        const endDir = dirs[segCount - 1];
        const endNorm = normals[segCount - 1];

        if (cap === 'square') {
          const sBase = vertices.length / 2;
          vertices.push(
            startPt.x + startNorm.x * halfW,
            startPt.y + startNorm.y * halfW,
            startPt.x - startNorm.x * halfW,
            startPt.y - startNorm.y * halfW,
            startPt.x - startDir.x * halfW + startNorm.x * halfW,
            startPt.y - startDir.y * halfW + startNorm.y * halfW,
            startPt.x - startDir.x * halfW - startNorm.x * halfW,
            startPt.y - startDir.y * halfW - startNorm.y * halfW,
          );
          indices.push(sBase, sBase + 1, sBase + 2, sBase + 1, sBase + 3, sBase + 2);

          const eBase = vertices.length / 2;
          vertices.push(
            endPt.x + endNorm.x * halfW,
            endPt.y + endNorm.y * halfW,
            endPt.x - endNorm.x * halfW,
            endPt.y - endNorm.y * halfW,
            endPt.x + endDir.x * halfW + endNorm.x * halfW,
            endPt.y + endDir.y * halfW + endNorm.y * halfW,
            endPt.x + endDir.x * halfW - endNorm.x * halfW,
            endPt.y + endDir.y * halfW - endNorm.y * halfW,
          );
          indices.push(eBase, eBase + 1, eBase + 2, eBase + 1, eBase + 3, eBase + 2);
        } else if (cap === 'round') {
          addRoundArc(
            startPt,
            { x: startPt.x + startNorm.x * halfW, y: startPt.y + startNorm.y * halfW },
            { x: startPt.x - startNorm.x * halfW, y: startPt.y - startNorm.y * halfW },
            halfW,
            true,
            vertices,
            indices,
          );
          addRoundArc(
            endPt,
            { x: endPt.x - endNorm.x * halfW, y: endPt.y - endNorm.y * halfW },
            { x: endPt.x + endNorm.x * halfW, y: endPt.y + endNorm.y * halfW },
            halfW,
            true,
            vertices,
            indices,
          );
        }
      }
    }
  }

  if (indices.length === 0) {
    return EMPTY_MESH;
  }
  return {
    vertices: new Float32Array(vertices),
    indices: new Uint32Array(indices),
  };
}

// ---------------------------------------------------------------------------
// WeakMap-backed node tessellation cache
// ---------------------------------------------------------------------------

function shapeToCommands(node: Extract<MeshCacheableNode, { kind: 'shape' }>): {
  readonly commands: readonly PathCommand[];
  readonly closed: boolean;
} {
  const w = Math.max(0, node.width);
  const h = Math.max(0, node.height);
  switch (node.shape) {
    case 'line':
      return {
        commands: [
          { kind: 'M', x: 0, y: 0 },
          { kind: 'L', x: w, y: h },
        ],
        closed: false,
      };
    case 'rect': {
      const r = Math.min(Math.max(0, node.cornerRadius ?? 0), w / 2, h / 2);
      if (r <= 1e-5) {
        return {
          commands: [
            { kind: 'M', x: 0, y: 0 },
            { kind: 'L', x: w, y: 0 },
            { kind: 'L', x: w, y: h },
            { kind: 'L', x: 0, y: h },
            { kind: 'Z' },
          ],
          closed: true,
        };
      }
      const k = 0.5522847498 * r;
      return {
        commands: [
          { kind: 'M', x: r, y: 0 },
          { kind: 'L', x: w - r, y: 0 },
          { kind: 'C', c1x: w - r + k, c1y: 0, c2x: w, c2y: r - k, x: w, y: r },
          { kind: 'L', x: w, y: h - r },
          { kind: 'C', c1x: w, c1y: h - r + k, c2x: w - r + k, c2y: h, x: w - r, y: h },
          { kind: 'L', x: r, y: h },
          { kind: 'C', c1x: r - k, c1y: h, c2x: 0, c2y: h - r + k, x: 0, y: h - r },
          { kind: 'L', x: 0, y: r },
          { kind: 'C', c1x: 0, c1y: r - k, c2x: r - k, c2y: 0, x: r, y: 0 },
          { kind: 'Z' },
        ],
        closed: true,
      };
    }
    case 'ellipse': {
      const rx = w / 2;
      const ry = h / 2;
      const kx = 0.5522847498 * rx;
      const ky = 0.5522847498 * ry;
      return {
        commands: [
          { kind: 'M', x: rx, y: 0 },
          { kind: 'C', c1x: rx + kx, c1y: 0, c2x: w, c2y: ry - ky, x: w, y: ry },
          { kind: 'C', c1x: w, c1y: ry + ky, c2x: rx + kx, c2y: h, x: rx, y: h },
          { kind: 'C', c1x: rx - kx, c1y: h, c2x: 0, c2y: ry + ky, x: 0, y: ry },
          { kind: 'C', c1x: 0, c1y: ry - ky, c2x: rx - kx, c2y: 0, x: rx, y: 0 },
          { kind: 'Z' },
        ],
        closed: true,
      };
    }
    case 'polygon': {
      const sides = Math.max(3, Math.round(node.sides ?? 5));
      const rx = w / 2;
      const ry = h / 2;
      const cmds: PathCommand[] = [];
      for (let i = 0; i < sides; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI * 2) / sides;
        const px = rx + Math.cos(ang) * rx;
        const py = ry + Math.sin(ang) * ry;
        cmds.push(i === 0 ? { kind: 'M', x: px, y: py } : { kind: 'L', x: px, y: py });
      }
      cmds.push({ kind: 'Z' });
      return { commands: cmds, closed: true };
    }
  }
}

function serializeStrokeKey(stroke: StrokeTessellationStyle | null): string {
  if (!stroke || stroke.width <= 0) return 'none';
  const dash = stroke.dashArray ? stroke.dashArray.join(',') : '';
  return `${stroke.width}:${stroke.cap ?? 'butt'}:${stroke.join ?? 'miter'}:${stroke.miterLimit ?? 4}:${dash}:${stroke.dashOffset ?? 0}`;
}

const pathMeshCache = new WeakMap<readonly PathCommand[], Map<string, CachedNodeMesh>>();
const shapeMeshCache = new Map<string, CachedNodeMesh>();
const MAX_SHAPE_CACHE_ENTRIES = 1024;

/**
 * Retrieve or build tessellated fill and stroke meshes for a `PathNode` or `ShapeNode`,
 * cached by immutable geometry + stroke key so pan/drag/rotate never re-tessellates.
 */
export function getCachedNodeMesh(node: MeshCacheableNode): CachedNodeMesh {
  const hasFill = node.fill !== null && node.fill !== undefined;
  const strokeKey = serializeStrokeKey(node.stroke);

  if (node.kind === 'path') {
    let byParams = pathMeshCache.get(node.commands);
    if (!byParams) {
      byParams = new Map();
      pathMeshCache.set(node.commands, byParams);
    }
    const key = `${node.width}:${node.height}:${node.viewBox.width}:${node.viewBox.height}:${node.closed ? 1 : 0}:${node.fillRule}:${hasFill ? 1 : 0}:${strokeKey}`;
    const cached = byParams.get(key);
    if (cached) {
      return cached;
    }

    const sx = node.viewBox.width > 0 ? node.width / node.viewBox.width : 0;
    const sy = node.viewBox.height > 0 ? node.height / node.viewBox.height : 0;
    const scaledCmds =
      sx > 0 && sy > 0 ? scalePathCommands(node.commands, sx, sy) : [];
    const contours = flattenPathContours(scaledCmds, 0.5).map((c) => c.points);
    const fill =
      hasFill && contours.length > 0 ? tessellateFill(contours, node.fillRule) : EMPTY_MESH;
    const stroke =
      node.stroke && node.stroke.width > 0 && contours.length > 0
        ? tessellateStroke(contours, node.closed, node.stroke)
        : EMPTY_MESH;
    const entry: CachedNodeMesh = { fill, stroke };
    byParams.set(key, entry);
    return entry;
  }

  const key = `${node.shape}:${node.width}:${node.height}:${node.cornerRadius ?? 0}:${node.sides ?? 0}:${hasFill ? 1 : 0}:${strokeKey}`;
  const cached = shapeMeshCache.get(key);
  if (cached) {
    return cached;
  }
  const { commands, closed } = shapeToCommands(node);
  const contours = flattenPathContours(commands, 0.5).map((c) => c.points);
  const fill =
    hasFill && node.shape !== 'line' && contours.length > 0
      ? tessellateFill(contours, 'nonzero')
      : EMPTY_MESH;
  const stroke =
    node.stroke && node.stroke.width > 0 && contours.length > 0
      ? tessellateStroke(contours, closed, node.stroke)
      : EMPTY_MESH;
  const entry: CachedNodeMesh = { fill, stroke };
  if (shapeMeshCache.size >= MAX_SHAPE_CACHE_ENTRIES) {
    const oldest = shapeMeshCache.keys().next().value;
    if (oldest !== undefined) shapeMeshCache.delete(oldest);
  }
  shapeMeshCache.set(key, entry);
  return entry;
}
