import { parseColor } from '../../utils/color.ts';
import {
  distanceToPathStroke,
  isPointInPath,
  scalePathCommands,
  type PathCommand,
} from '../../utils/path.ts';
import type { AssetStore } from '../assets/asset-store.ts';
import type { BitmapLike } from '../assets/types.ts';
import {
  shapeNodeToPathCommands,
  type ImageNode,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type TextNode,
} from '../document/types.ts';
import { layoutTextLines, rasterizeTextNode } from './text-layout.ts';

/** Rasterized, blurred drop-shadow bitmap in local node coordinates. */
export interface RasterizedNodeShadow {
  readonly bitmap: BitmapLike;
  readonly padLocal: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

const MAX_SHADOW_CACHE = 128;
const shadowCache = new Map<string, RasterizedNodeShadow>();

function boxBlurHorizontal(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
  radius: number,
): void {
  const denom = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      sum += src[row + Math.min(w - 1, Math.max(0, dx))];
    }
    dst[row] = sum / denom;
    for (let x = 1; x < w; x++) {
      const addIdx = Math.min(w - 1, x + radius);
      const remIdx = Math.max(0, x - radius - 1);
      sum += src[row + addIdx] - src[row + remIdx];
      dst[row + x] = sum / denom;
    }
  }
}

function boxBlurVertical(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
  radius: number,
): void {
  const denom = radius * 2 + 1;
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      sum += src[Math.min(h - 1, Math.max(0, dy)) * w + x];
    }
    dst[x] = sum / denom;
    for (let y = 1; y < h; y++) {
      const addRow = Math.min(h - 1, y + radius);
      const remRow = Math.max(0, y - radius - 1);
      sum += src[addRow * w + x] - src[remRow * w + x];
      dst[y * w + x] = sum / denom;
    }
  }
}

function blurAlphaChannel(
  alpha: Float32Array,
  w: number,
  h: number,
  blurPx: number,
): void {
  if (blurPx < 0.5 || w <= 1 || h <= 1) return;
  const radius = Math.min(48, Math.max(1, Math.round(blurPx * 0.45)));
  const tmp = new Float32Array(w * h);
  for (let pass = 0; pass < 3; pass++) {
    boxBlurHorizontal(alpha, tmp, w, h, radius);
    boxBlurVertical(tmp, alpha, w, h, radius);
  }
}

function replayCanvasPath(
  ctx: OffscreenCanvasRenderingContext2D,
  cmds: readonly PathCommand[],
  closed: boolean,
): void {
  ctx.beginPath();
  for (const c of cmds) {
    switch (c.kind) {
      case 'M':
        ctx.moveTo(c.x, c.y);
        break;
      case 'L':
        ctx.lineTo(c.x, c.y);
        break;
      case 'Q':
        ctx.quadraticCurveTo(c.cx, c.cy, c.x, c.y);
        break;
      case 'C':
        ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.x, c.y);
        break;
      case 'Z':
        ctx.closePath();
        break;
    }
  }
  if (closed && cmds[cmds.length - 1]?.kind !== 'Z') {
    ctx.closePath();
  }
}

