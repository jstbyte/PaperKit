import type { AssetStore } from '../core/assets/asset-store.ts';
import {
  computeNodesBounds,
  shapeNodeToPathCommands,
  type DocumentState,
  type DropShadowStyle,
  type GroupNode,
  type ImageNode,
  type PageSurface,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type TextNode,
} from '../core/document/types.ts';
import { normalizeGradientStops } from '../core/render/gradient.ts';
import { drawTextNode2D } from '../core/render/text-layout.ts';
import { parseColor } from '../utils/color.ts';
import { composeNodeMatrix } from '../utils/matrix.ts';
import { scalePathCommands, type PathCommand } from '../utils/path.ts';
import { renderImageNodeToRgba } from './image-processor.ts';
import {
  hydrateAssetsFromWorker,
  isDedicatedWorkerScope,
  type SerializedWorkerImageAsset,
  type SerializedWorkerMaskAsset,
} from './worker-assets.ts';

/** Options for rasterizing a document page to a `Blob`. */
export interface RasterExportOptions {
  readonly pageId?: string;
  readonly format?: 'image/png' | 'image/jpeg';
  readonly quality?: number;
  readonly scale?: number;
  readonly useWorker?: boolean;
  readonly workerFactory?: () => Worker;
}

export interface RasterWorkerRequest {
  readonly id: number;
  readonly doc: DocumentState;
  readonly images: readonly SerializedWorkerImageAsset[];
  readonly masks: readonly SerializedWorkerMaskAsset[];
  readonly options: {
    readonly pageId?: string;
    readonly format?: 'image/png' | 'image/jpeg';
    readonly quality?: number;
    readonly scale?: number;
  };
}

export type RasterWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly buffer: ArrayBuffer;
      readonly mimeType: string;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

