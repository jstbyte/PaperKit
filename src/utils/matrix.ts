import type { Point2D } from './geo.ts';

/**
 * Column-major 2D affine matrix `[a, b, c, d, tx, ty]`:
 * `x' = a * x + c * y + tx`
 * `y' = b * x + d * y + ty`
 */
export type Mat2D = readonly [number, number, number, number, number, number];

/** Identity 2D affine matrix. */
export const IDENTITY_MAT2D: Mat2D = [1, 0, 0, 1, 0, 0];

/** Node transform fields required to compose a local-to-world 2D matrix. */
export interface NodeTransformLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotationDeg: number;
  readonly flipX: boolean;
  readonly flipY: boolean;
}

/** Decomposed affine transform components. */
export interface DecomposedMat2D {
  readonly tx: number;
  readonly ty: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly skewX: number;
}

/** Multiply two 2D affine matrices (`m1 * m2`). */
export function multiplyMat2D(m1: Mat2D, m2: Mat2D): Mat2D {
  const [a1, b1, c1, d1, tx1, ty1] = m1;
  const [a2, b2, c2, d2, tx2, ty2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * tx2 + c1 * ty2 + tx1,
    b1 * tx2 + d1 * ty2 + ty1,
  ];
}

/** Invert a 2D affine matrix, returning `null` if singular. */
export function invertMat2D(m: Mat2D): Mat2D | null {
  const [a, b, c, d, tx, ty] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return null;
  }
  const invDet = 1 / det;
  return [
    d * invDet,
    -b * invDet,
    -c * invDet,
    a * invDet,
    (c * ty - d * tx) * invDet,
    (b * tx - a * ty) * invDet,
  ];
}

/** Transform a 2D point by affine matrix `m`. */
export function transformPoint(m: Mat2D, p: Point2D): Point2D {
  return {
    x: m[0] * p.x + m[2] * p.y + m[4],
    y: m[1] * p.x + m[3] * p.y + m[5],
  };
}

/**
 * Compose local `[0..width, 0..height]` -> world transform for a scene node,
 * flipping and rotating around its geometric center `(x + width/2, y + height/2)`.
 */
export function composeNodeMatrix(node: NodeTransformLike): Mat2D {
  const hw = node.width / 2;
  const hh = node.height / 2;
  const cx = node.x + hw;
  const cy = node.y + hh;
  const sx = node.flipX ? -1 : 1;
  const sy = node.flipY ? -1 : 1;
  const rad = (node.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // R * S
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;

  // T(cx, cy) * R * S * T(-hw, -hh)
  const tx = cx - (a * hw + c * hh);
  const ty = cy - (b * hw + d * hh);

  return [a, b, c, d, tx, ty];
}

/** Decompose an affine matrix into translation, scale, rotation (degrees), and skew. */
export function decomposeMat2D(m: Mat2D): DecomposedMat2D {
  const [a, b, c, d, tx, ty] = m;
  const scaleX = Math.hypot(a, b);
  const det = a * d - b * c;
  let scaleY = Math.hypot(c, d);
  if (det < 0) {
    scaleY = -scaleY;
  }

  const rotationRad = scaleX > 1e-12 ? Math.atan2(b, a) : 0;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const unrotatedC = cos * c + sin * d;
  const unrotatedD = -sin * c + cos * d;
  const skewX = Math.abs(unrotatedD) > 1e-12 ? Math.atan2(unrotatedC, unrotatedD) : 0;

  return {
    tx,
    ty,
    scaleX,
    scaleY,
    rotationDeg: (rotationRad * 180) / Math.PI,
    skewX,
  };
}