function buildSilhouetteAlpha(
  node: SceneNode,
  assets: AssetStore | null,
  pxW: number,
  pxH: number,
  padLocal: number,
  resScale: number,
): Float32Array {
  const alpha = new Float32Array(pxW * pxH);

  if (node.kind === 'image') {
    const img = node as ImageNode;
    const mask = img.mask ? assets?.getMask(img.mask.assetId) : undefined;
    for (let py = 0; py < pxH; py++) {
      const ly = (py + 0.5) / resScale - padLocal;
      if (ly < 0 || ly > img.height) continue;
      for (let px = 0; px < pxW; px++) {
        const lx = (px + 0.5) / resScale - padLocal;
        if (lx < 0 || lx > img.width) continue;
        let a = 1;
        if (mask && mask.width > 0 && mask.height > 0 && img.width > 0 && img.height > 0) {
          const mx = Math.min(mask.width - 1, Math.max(0, Math.floor((lx / img.width) * mask.width)));
          const my = Math.min(mask.height - 1, Math.max(0, Math.floor((ly / img.height) * mask.height)));
          const raw = mask.data[my * mask.width + mx] / 255;
          a = img.mask?.inverted ? 1 - raw : raw;
        }
        alpha[py * pxW + px] = a;
      }
    }
    return alpha;
  }

  let cmds: readonly PathCommand[] | null = null;
  let closed = true;
  let fillRule: 'nonzero' | 'evenodd' = 'nonzero';
  let hasFill = true;

  if (node.kind === 'shape') {
    const s = node as ShapeNode;
    cmds = shapeNodeToPathCommands(s);
    closed = s.shape !== 'line';
    hasFill = s.shape !== 'line' && Boolean(s.fill);
  } else if (node.kind === 'path') {
    const p = node as PathNode;
    if (p.viewBox.width > 0 && p.viewBox.height > 0 && p.commands.length > 0) {
      cmds = scalePathCommands(p.commands, p.width / p.viewBox.width, p.height / p.viewBox.height);
      closed = p.closed;
      fillRule = p.fillRule;
      hasFill = Boolean(p.fill);
    }
  }

  if (cmds && typeof OffscreenCanvas !== 'undefined') {
    const osc = new OffscreenCanvas(pxW, pxH);
    const ctx = osc.getContext('2d');
    if (ctx) {
      ctx.scale(resScale, resScale);
      ctx.translate(padLocal, padLocal);
      replayCanvasPath(ctx, cmds, closed);
      if (hasFill) {
        ctx.fillStyle = '#000000';
        ctx.fill(fillRule);
      }
      if (node.stroke && node.stroke.width > 0) {
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = node.stroke.width;
        ctx.lineCap = node.stroke.cap ?? 'butt';
        ctx.lineJoin = node.stroke.join ?? 'miter';
        ctx.stroke();
      }
      const imgData = ctx.getImageData(0, 0, pxW, pxH);
      for (let i = 0; i < pxW * pxH; i++) {
        alpha[i] = imgData.data[i * 4 + 3] / 255;
      }
      return alpha;
    }
  }

  if (cmds) {
    const halfStroke = (node.stroke?.width ?? 0) / 2;
    for (let py = 0; py < pxH; py++) {
      const ly = (py + 0.5) / resScale - padLocal;
      for (let px = 0; px < pxW; px++) {
        const lx = (px + 0.5) / resScale - padLocal;
        const pt = { x: lx, y: ly };
        const insideFill = hasFill && isPointInPath(pt, cmds, fillRule);
        const insideStroke = halfStroke > 0 && distanceToPathStroke(pt, cmds, closed) <= halfStroke;
        if (insideFill || insideStroke) {
          alpha[py * pxW + px] = 1;
        }
      }
    }
    return alpha;
  }

  if (node.kind === 'text') {
    const textRaster = rasterizeTextNode(node as TextNode, resScale);
    const data = (textRaster?.bitmap as unknown as { data?: Uint8Array })?.data;
    if (textRaster && data) {
      const tw = textRaster.bitmap.width;
      const th = textRaster.bitmap.height;
      const lw = textRaster.logicalWidth;
      const lh = textRaster.logicalHeight;
      for (let py = 0; py < pxH; py++) {
        const ly = (py + 0.5) / resScale - padLocal;
        if (ly < 0 || ly >= lh) continue;
        const ty = Math.min(th - 1, Math.max(0, Math.floor((ly / lh) * th)));
        for (let px = 0; px < pxW; px++) {
          const lx = (px + 0.5) / resScale - padLocal;
          if (lx < 0 || lx >= lw) continue;
          const tx = Math.min(tw - 1, Math.max(0, Math.floor((lx / lw) * tw)));
          alpha[py * pxW + px] = data[(ty * tw + tx) * 4 + 3] / 255;
        }
      }
      return alpha;
    }
  }

  // Generic rectangular fallback
  for (let py = 0; py < pxH; py++) {
    const ly = (py + 0.5) / resScale - padLocal;
    if (ly < 0 || ly > node.height) continue;
    for (let px = 0; px < pxW; px++) {
      const lx = (px + 0.5) / resScale - padLocal;
      if (lx >= 0 && lx <= node.width) {
        alpha[py * pxW + px] = 1;
      }
    }
  }
  return alpha;
}

function serializeShadowPaintKey(paint: Paint | null): string {
  if (!paint) return 'none';
  if (paint.kind === 'solid') return `s:${paint.color}:${paint.opacity ?? 1}`;
  if (paint.kind === 'linear-gradient') {
    return `lg:${paint.x0},${paint.y0},${paint.x1},${paint.y1}:${paint.opacity ?? 1}:${paint.stops.map((s) => `${s.offset}:${s.color}:${s.opacity ?? 1}`).join(',')}`;
  }
  return `rg:${paint.cx},${paint.cy},${paint.r}:${paint.opacity ?? 1}:${paint.stops.map((s) => `${s.offset}:${s.color}:${s.opacity ?? 1}`).join(',')}`;
}