function replayPath2D(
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

function applyStrokeStyle(
  ctx: OffscreenCanvasRenderingContext2D,
  stroke: NonNullable<SceneNode['stroke']>,
): void {
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = stroke.cap ?? 'butt';
  ctx.lineJoin = stroke.join ?? 'miter';
  ctx.miterLimit = stroke.miterLimit ?? 4;
  if (stroke.dashArray && stroke.dashArray.length > 0) {
    ctx.setLineDash([...stroke.dashArray]);
    ctx.lineDashOffset = stroke.dashOffset ?? 0;
  } else {
    ctx.setLineDash([]);
  }
}

function applyFillPaint2D(
  ctx: OffscreenCanvasRenderingContext2D,
  paint: Paint,
  boxWidth: number,
  boxHeight: number,
): boolean {
  if (paint.kind === 'solid') {
    ctx.fillStyle = paint.color;
    return true;
  }
  const norm = normalizeGradientStops(paint.stops);
  if (norm.length === 0) return false;

  if (paint.kind === 'linear-gradient') {
    const x0 = paint.x0 * boxWidth;
    const y0 = paint.y0 * boxHeight;
    const x1 = paint.x1 * boxWidth;
    const y1 = paint.y1 * boxHeight;
    if ((x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0) <= 1e-8) {
      ctx.fillStyle = norm[0].cssColor;
      return true;
    }
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    for (const s of norm) {
      grad.addColorStop(s.offset, s.cssColor);
    }
    ctx.fillStyle = grad;
    return true;
  }

  const cx = paint.cx * boxWidth;
  const cy = paint.cy * boxHeight;
  const r = Math.max(0, paint.r) * Math.max(boxWidth, boxHeight);
  if (r <= 1e-6) {
    ctx.fillStyle = norm[norm.length - 1].cssColor;
    return true;
  }
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  for (const s of norm) {
    grad.addColorStop(s.offset, s.cssColor);
  }
  ctx.fillStyle = grad;
  return true;
}

function applyShadow2D(
  ctx: OffscreenCanvasRenderingContext2D,
  shadow: DropShadowStyle | null | undefined,
  exportScale: number,
): void {
  if (!shadow) return;
  const parsed = parseColor(shadow.color);
  const shOpacity = Math.min(1, Math.max(0, shadow.opacity ?? 1));
  if (!parsed || parsed.a === 0 || shOpacity <= 0) return;
  const alpha = (parsed.a / 255) * shOpacity;
  ctx.shadowColor = `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${Number(alpha.toFixed(4))})`;
  ctx.shadowOffsetX = shadow.offsetX * exportScale;
  ctx.shadowOffsetY = shadow.offsetY * exportScale;
  ctx.shadowBlur = Math.max(0, shadow.blur) * exportScale;
}

function clearShadow2D(ctx: OffscreenCanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}

function drawNode2D(
  ctx: OffscreenCanvasRenderingContext2D,
  node: SceneNode,
  assets: AssetStore,
  exportScale: number,
): void {
  if (!node.visible || node.opacity <= 0) return;

  ctx.save();
  ctx.globalAlpha *= node.opacity;
  if (node.blendMode !== 'normal') {
    ctx.globalCompositeOperation =
      node.blendMode === 'multiply'
        ? 'multiply'
        : node.blendMode === 'screen'
          ? 'screen'
          : 'overlay';
  }
  const m = composeNodeMatrix(node);
  ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);

  if (node.kind === 'group' && 'children' in node) {
    for (const child of (node as GroupNode).children) {
      drawNode2D(ctx, child, assets, exportScale);
    }
    ctx.restore();
    return;
  }

  if (node.kind === 'image') {
    const img = node as ImageNode;
    const asset = assets.getImage(img.assetId);
    if (asset && typeof OffscreenCanvas !== 'undefined') {
      const bmp = asset.bitmap;
      const isCanvasSource =
        (typeof ImageBitmap !== 'undefined' && bmp instanceof ImageBitmap) ||
        (typeof OffscreenCanvas !== 'undefined' && bmp instanceof OffscreenCanvas) ||
        (typeof HTMLImageElement !== 'undefined' && bmp instanceof HTMLImageElement) ||
        (typeof HTMLCanvasElement !== 'undefined' && bmp instanceof HTMLCanvasElement) ||
        (typeof SVGImageElement !== 'undefined' && bmp instanceof SVGImageElement) ||
        (typeof VideoFrame !== 'undefined' && bmp instanceof VideoFrame);
      const outOfBoundsCrop =
        img.crop.x < 0 ||
        img.crop.y < 0 ||
        img.crop.x + img.crop.width > 1 ||
        img.crop.y + img.crop.height > 1;
      const needsPixelPipeline =
        !isCanvasSource ||
        Boolean(img.homography) ||
        outOfBoundsCrop ||
        img.filters.length > 0 ||
        Boolean(img.mask);

      if (needsPixelPipeline) {
        const outW = Math.max(1, Math.round(img.width * exportScale));
        const outH = Math.max(1, Math.round(img.height * exportScale));
        const rgba = renderImageNodeToRgba(img, assets, outW, outH);
        if (rgba) {
          const scratch = new OffscreenCanvas(outW, outH);
          const sctx = scratch.getContext('2d');
          if (sctx) {
            const clamped = new Uint8ClampedArray(rgba.byteLength);
            clamped.set(rgba);
            sctx.putImageData(new ImageData(clamped, outW, outH), 0, 0);
            ctx.save();
            applyShadow2D(ctx, img.shadow, exportScale);
            ctx.drawImage(scratch, 0, 0, img.width, img.height);
            ctx.restore();
          }
        }
      } else {
        ctx.save();
        applyShadow2D(ctx, img.shadow, exportScale);
        if (img.backgroundColor) {
          ctx.fillStyle = img.backgroundColor;
          ctx.fillRect(0, 0, img.width, img.height);
          clearShadow2D(ctx);
        }
        const sx = Math.max(0, Math.round(img.crop.x * asset.width));
        const sy = Math.max(0, Math.round(img.crop.y * asset.height));
        const sw = Math.max(1, Math.round(img.crop.width * asset.width));
        const sh = Math.max(1, Math.round(img.crop.height * asset.height));
        ctx.drawImage(
          asset.bitmap as unknown as CanvasImageSource,
          sx,
          sy,
          sw,
          sh,
          0,
          0,
          img.width,
          img.height,
        );
        ctx.restore();
      }
    } else if (img.backgroundColor) {
      ctx.save();
      applyShadow2D(ctx, img.shadow, exportScale);
      ctx.fillStyle = img.backgroundColor;
      ctx.fillRect(0, 0, img.width, img.height);
      ctx.restore();
    }
    if (img.stroke && img.stroke.width > 0) {
      applyStrokeStyle(ctx, img.stroke);
      ctx.save();
      ctx.globalAlpha *= img.stroke.opacity ?? 1;
      ctx.strokeRect(0, 0, img.width, img.height);
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  if (node.kind === 'path') {
    const p = node as PathNode;
    if (p.viewBox.width > 0 && p.viewBox.height > 0 && p.commands.length > 0) {
      const scaled = scalePathCommands(
        p.commands,
        p.width / p.viewBox.width,
        p.height / p.viewBox.height,
      );
      replayPath2D(ctx, scaled, p.closed);
      if (p.fill) {
        ctx.save();
        ctx.globalAlpha *= p.fill.opacity ?? 1;
        applyShadow2D(ctx, p.shadow, exportScale);
        if (applyFillPaint2D(ctx, p.fill, p.width, p.height)) {
          ctx.fill(p.fillRule);
        }
        ctx.restore();
      }
      if (p.stroke && p.stroke.width > 0) {
        ctx.save();
        ctx.globalAlpha *= p.stroke.opacity ?? 1;
        if (!p.fill) applyShadow2D(ctx, p.shadow, exportScale);
        applyStrokeStyle(ctx, p.stroke);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
    return;
  }

  if (node.kind === 'shape') {
    const s = node as ShapeNode;
    const cmds = shapeNodeToPathCommands(s);
    replayPath2D(ctx, cmds, s.shape !== 'line');
    if (s.shape !== 'line' && s.fill) {
      ctx.save();
      ctx.globalAlpha *= s.fill.opacity ?? 1;
      applyShadow2D(ctx, s.shadow, exportScale);
      if (applyFillPaint2D(ctx, s.fill, s.width, s.height)) {
        ctx.fill('nonzero');
      }
      ctx.restore();
    }
    if (s.stroke && s.stroke.width > 0) {
      ctx.save();
      ctx.globalAlpha *= s.stroke.opacity ?? 1;
      if (!s.fill || s.shape === 'line') applyShadow2D(ctx, s.shadow, exportScale);
      applyStrokeStyle(ctx, s.stroke);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  if (node.kind === 'text') {
    const t = node as TextNode;
    ctx.save();
    applyShadow2D(ctx, t.shadow, exportScale);
    if (t.fill) {
      ctx.globalAlpha *= t.fill.opacity ?? 1;
      if (applyFillPaint2D(ctx, t.fill, t.width, t.height)) {
        drawTextNode2D(ctx, t, ctx.fillStyle as string | CanvasGradient);
      }
    } else {
      drawTextNode2D(ctx, t);
    }
    ctx.restore();
    ctx.restore();
    return;
  }

  ctx.restore();
}

/**
 * Render a `DocumentState` page onto an `OffscreenCanvas` at full canonical DPI
 * and return an encoded `Blob` (`image/png` or `image/jpeg`) with zero `toDataURL`.
 */
export async function renderDocumentPageToRaster(
  doc: DocumentState,
  assets: AssetStore,
  options: RasterExportOptions = {},
): Promise<Blob> {
  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error('OffscreenCanvas is required for raster export');
  }

  const page: PageSurface =
    (options.pageId ? doc.pages.find((p) => p.id === options.pageId) : undefined) ??
    doc.pages.find((p) => p.id === doc.activePageId) ??
    doc.pages[0] ?? {
      id: 'infinite',
      name: 'Canvas',
      ...(computeNodesBounds(
        doc.nodes.filter((n) => n.visible && n.width > 0 && n.height > 0),
      ) ?? { x: 0, y: 0, width: 1000, height: 1000 }),
      margin: 0,
      backgroundColor: '#ffffff',
    };

  const scale = Math.max(0.05, options.scale ?? 1);
  const w = Math.max(1, Math.round(page.width * scale));
  const h = Math.max(1, Math.round(page.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire OffscreenCanvas 2D context');
  }

  ctx.scale(scale, scale);
  if (page.backgroundColor) {
    ctx.fillStyle = page.backgroundColor;
    ctx.fillRect(0, 0, page.width, page.height);
  }
  ctx.translate(-page.x, -page.y);

  for (const node of doc.nodes) {
    drawNode2D(ctx, node, assets, scale);
  }

  const format = options.format ?? 'image/png';
  return canvas.convertToBlob({
    type: format,
    quality: options.quality ?? 0.92,
  });
}

if (isDedicatedWorkerScope()) {
  self.addEventListener('message', async (ev: MessageEvent<RasterWorkerRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== 'number') return;
    const workerAssets = hydrateAssetsFromWorker(req.images, req.masks);
    try {
      const blob = await renderDocumentPageToRaster(req.doc, workerAssets, req.options);
      const buffer = await blob.arrayBuffer();
      const response: RasterWorkerResponse = {
        id: req.id,
        ok: true,
        buffer,
        mimeType: blob.type || req.options.format || 'image/png',
      };
      (self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }).postMessage(
        response,
        [buffer],
      );
    } catch (err) {
      const response: RasterWorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      (self as unknown as { postMessage(msg: unknown): void }).postMessage(response);
    } finally {
      workerAssets.clear();
    }
  });
}
