import { AssetStore } from '../core/assets/asset-store.ts';
import type { BitmapLike } from '../core/assets/types.ts';
import {
  computeNodesBounds,
  shapeNodeToPathCommands,
  type DocumentState,
  type GroupNode,
  type ImageNode,
  type PageSurface,
  type PathNode,
  type SceneNode,
  type ShapeNode,
} from '../core/document/types.ts';
import { composeNodeMatrix } from '../utils/matrix.ts';
import { scalePathCommands, type PathCommand } from '../utils/path.ts';
import { renderImageNodeToRgba } from './image-processor.ts';

/** Options for rasterizing a document page to a `Blob`. */
export interface RasterExportOptions {
  readonly pageId?: string;
  readonly format?: 'image/png' | 'image/jpeg';
  readonly quality?: number;
  readonly scale?: number;
  readonly useWorker?: boolean;
  readonly workerFactory?: () => Worker;
}

export interface SerializedWorkerImageAsset {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly bitmap?: ImageBitmap;
  readonly rgba?: Uint8Array;
  readonly mimeType?: string;
  readonly name?: string;
}

export interface SerializedWorkerMaskAsset {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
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
            ctx.drawImage(scratch, 0, 0, img.width, img.height);
          }
        }
      } else {
        if (img.backgroundColor) {
          ctx.fillStyle = img.backgroundColor;
          ctx.fillRect(0, 0, img.width, img.height);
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
      }
    } else if (img.backgroundColor) {
      ctx.fillStyle = img.backgroundColor;
      ctx.fillRect(0, 0, img.width, img.height);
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
        ctx.fillStyle = p.fill.color;
        ctx.fill(p.fillRule);
        ctx.restore();
      }
      if (p.stroke && p.stroke.width > 0) {
        ctx.save();
        ctx.globalAlpha *= p.stroke.opacity ?? 1;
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
      ctx.fillStyle = s.fill.color;
      ctx.fill('nonzero');
      ctx.restore();
    }
    if (s.stroke && s.stroke.width > 0) {
      ctx.save();
      ctx.globalAlpha *= s.stroke.opacity ?? 1;
      applyStrokeStyle(ctx, s.stroke);
      ctx.stroke();
      ctx.restore();
    }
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

function isDedicatedWorkerScope(): boolean {
  if (typeof document !== 'undefined') return false;
  if (typeof self === 'undefined') return false;
  const g = self as unknown as {
    postMessage?: unknown;
    importScripts?: unknown;
    DedicatedWorkerGlobalScope?: unknown;
  };
  return (
    typeof g.postMessage === 'function' &&
    (typeof g.DedicatedWorkerGlobalScope === 'function' || typeof g.importScripts === 'function')
  );
}

if (isDedicatedWorkerScope()) {
  self.addEventListener('message', async (ev: MessageEvent<RasterWorkerRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== 'number') return;
    const workerAssets = new AssetStore();
    try {
      for (const img of req.images) {
        if (img.bitmap) {
          workerAssets.registerImage({
            id: img.id,
            bitmap: img.bitmap,
            mimeType: img.mimeType,
            name: img.name,
          });
        } else if (img.rgba) {
          const bmp: BitmapLike & { readonly data: Uint8Array } = {
            width: img.width,
            height: img.height,
            data: img.rgba,
          };
          workerAssets.registerImage({
            id: img.id,
            bitmap: bmp,
            mimeType: img.mimeType,
            name: img.name,
          });
        }
      }
      for (const mask of req.masks) {
        workerAssets.registerMask({
          id: mask.id,
          width: mask.width,
          height: mask.height,
          data: mask.data,
        });
      }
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
