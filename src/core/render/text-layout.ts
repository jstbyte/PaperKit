import { parseColor } from '../../utils/color.ts';
import type { BitmapLike } from '../assets/types.ts';
import type { Paint, TextNode } from '../document/types.ts';
import { normalizeGradientStops } from './gradient.ts';

/** Result of deterministic multi-line word wrapping for a `TextNode`. */
export interface TextLayoutResult {
  readonly lines: readonly string[];
  readonly lineHeightPx: number;
  readonly contentHeightPx: number;
}

/** Rasterized high-DPI bitmap and logical dimensions for a `TextNode`. */
export interface RasterizedTextNode {
  readonly bitmap: BitmapLike;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

const MAX_TEXT_NODE_CACHE = 256;
const textNodeCache = new Map<string, RasterizedTextNode>();

let measureCtx: OffscreenCanvasRenderingContext2D | null = null;
let measureCtxCtor: typeof OffscreenCanvas | undefined;
function getMeasureContext(): OffscreenCanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas === 'undefined') {
    measureCtx = null;
    measureCtxCtor = undefined;
    return null;
  }
  if (measureCtxCtor === OffscreenCanvas && measureCtx) {
    return measureCtx;
  }
  measureCtxCtor = OffscreenCanvas;
  try {
    const osc = new OffscreenCanvas(1, 1);
    const ctx = osc.getContext('2d');
    measureCtx = ctx && typeof ctx.measureText === 'function' ? ctx : null;
  } catch {
    measureCtx = null;
  }
  return measureCtx;
}

/** Build a CSS `font` shorthand string from `TextNode` font properties. */
export function buildTextCanvasFont(
  node: Pick<TextNode, 'fontStyle' | 'fontWeight' | 'fontSize' | 'fontFamily'>,
): string {
  const style = node.fontStyle === 'italic' ? 'italic' : 'normal';
  const weight = String(node.fontWeight ?? 'normal');
  const size = Math.max(1, node.fontSize);
  const family = node.fontFamily || 'sans-serif';
  return `${style} ${weight} ${size}px ${family}`;
}

function estimateCharWidth(ch: string, fontSize: number, bold: boolean): number {
  const factor = bold ? 1.06 : 1;
  if (ch === ' ') return fontSize * 0.32 * factor;
  if ('ilIjtfr.,;:\'"|!'.includes(ch)) return fontSize * 0.34 * factor;
  if ('MWmw@%#&'.includes(ch)) return fontSize * 0.82 * factor;
  return fontSize * 0.56 * factor;
}

/**
 * Measure the width of `text` in canonical `px` using `OffscreenCanvas` when
 * available or deterministic glyph metrics in headless Node environments.
 */
export function measureTextLineWidth(
  text: string,
  node: Pick<TextNode, 'fontStyle' | 'fontWeight' | 'fontSize' | 'fontFamily' | 'letterSpacing'>,
): number {
  if (text.length === 0) return 0;
  const fontSize = Math.max(1, node.fontSize);
  const spacing = Number.isFinite(node.letterSpacing) ? node.letterSpacing : 0;
  const extraSpacing = Math.max(0, text.length - 1) * spacing;

  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = buildTextCanvasFont(node);
    const measured = ctx.measureText(text).width;
    if (Number.isFinite(measured)) {
      return Math.max(0, measured + extraSpacing);
    }
  }

  const bold =
    node.fontWeight === 'bold' ||
    (typeof node.fontWeight === 'number' && node.fontWeight >= 600);
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    sum += estimateCharWidth(text[i], fontSize, bold);
  }
  return Math.max(0, sum + extraSpacing);
}

/**
 * Wrap `node.text` into deterministic lines fitting within `node.width`,
 * honoring explicit `\n` breaks and splitting long unbroken words.
 */
export function layoutTextLines(node: TextNode): TextLayoutResult {
  const fontSize = Math.max(1, node.fontSize);
  const lineHeightPx = fontSize * Math.max(0.5, Number.isFinite(node.lineHeight) ? node.lineHeight : 1.25);
  const maxWidth = Math.max(1, node.width);
  const paragraphs = (node.text ?? '').split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      lines.push('');
      continue;
    }
    const words = para.split(/(\s+)/).filter((part) => part.length > 0);
    let current = '';

    const pushCurrent = (): void => {
      if (current.length > 0) {
        lines.push(current.replace(/\s+$/, ''));
        current = '';
      }
    };

    for (const token of words) {
      const isSpace = /^\s+$/.test(token);
      if (isSpace) {
        if (current.length > 0 && measureTextLineWidth(current + token, node) <= maxWidth) {
          current += token;
        }
        continue;
      }

      const candidate = current + token;
      if (measureTextLineWidth(candidate, node) <= maxWidth) {
        current = candidate;
        continue;
      }

      pushCurrent();

      if (measureTextLineWidth(token, node) <= maxWidth) {
        current = token;
        continue;
      }

      // Break long unbroken word character-by-character
      let chunk = '';
      for (let i = 0; i < token.length; i++) {
        const ch = token[i];
        const next = chunk + ch;
        if (chunk.length > 0 && measureTextLineWidth(next, node) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    }

    if (current.length > 0) {
      lines.push(current.replace(/\s+$/, ''));
    }
  }

  if (lines.length === 0) {
    lines.push('');
  }

  return {
    lines,
    lineHeightPx,
    contentHeightPx: lines.length * lineHeightPx,
  };
}

