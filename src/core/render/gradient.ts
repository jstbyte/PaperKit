import { colorToFloat4, parseColor } from '../../utils/color.ts';
import type { GradientStop, Paint } from '../document/types.ts';

/** Sanitized, sorted gradient stop with `[0..1]` RGBA channels. */
export interface NormalizedGradientStop {
  readonly offset: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  readonly cssColor: string;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

/**
 * Normalize, clamp, and stably sort `GradientStop` entries by offset `[0..1]`.
 * Invalid color strings are skipped so downstream shaders/exporters never see `NaN`.
 */
export function normalizeGradientStops(
  stops: readonly GradientStop[],
): NormalizedGradientStop[] {
  const out: NormalizedGradientStop[] = [];
  for (const s of stops) {
    const parsed = parseColor(s.color);
    if (!parsed) continue;
    const offset = clamp01(s.offset);
    const [r, g, b, a] = colorToFloat4(parsed, clamp01(s.opacity ?? 1));
    const cssColor =
      a >= 0.999
        ? `rgb(${parsed.r}, ${parsed.g}, ${parsed.b})`
        : `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${Number(a.toFixed(4))})`;
    out.push({ offset, r, g, b, a, cssColor });
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}

/** Stable cache key for a list of `GradientStop`s. */
export function serializeGradientStopsKey(stops: readonly GradientStop[]): string {
  return stops
    .map((s) => `${clamp01(s.offset).toFixed(4)}:${s.color}:${clamp01(s.opacity ?? 1).toFixed(4)}`)
    .join('|');
}

function sampleNormalizedStopsPremul(
  stops: readonly NormalizedGradientStop[],
  t: number,
  opacity: number,
): readonly [number, number, number, number] {
  if (stops.length === 0) return [0, 0, 0, 0];
  const clampedT = clamp01(t);

  if (stops.length === 1 || clampedT <= stops[0].offset) {
    const s = stops[0];
    const a = s.a * opacity;
    return [s.r * a, s.g * a, s.b * a, a];
  }
  const last = stops[stops.length - 1];
  if (clampedT >= last.offset) {
    const a = last.a * opacity;
    return [last.r * a, last.g * a, last.b * a, a];
  }

  for (let i = 0; i < stops.length - 1; i++) {
    const aStop = stops[i];
    const bStop = stops[i + 1];
    if (clampedT <= bStop.offset) {
      const span = bStop.offset - aStop.offset;
      if (span <= 1e-6) {
        // Hard color step at duplicate offsets: pick right-hand stop once t reaches offset
        const pick = clampedT >= bStop.offset ? bStop : aStop;
        const pa = pick.a * opacity;
        return [pick.r * pa, pick.g * pa, pick.b * pa, pa];
      }
      const u = (clampedT - aStop.offset) / span;
      const a0 = aStop.a * opacity;
      const a1 = bStop.a * opacity;
      const pr = aStop.r * a0 * (1 - u) + bStop.r * a1 * u;
      const pg = aStop.g * a0 * (1 - u) + bStop.g * a1 * u;
      const pb = aStop.b * a0 * (1 - u) + bStop.b * a1 * u;
      const pa = a0 * (1 - u) + a1 * u;
      return [pr, pg, pb, pa];
    }
  }

  const a = last.a * opacity;
  return [last.r * a, last.g * a, last.b * a, a];
}

/**
 * Rasterize `stops` into a `256x1` premultiplied RGBA8 lookup ramp.
 * Handles 0 stops (transparent), 1 stop (constant), and duplicate offsets without `NaN`.
 */
export function buildGradientRampRgba(
  stops: readonly GradientStop[],
  opacity: number = 1,
): Uint8Array {
  const data = new Uint8Array(256 * 4);
  const norm = normalizeGradientStops(stops);
  if (norm.length === 0 || opacity <= 0) return data;

  const safeOpacity = clamp01(opacity);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const [pr, pg, pb, pa] = sampleNormalizedStopsPremul(norm, t, safeOpacity);
    const o = i * 4;
    data[o] = Math.min(255, Math.max(0, Math.round(pr * 255)));
    data[o + 1] = Math.min(255, Math.max(0, Math.round(pg * 255)));
    data[o + 2] = Math.min(255, Math.max(0, Math.round(pb * 255)));
    data[o + 3] = Math.min(255, Math.max(0, Math.round(pa * 255)));
  }
  return data;
}

/**
 * Evaluate a linear or radial gradient `Paint` at local pixel `(localX, localY)` inside
 * `[0..boxW, 0..boxH]`, returning straight `[r, g, b, a]` bytes `[0..255]`.
 */
export function evaluateGradientPaintRgba(
  paint: Exclude<Paint, { kind: 'solid' }>,
  localX: number,
  localY: number,
  boxW: number,
  boxH: number,
  opacity: number = 1,
): readonly [number, number, number, number] {
  const norm = normalizeGradientStops(paint.stops);
  const safeOp = clamp01(opacity * (paint.opacity ?? 1));
  if (norm.length === 0 || safeOp <= 0) return [0, 0, 0, 0];

  let t: number;
  if (paint.kind === 'linear-gradient') {
    const x0 = paint.x0 * boxW;
    const y0 = paint.y0 * boxH;
    const x1 = paint.x1 * boxW;
    const y1 = paint.y1 * boxH;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lenSq = dx * dx + dy * dy;
    t = lenSq > 1e-8 ? clamp01(((localX - x0) * dx + (localY - y0) * dy) / lenSq) : 0;
  } else {
    const cx = paint.cx * boxW;
    const cy = paint.cy * boxH;
    const r = Math.max(0, paint.r) * Math.max(boxW, boxH);
    const dist = Math.hypot(localX - cx, localY - cy);
    t = r > 1e-6 ? clamp01(dist / r) : 1;
  }

  const [pr, pg, pb, pa] = sampleNormalizedStopsPremul(norm, t, safeOp);
  if (pa <= 1e-6) return [0, 0, 0, 0];
  return [
    Math.min(255, Math.max(0, Math.round((pr / pa) * 255))),
    Math.min(255, Math.max(0, Math.round((pg / pa) * 255))),
    Math.min(255, Math.max(0, Math.round((pb / pa) * 255))),
    Math.min(255, Math.max(0, Math.round(pa * 255))),
  ];
}