function buildShadowCacheKey(
  node: SceneNode,
  assets: AssetStore | null,
  resScale: number,
  nodeHeight: number,
): string {
  const sh = node.shadow!;
  const base = `${node.kind}|${node.width.toFixed(2)}x${nodeHeight.toFixed(2)}|${sh.color}|${sh.blur.toFixed(2)}|${sh.opacity ?? 1}|${node.stroke?.width ?? 0}|${resScale.toFixed(3)}`;
  if (node.kind === 'shape') {
    const s = node as ShapeNode;
    return `${base}|${s.shape}|${s.cornerRadius ?? 0}|${s.sides ?? 0}|${s.fill ? 1 : 0}`;
  }
  if (node.kind === 'path') {
    const p = node as PathNode;
    return `${base}|${p.id}|${p.commands.length}|${p.closed ? 1 : 0}|${p.fillRule}|${p.fill ? 1 : 0}`;
  }
  if (node.kind === 'image') {
    const img = node as ImageNode;
    const maskRev = img.mask ? (assets?.getMask(img.mask.assetId)?.revision ?? 0) : 0;
    return `${base}|${img.mask?.assetId ?? ''}:${maskRev}:${img.mask?.inverted ? 1 : 0}`;
  }
  if (node.kind === 'text') {
    const t = node as TextNode;
    return `${base}|${t.text}|${t.fontFamily}|${t.fontSize}|${t.fontWeight}|${t.fontStyle}|${t.lineHeight}|${t.letterSpacing}|${t.align}|${t.autoHeight ? 1 : 0}|${serializeShadowPaintKey(t.fill)}|${t.stroke ? `${t.stroke.color}:${t.stroke.opacity ?? 1}` : 'none'}`;
  }
  return `${base}|${node.id}`;
}

/**
 * Rasterize a cached straight-RGBA blurred drop-shadow bitmap for `node`,
 * returning `null` when `node.shadow` is absent or transparent.
 */
export function rasterizeNodeShadow(
  node: SceneNode,
  assets: AssetStore | null,
  scale: number = 1,
): RasterizedNodeShadow | null {
  const sh = node.shadow;
  const effectiveHeight =
    node.kind === 'text' && (node as TextNode).autoHeight
      ? Math.max(node.height, layoutTextLines(node as TextNode).contentHeightPx)
      : node.height;
  if (!sh || node.width <= 0 || effectiveHeight <= 0) return null;
  const parsed = parseColor(sh.color);
  const shOpacity = Math.min(1, Math.max(0, sh.opacity ?? 1));
  if (!parsed || parsed.a === 0 || shOpacity <= 0) return null;

  const safeScale = Math.min(2, Math.max(0.25, Number.isFinite(scale) ? scale : 1));
  const maxDim = Math.max(node.width, effectiveHeight, 1);
  const resScale = Math.min(safeScale, 256 / maxDim);
  const quantizedScale = Math.max(0.25, Math.round(resScale * 4) / 4);

  const key = buildShadowCacheKey(node, assets, quantizedScale, effectiveHeight);
  const existing = shadowCache.get(key);
  if (existing) {
    shadowCache.delete(key);
    shadowCache.set(key, existing);
    return existing;
  }

  const blur = Math.max(0, sh.blur);
  const padLocal = Math.ceil(blur * 1.5) + Math.ceil((node.stroke?.width ?? 0) / 2) + 2;
  const logicalWidth = node.width + padLocal * 2;
  const logicalHeight = effectiveHeight + padLocal * 2;
  const pxW = Math.max(1, Math.ceil(logicalWidth * quantizedScale));
  const pxH = Math.max(1, Math.ceil(logicalHeight * quantizedScale));

  const alpha = buildSilhouetteAlpha(node, assets, pxW, pxH, padLocal, quantizedScale);
  blurAlphaChannel(alpha, pxW, pxH, blur * quantizedScale);

  const effectiveAlpha = (parsed.a / 255) * shOpacity;
  const data = new Uint8Array(pxW * pxH * 4);
  for (let i = 0; i < pxW * pxH; i++) {
    const o = i * 4;
    data[o] = parsed.r;
    data[o + 1] = parsed.g;
    data[o + 2] = parsed.b;
    data[o + 3] = Math.min(255, Math.max(0, Math.round(alpha[i] * effectiveAlpha * 255)));
  }

  const bitmap: BitmapLike & { readonly data: Uint8Array } = { width: pxW, height: pxH, data };
  const entry: RasterizedNodeShadow = {
    bitmap,
    padLocal,
    logicalWidth,
    logicalHeight,
  };
  if (shadowCache.size >= MAX_SHADOW_CACHE) {
    const oldest = shadowCache.keys().next().value;
    if (oldest !== undefined) shadowCache.delete(oldest);
  }
  shadowCache.set(key, entry);
  return entry;
}
