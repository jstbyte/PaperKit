import { colorToPremultipliedFloat4, parseColor } from '../../utils/color.ts';
import type { BitmapLike } from '../assets/types.ts';
import type { ClearColorInput, OverlayPrimitive } from './types.ts';

const DEFAULT_CLEAR_COLOR: readonly [number, number, number, number] = [0.94, 0.95, 0.96, 1];

/**
 * Resolve `ClearColorInput` (CSS string, `[r, g, b, a]` straight float tuple, `null`,
 * or `undefined`) into premultiplied `[r, g, b, a]` floats in `[0..1]`.
 */
export function resolveClearColorRgba(
  clearColor?: ClearColorInput,
): readonly [number, number, number, number] {
  if (clearColor === undefined) {
    return DEFAULT_CLEAR_COLOR;
  }
  if (clearColor === null) {
    return [0, 0, 0, 0];
  }
  if (typeof clearColor === 'string') {
    const parsed = parseColor(clearColor);
    if (!parsed || parsed.a === 0) return [0, 0, 0, 0];
    const f = colorToPremultipliedFloat4(parsed, 1);
    return [f[0], f[1], f[2], f[3]];
  }
  const a = Math.min(1, Math.max(0, clearColor[3] ?? 1));
  if (a <= 0) return [0, 0, 0, 0];
  const r = Math.min(1, Math.max(0, clearColor[0] ?? 0)) * a;
  const g = Math.min(1, Math.max(0, clearColor[1] ?? 0)) * a;
  const b = Math.min(1, Math.max(0, clearColor[2] ?? 0)) * a;
  return [r, g, b, a];
}

