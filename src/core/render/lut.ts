import type {
  ColorConfig,
  CurvesConfig,
  CurvesPoint,
  FilterEffect,
} from '../document/types.ts';

/** Extracted non-LUT color adjustment scalars applied in shader / pixel pass. */
export interface ColorAdjustParams {
  readonly saturation: number;
}

const LUT_CACHE = new WeakMap<readonly FilterEffect[], Uint8Array>();

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(255, Math.max(0, Math.round(v)));
}

/**
 * Build a 256-entry `[0..1]` monotonic Fritsch-Carlson cubic spline lookup table
 * from control points sorted by `x`.
 */
function evaluateMonotonicSpline(points: readonly CurvesPoint[] | undefined): Uint8Array | null {
  if (!points || points.length === 0) return null;

  const sorted = [...points]
    .map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }))
    .sort((a, b) => a.x - b.x);

  // Deduplicate identical x entries
  const pts: { x: number; y: number }[] = [];
  for (const p of sorted) {
    if (pts.length === 0 || p.x - pts[pts.length - 1].x > 1e-5) {
      pts.push(p);
    } else {
      pts[pts.length - 1] = p;
    }
  }
  if (pts.length === 0) return null;

  if (pts[0].x > 0) pts.unshift({ x: 0, y: pts[0].y });
  if (pts[pts.length - 1].x < 1) pts.push({ x: 1, y: pts[pts.length - 1].y });

  const n = pts.length;
  const out = new Uint8Array(256);
  if (n === 1) {
    out.fill(clampByte(pts[0].y * 255));
    return out;
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const m: number[] = new Array<number>(n).fill(0);
  const slopes: number[] = [];

  for (let i = 0; i < n - 1; i++) {
    const dxi = Math.max(1e-6, pts[i + 1].x - pts[i].x);
    const dyi = pts[i + 1].y - pts[i].y;
    dx.push(dxi);
    dy.push(dyi);
    slopes.push(dyi / dxi);
  }

  m[0] = slopes[0];
  m[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      m[i] = (w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]);
    }
  }

  // Fritsch-Carlson overshoot clamping
  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i];
    if (Math.abs(s) < 1e-6) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / s;
      const b = m[i + 1] / s;
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * s;
        m[i + 1] = t * b * s;
      }
    }
  }

  let seg = 0;
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    while (seg < n - 2 && x > pts[seg + 1].x) {
      seg++;
    }
    const h = dx[seg];
    const t = clamp01((x - pts[seg].x) / h);
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const y =
      h00 * pts[seg].y +
      h10 * h * m[seg] +
      h01 * pts[seg + 1].y +
      h11 * h * m[seg + 1];
    out[i] = clampByte(clamp01(y) * 255);
  }
  return out;
}

function applyCurvesConfig(
  rTable: Uint8Array,
  gTable: Uint8Array,
  bTable: Uint8Array,
  curves: CurvesConfig,
): void {
  const chR = evaluateMonotonicSpline(curves.r);
  const chG = evaluateMonotonicSpline(curves.g);
  const chB = evaluateMonotonicSpline(curves.b);
  const master = evaluateMonotonicSpline(curves.rgb);

  for (let i = 0; i < 256; i++) {
    let rv = rTable[i];
    let gv = gTable[i];
    let bv = bTable[i];
    if (chR) rv = chR[rv];
    if (chG) gv = chG[gv];
    if (chB) bv = chB[bv];
    if (master) {
      rv = master[rv];
      gv = master[gv];
      bv = master[bv];
    }
    rTable[i] = rv;
    gTable[i] = gv;
    bTable[i] = bv;
  }
}

function applyColorConfig(
  rTable: Uint8Array,
  gTable: Uint8Array,
  bTable: Uint8Array,
  color: ColorConfig,
): void {
  const expScale = Math.pow(2, color.exposure ?? 0);
  const contrastFactor = 1 + (color.contrast ?? 0);
  const temp = (color.temperature ?? 0) * 0.2;
  const tint = (color.tint ?? 0) * 0.15;

  const adjust = (vByte: number, bias: number): number => {
    let v = (vByte / 255) * expScale;
    v = (v - 0.5) * contrastFactor + 0.5 + bias;
    return clampByte(clamp01(v) * 255);
  };

  for (let i = 0; i < 256; i++) {
    rTable[i] = adjust(rTable[i], temp + tint * 0.5);
    gTable[i] = adjust(gTable[i], -tint);
    bTable[i] = adjust(bTable[i], -temp + tint * 0.5);
  }
}

/**
 * Build a 256x1 RGBA8 lookup table (`Uint8Array` of length `1024`) combining
 * all `'curves'` and `'color'` filters in `filters`, memoized by `filters` identity.
 */
export function buildFilterLut(filters: readonly FilterEffect[]): Uint8Array {
  const cached = LUT_CACHE.get(filters);
  if (cached) return cached;

  const rTable = new Uint8Array(256);
  const gTable = new Uint8Array(256);
  const bTable = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    rTable[i] = i;
    gTable[i] = i;
    bTable[i] = i;
  }

  for (const f of filters) {
    if (f.kind === 'curves' && 'curves' in f) {
      applyCurvesConfig(rTable, gTable, bTable, f.curves as CurvesConfig);
    } else if (f.kind === 'color' && 'color' in f) {
      applyColorConfig(rTable, gTable, bTable, f.color as ColorConfig);
    }
  }

  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const o = i * 4;
    lut[o] = rTable[i];
    lut[o + 1] = gTable[i];
    lut[o + 2] = bTable[i];
    lut[o + 3] = 255;
  }
  LUT_CACHE.set(filters, lut);
  return lut;
}

/** Extract combined saturation multiplier across `'color'` filters. */
export function extractColorAdjustParams(
  filters: readonly FilterEffect[],
): ColorAdjustParams {
  let saturation = 1;
  for (const f of filters) {
    if (f.kind === 'color' && 'color' in f) {
      const cfg = f.color as ColorConfig;
      if (typeof cfg.saturation === 'number' && Number.isFinite(cfg.saturation)) {
        saturation *= Math.max(0, 1 + cfg.saturation);
      }
    }
  }
  return { saturation };
}

/** Apply a 256x4 RGBA8 LUT (and optional saturation) in-place to an RGBA pixel buffer. */
export function applyLutToRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  lut: Uint8Array,
  saturation: number = 1,
): void {
  const doSat = Math.abs(saturation - 1) > 1e-4;
  for (let i = 0; i < rgba.length; i += 4) {
    let r = lut[rgba[i] * 4];
    let g = lut[rgba[i + 1] * 4 + 1];
    let b = lut[rgba[i + 2] * 4 + 2];
    if (doSat) {
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clampByte(lum + (r - lum) * saturation);
      g = clampByte(lum + (g - lum) * saturation);
      b = clampByte(lum + (b - lum) * saturation);
    }
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
  }
}