function resolveCanvas2DFill(
  ctx: OffscreenCanvasRenderingContext2D,
  paint: Paint,
  width: number,
  height: number,
): string | CanvasGradient | null {
  if (paint.kind === 'solid') {
    const parsed = parseColor(paint.color);
    if (!parsed || parsed.a === 0) return null;
    const alpha = (parsed.a / 255) * Math.min(1, Math.max(0, paint.opacity ?? 1));
    return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${Number(alpha.toFixed(4))})`;
  }
  const norm = normalizeGradientStops(paint.stops);
  if (norm.length === 0) return null;
  const paintOpacity = Math.min(1, Math.max(0, paint.opacity ?? 1));
  if (paint.kind === 'linear-gradient') {
    const x0 = paint.x0 * width;
    const y0 = paint.y0 * height;
    const x1 = paint.x1 * width;
    const y1 = paint.y1 * height;
    if ((x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0) <= 1e-8) {
      return norm[0].cssColor;
    }
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    for (const s of norm) {
      const parsed = parseColor(s.cssColor);
      const a = (parsed ? parsed.a / 255 : s.a) * paintOpacity;
      g.addColorStop(s.offset, `rgba(${Math.round(s.r * 255)}, ${Math.round(s.g * 255)}, ${Math.round(s.b * 255)}, ${Number(a.toFixed(4))})`);
    }
    return g;
  }
  const cx = paint.cx * width;
  const cy = paint.cy * height;
  const r = Math.max(0, paint.r) * Math.max(width, height);
  if (r <= 1e-6) return norm[norm.length - 1].cssColor;
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  for (const s of norm) {
    const a = s.a * paintOpacity;
    g.addColorStop(s.offset, `rgba(${Math.round(s.r * 255)}, ${Math.round(s.g * 255)}, ${Math.round(s.b * 255)}, ${Number(a.toFixed(4))})`);
  }
  return g;
}

/**
 * Draw `TextNode` onto a 2D `OffscreenCanvasRenderingContext2D` in local
 * `[0..width, 0..height]` coordinates (shared by GPU rasterizer and raster export).
 */
export function drawTextNode2D(
  ctx: OffscreenCanvasRenderingContext2D,
  node: TextNode,
  paintOverride?: string | CanvasGradient,
  clearShadowAfterFill: boolean = false,
): void {
  const layout = layoutTextLines(node);
  const font = buildTextCanvasFont(node);
  ctx.font = font;
  ctx.textBaseline = 'top';

  const fillStyle =
    paintOverride !== undefined
      ? paintOverride
      : node.fill
        ? resolveCanvas2DFill(ctx, node.fill, node.width, node.height)
        : null;
  const hasStroke = Boolean(node.stroke && node.stroke.width > 0);
  if (!fillStyle && !hasStroke) return;

  const spacing = Number.isFinite(node.letterSpacing) ? node.letterSpacing : 0;
  const topOffset = Math.max(0, (layout.lineHeightPx - node.fontSize) * 0.12);

  for (let i = 0; i < layout.lines.length; i++) {
    const line = layout.lines[i];
    if (!line) continue;
    const y = i * layout.lineHeightPx + topOffset;

    if (Math.abs(spacing) <= 1e-4) {
      ctx.textAlign = node.align;
      const x =
        node.align === 'center'
          ? node.width / 2
          : node.align === 'right'
            ? node.width
            : 0;
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fillText(line, x, y);
      }
      if (hasStroke && node.stroke) {
        ctx.save();
        if (clearShadowAfterFill && fillStyle) {
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = 0;
        }
        ctx.globalAlpha *= node.stroke.opacity ?? 1;
        ctx.strokeStyle = node.stroke.color;
        ctx.lineWidth = node.stroke.width;
        ctx.strokeText(line, x, y);
        ctx.restore();
      }
    } else {
      ctx.textAlign = 'left';
      const lineW = measureTextLineWidth(line, node);
      let cursorX =
        node.align === 'center'
          ? (node.width - lineW) / 2
          : node.align === 'right'
            ? node.width - lineW
            : 0;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (fillStyle) {
          ctx.fillStyle = fillStyle;
          ctx.fillText(ch, cursorX, y);
        }
        if (hasStroke && node.stroke) {
          ctx.save();
          if (clearShadowAfterFill && fillStyle) {
            ctx.shadowColor = 'transparent';
            ctx.shadowBlur = 0;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 0;
          }
          ctx.globalAlpha *= node.stroke.opacity ?? 1;
          ctx.strokeStyle = node.stroke.color;
          ctx.lineWidth = node.stroke.width;
          ctx.strokeText(ch, cursorX, y);
          ctx.restore();
        }
        const chW = measureTextLineWidth(ch, { ...node, letterSpacing: 0 });
        cursorX += chW + spacing;
      }
    }
  }
}

function serializeTextPaintKey(paint: Paint | null): string {
  if (!paint) return 'none';
  if (paint.kind === 'solid') return `s:${paint.color}:${paint.opacity ?? 1}`;
  if (paint.kind === 'linear-gradient') {
    return `lg:${paint.x0},${paint.y0},${paint.x1},${paint.y1}:${paint.opacity ?? 1}:${paint.stops.map((s) => `${s.offset}:${s.color}:${s.opacity ?? 1}`).join('|')}`;
  }
  return `rg:${paint.cx},${paint.cy},${paint.r}:${paint.opacity ?? 1}:${paint.stops.map((s) => `${s.offset}:${s.color}:${s.opacity ?? 1}`).join('|')}`;
}

/**
 * Rasterize a `TextNode` into a cached straight-RGBA `BitmapLike` at `scale`
 * for WebGPU / WebGL2 quad rendering (with deterministic headless Node fallback).
 */
export function rasterizeTextNode(
  node: TextNode,
  scale: number = 1,
): RasterizedTextNode | null {
  if (!node.text || node.width <= 0 || node.height <= 0) return null;
  const safeScale = Math.round(Math.min(4, Math.max(0.25, Number.isFinite(scale) ? scale : 1)) * 4) / 4;
  const layout = layoutTextLines(node);
  const logicalWidth = Math.max(1, node.width);
  const logicalHeight = Math.max(
    1,
    node.autoHeight ? Math.max(node.height, layout.contentHeightPx) : node.height,
  );

  const key = [
    node.text,
    logicalWidth.toFixed(2),
    logicalHeight.toFixed(2),
    node.fontFamily,
    node.fontSize.toFixed(2),
    node.fontWeight,
    node.fontStyle,
    node.lineHeight.toFixed(3),
    node.letterSpacing.toFixed(2),
    node.align,
    serializeTextPaintKey(node.fill),
    node.stroke ? `${node.stroke.color}:${node.stroke.width}:${node.stroke.opacity ?? 1}` : 'none',
    safeScale,
  ].join('|');

  const existing = textNodeCache.get(key);
  if (existing) {
    textNodeCache.delete(key);
    textNodeCache.set(key, existing);
    return existing;
  }

  const pxW = Math.max(1, Math.ceil(logicalWidth * safeScale));
  const pxH = Math.max(1, Math.ceil(logicalHeight * safeScale));

  let bitmap: (BitmapLike & { readonly data: Uint8Array }) | null = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    const osc = new OffscreenCanvas(pxW, pxH);
    const ctx = osc.getContext('2d');
    if (ctx && typeof ctx.fillText === 'function') {
      ctx.scale(safeScale, safeScale);
      drawTextNode2D(ctx, node);
      const imgData = ctx.getImageData(0, 0, pxW, pxH);
      bitmap = {
        width: pxW,
        height: pxH,
        data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
      };
    }
  }

  if (!bitmap) {
    // Deterministic Node fallback without OffscreenCanvas
    let fallbackColor = null;
    let extraOpacity = 1;
    if (node.fill?.kind === 'solid') {
      fallbackColor = parseColor(node.fill.color);
      extraOpacity = Math.min(1, Math.max(0, node.fill.opacity ?? 1));
    } else if (node.fill && node.fill.stops.length > 0) {
      fallbackColor = parseColor(node.fill.stops[0].color);
      extraOpacity = Math.min(1, Math.max(0, (node.fill.opacity ?? 1) * (node.fill.stops[0].opacity ?? 1)));
    } else if (node.stroke && node.stroke.width > 0) {
      fallbackColor = parseColor(node.stroke.color);
      extraOpacity = Math.min(1, Math.max(0, node.stroke.opacity ?? 1));
    }
    const rgba = fallbackColor ?? { r: 0, g: 0, b: 0, a: 0 };
    const finalAlpha = Math.min(255, Math.max(0, Math.round(rgba.a * extraOpacity)));
    const data = new Uint8Array(pxW * pxH * 4);
    if (finalAlpha > 0) {
      for (let i = 0; i < data.length; i += 4) {
        data[i] = rgba.r;
        data[i + 1] = rgba.g;
        data[i + 2] = rgba.b;
        data[i + 3] = finalAlpha;
      }
    }
    bitmap = { width: pxW, height: pxH, data };
  }

  const entry: RasterizedTextNode = { bitmap, logicalWidth, logicalHeight };
  if (textNodeCache.size >= MAX_TEXT_NODE_CACHE) {
    const oldest = textNodeCache.keys().next().value;
    if (oldest !== undefined) textNodeCache.delete(oldest);
  }
  textNodeCache.set(key, entry);
  return entry;
}