export interface RasterizedTextOverlay {
  readonly bitmap: BitmapLike;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

type TextOverlayPrimitive = Extract<OverlayPrimitive, { kind: 'text' }>;

interface TextRenderEntry {
  readonly bitmap: BitmapLike;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

const textCache = new Map<string, TextRenderEntry>();

function computeAlignedOffsets(
  logicalWidth: number,
  logicalHeight: number,
  align: TextOverlayPrimitive['align'],
  baseline: TextOverlayPrimitive['baseline'],
  padding: number,
): { readonly offsetX: number; readonly offsetY: number } {
  const offsetX =
    align === 'center'
      ? -logicalWidth / 2
      : align === 'right'
        ? -logicalWidth
        : 0;
  const offsetY =
    baseline === 'middle'
      ? -logicalHeight / 2
      : baseline === 'bottom'
        ? -logicalHeight
        : baseline === 'alphabetic'
          ? -(logicalHeight - padding) * 0.8 - padding
          : 0;
  return { offsetX, offsetY };
}

function drawRoundedRectPath(
  ctx: OffscreenCanvasRenderingContext2D,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(Math.max(0, r), w / 2, h / 2);
  ctx.beginPath();
  if (radius <= 0.1) {
    ctx.rect(0, 0, w, h);
    return;
  }
  ctx.moveTo(radius, 0);
  ctx.lineTo(w - radius, 0);
  ctx.quadraticCurveTo(w, 0, w, radius);
  ctx.lineTo(w, h - radius);
  ctx.quadraticCurveTo(w, h, w - radius, h);
  ctx.lineTo(radius, h);
  ctx.quadraticCurveTo(0, h, 0, h - radius);
  ctx.lineTo(0, radius);
  ctx.quadraticCurveTo(0, 0, radius, 0);
  ctx.closePath();
}

/**
 * Rasterize a declarative `'text'` `OverlayPrimitive` into a cached `BitmapLike`
 * with logical dimensions and anchor offsets for GPU quad rendering.
 */
export function rasterizeTextOverlay(
  ov: TextOverlayPrimitive,
  scale: number = 1,
): RasterizedTextOverlay | null {
  if (!ov.text) return null;
  const fontSize = Math.max(4, ov.fontSize ?? 12);
  const fontFamily = ov.fontFamily ?? 'sans-serif';
  const fontWeight = ov.fontWeight ?? '500';
  const color = ov.color ?? '#0f172a';
  const bg = ov.backgroundColor ?? null;
  const padding = Math.max(0, ov.padding ?? (bg ? 4 : 0));
  const radius = Math.max(0, ov.borderRadius ?? 4);
  const safeScale = Math.round(Math.min(4, Math.max(1, scale)) * 4) / 4;
  const align = ov.align ?? 'left';
  const baseline = ov.baseline ?? 'top';

  const key = `${ov.text}|${fontSize}|${fontFamily}|${fontWeight}|${color}|${bg ?? ''}|${padding}|${radius}|${safeScale}`;
  let cached = textCache.get(key);
  if (!cached) {
    if (typeof OffscreenCanvas !== 'undefined') {
      const probe = new OffscreenCanvas(1, 1);
      const pctx = probe.getContext('2d');
      if (pctx) {
        const font = `${fontWeight} ${fontSize}px ${fontFamily}`;
        pctx.font = font;
        const metrics = pctx.measureText(ov.text);
        const textW = Math.max(1, Math.ceil(metrics.width));
        const ascent = metrics.actualBoundingBoxAscent || fontSize * 0.8;
        const descent = metrics.actualBoundingBoxDescent || fontSize * 0.25;
        const textH = Math.max(Math.ceil(fontSize * 1.25), Math.ceil(ascent + descent));
        const logicalWidth = Math.ceil(textW + padding * 2);
        const logicalHeight = Math.ceil(textH + padding * 2);
        const pxW = Math.max(1, Math.ceil(logicalWidth * safeScale));
        const pxH = Math.max(1, Math.ceil(logicalHeight * safeScale));

        const canvas = new OffscreenCanvas(pxW, pxH);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.scale(safeScale, safeScale);
          if (bg) {
            ctx.fillStyle = bg;
            drawRoundedRectPath(ctx, logicalWidth, logicalHeight, radius);
            ctx.fill();
          }
          ctx.font = font;
          ctx.fillStyle = color;
          ctx.textBaseline = 'top';
          ctx.textAlign = 'left';
          ctx.fillText(ov.text, padding, padding);
          const imgData = ctx.getImageData(0, 0, pxW, pxH);
          cached = {
            bitmap: {
              width: pxW,
              height: pxH,
              data: new Uint8Array(
                imgData.data.buffer,
                imgData.data.byteOffset,
                imgData.data.byteLength,
              ),
            } as BitmapLike,
            logicalWidth,
            logicalHeight,
          };
        }
      }
    }

    if (!cached) {
      // Deterministic Node/headless fallback when OffscreenCanvas is unavailable
      const logicalWidth = Math.max(8, Math.ceil(ov.text.length * fontSize * 0.6 + padding * 2));
      const logicalHeight = Math.max(8, Math.ceil(fontSize * 1.25 + padding * 2));
      const pxW = Math.max(1, Math.ceil(logicalWidth * safeScale));
      const pxH = Math.max(1, Math.ceil(logicalHeight * safeScale));
      const parsed = parseColor(bg ?? color) ?? { r: 15, g: 23, b: 42, a: 255 };
      const data = new Uint8Array(pxW * pxH * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = parsed.r;
        data[i + 1] = parsed.g;
        data[i + 2] = parsed.b;
        data[i + 3] = parsed.a;
      }
      cached = {
        bitmap: { width: pxW, height: pxH, data } as BitmapLike,
        logicalWidth,
        logicalHeight,
      };
    }

    if (textCache.size >= 256) {
      const oldest = textCache.keys().next().value;
      if (oldest !== undefined) textCache.delete(oldest);
    }
    textCache.set(key, cached);
  }

  const { offsetX, offsetY } = computeAlignedOffsets(
    cached.logicalWidth,
    cached.logicalHeight,
    align,
    baseline,
    padding,
  );
  return {
    bitmap: cached.bitmap,
    logicalWidth: cached.logicalWidth,
    logicalHeight: cached.logicalHeight,
    offsetX,
    offsetY,
  };
}
