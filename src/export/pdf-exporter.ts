import type * as PdfLibModule from 'pdf-lib';
import type { AssetStore } from '../core/assets/asset-store.ts';
import { NodeTypeRegistry } from '../core/document/node-registry.ts';
import {
  computeNodesBounds,
  shapeNodeToPathCommands,
  type DocumentState,
  type GroupNode,
  type ImageNode,
  type PageSurface,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type StrokeStyle,
} from '../core/document/types.ts';
import { getCachedNodeAabb, rectsIntersect } from '../core/input/hit-test.ts';
import {
  applyLutToRgba,
  buildFilterLut,
  extractColorAdjustParams,
} from '../core/render/lut.ts';
import { parseColor } from '../utils/color.ts';
import { composeNodeMatrix, type Mat2D } from '../utils/matrix.ts';
import { scalePathCommands, type PathCommand } from '../utils/path.ts';
import { pxToPt } from '../utils/units.ts';

/** Options for `exportDocumentPdf`. */
export interface PdfExportOptions {
  readonly pageIds?: readonly string[];
  readonly registry?: NodeTypeRegistry;
  readonly includeBackground?: boolean;
}

// ---------------------------------------------------------------------------
// Pure-TypeScript RGBA -> PNG encoder (works in Node, Workers, and Browsers)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writeUint32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32BE(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeUint32BE(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }

  // Zlib stream with stored (uncompressed) deflate blocks
  const blockCount = Math.max(1, Math.ceil(raw.length / 65535));
  const zlibData = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  zlibData[0] = 0x78;
  zlibData[1] = 0x01;
  let pos = 2;
  let srcOff = 0;
  for (let b = 0; b < blockCount; b++) {
    const len = Math.min(65535, raw.length - srcOff);
    const isLast = b === blockCount - 1 ? 1 : 0;
    zlibData[pos++] = isLast;
    zlibData[pos++] = len & 0xff;
    zlibData[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    zlibData[pos++] = nlen & 0xff;
    zlibData[pos++] = (nlen >>> 8) & 0xff;
    zlibData.set(raw.subarray(srcOff, srcOff + len), pos);
    pos += len;
    srcOff += len;
  }
  writeUint32BE(zlibData, pos, adler32(raw));

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', zlibData);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const total = sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  const png = new Uint8Array(total);
  let off = 0;
  png.set(sig, off);
  off += sig.length;
  png.set(ihdrChunk, off);
  off += ihdrChunk.length;
  png.set(idatChunk, off);
  off += idatChunk.length;
  png.set(iendChunk, off);
  return png;
}

function applyCropRgba(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  crop: ImageNode['crop'],
): { readonly width: number; readonly height: number; readonly data: Uint8Array } {
  const sx = Math.min(srcW - 1, Math.max(0, Math.round(crop.x * srcW)));
  const sy = Math.min(srcH - 1, Math.max(0, Math.round(crop.y * srcH)));
  const sw = Math.min(srcW - sx, Math.max(1, Math.round(crop.width * srcW)));
  const sh = Math.min(srcH - sy, Math.max(1, Math.round(crop.height * srcH)));
  if (sx === 0 && sy === 0 && sw === srcW && sh === srcH) {
    return {
      width: srcW,
      height: srcH,
      data: new Uint8Array(src.subarray(0, srcW * srcH * 4)),
    };
  }
  const out = new Uint8Array(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srcOff = ((sy + y) * srcW + sx) * 4;
    out.set(src.subarray(srcOff, srcOff + sw * 4), y * sw * 4);
  }
  return { width: sw, height: sh, data: out };
}

function applyMaskAndBackgroundRgba(
  rgba: Uint8Array,
  w: number,
  h: number,
  node: ImageNode,
  assets: AssetStore,
): void {
  if (node.mask) {
    const mask = assets.getMask(node.mask.assetId);
    if (mask && mask.width > 0 && mask.height > 0 && mask.data.length > 0) {
      for (let y = 0; y < h; y++) {
        const my = Math.min(mask.height - 1, Math.floor((y / h) * mask.height));
        for (let x = 0; x < w; x++) {
          const mx = Math.min(mask.width - 1, Math.floor((x / w) * mask.width));
          const rawM = mask.data[my * mask.width + mx] / 255;
          const alpha = node.mask.inverted ? 1 - rawM : rawM;
          const idx = (y * w + x) * 4 + 3;
          rgba[idx] = Math.round(rgba[idx] * alpha);
        }
      }
    }
  }
  if (node.backgroundColor) {
    const bg = parseColor(node.backgroundColor);
    if (bg && bg.a > 0) {
      const bgA = bg.a / 255;
      for (let i = 0; i < rgba.length; i += 4) {
        const fgA = rgba[i + 3] / 255;
        const outA = fgA + bgA * (1 - fgA);
        if (outA > 1e-6) {
          rgba[i] = Math.round((rgba[i] * fgA + bg.r * bgA * (1 - fgA)) / outA);
          rgba[i + 1] = Math.round((rgba[i + 1] * fgA + bg.g * bgA * (1 - fgA)) / outA);
          rgba[i + 2] = Math.round((rgba[i + 2] * fgA + bg.b * bgA * (1 - fgA)) / outA);
          rgba[i + 3] = Math.round(outA * 255);
        }
      }
    }
  }
}

async function rasterizeImageNodeToPng(
  node: ImageNode,
  assets: AssetStore,
): Promise<Uint8Array | null> {
  const asset = assets.getImage(node.assetId);
  if (!asset || asset.width <= 0 || asset.height <= 0) return null;

  const bmpData = (asset.bitmap as unknown as { data?: Uint8Array | Uint8ClampedArray }).data;
  if (bmpData && bmpData.length >= asset.width * asset.height * 4) {
    const cropped = applyCropRgba(bmpData, asset.width, asset.height, node.crop);
    if (node.filters.length > 0) {
      const lut = buildFilterLut(node.filters);
      const { saturation } = extractColorAdjustParams(node.filters);
      applyLutToRgba(cropped.data, lut, saturation);
    }
    applyMaskAndBackgroundRgba(cropped.data, cropped.width, cropped.height, node, assets);
    return encodeRgbaPng(cropped.width, cropped.height, cropped.data);
  }

  if (typeof OffscreenCanvas !== 'undefined') {
    const sx = Math.max(0, Math.round(node.crop.x * asset.width));
    const sy = Math.max(0, Math.round(node.crop.y * asset.height));
    const sw = Math.max(1, Math.round(node.crop.width * asset.width));
    const sh = Math.max(1, Math.round(node.crop.height * asset.height));
    const canvas = new OffscreenCanvas(sw, sh);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(
        asset.bitmap as unknown as CanvasImageSource,
        sx,
        sy,
        sw,
        sh,
        0,
        0,
        sw,
        sh,
      );
      if (node.filters.length > 0 || node.mask || node.backgroundColor) {
        const imgData = ctx.getImageData(0, 0, sw, sh);
        if (node.filters.length > 0) {
          const lut = buildFilterLut(node.filters);
          const { saturation } = extractColorAdjustParams(node.filters);
          applyLutToRgba(imgData.data, lut, saturation);
        }
        const buf = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
        applyMaskAndBackgroundRgba(buf, sw, sh, node, assets);
        ctx.putImageData(imgData, 0, 0);
      }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await blob.arrayBuffer());
    }
  }

  return null;
}

/**
 * Export a `DocumentState` into a multi-page vector PDF byte buffer (`Uint8Array`)
 * using optional peer `pdf-lib`. Vector nodes (`PathNode` / `ShapeNode`) emit native
 * PDF path/Bezier operators; `ImageNode`s embed raster PNGs with full transform/opacity.
 */
export async function exportDocumentPdf(
  doc: DocumentState,
  assets: AssetStore,
  options: PdfExportOptions = {},
): Promise<Uint8Array> {
  let pdfLib: typeof PdfLibModule;
  try {
    pdfLib = await import('pdf-lib');
  } catch {
    throw new Error(
      'pdf-lib is required for exportDocumentPdf. Install it with: pnpm add pdf-lib',
    );
  }

  const {
    PDFDocument,
    PDFName,
    PDFOperator,
    PDFOperatorNames,
    LineCapStyle,
    LineJoinStyle,
    pushGraphicsState,
    popGraphicsState,
    concatTransformationMatrix,
    moveTo,
    lineTo,
    appendBezierCurve,
    closePath,
    fill,
    stroke,
    fillAndStroke,
    setFillingRgbColor,
    setStrokingRgbColor,
    setLineWidth,
    setLineCap,
    setLineJoin,
    setDashPattern,
    setGraphicsState,
  } = pdfLib;

  const registry = options.registry ?? new NodeTypeRegistry();
  const pdfDoc = await PDFDocument.create();
  const dpi = doc.dpi;
  const ptScale = pxToPt(1, dpi);

  let targetPages: readonly PageSurface[];
  if (doc.surfaceMode === 'infinite' || doc.pages.length === 0) {
    const nonEmptyNodes = doc.nodes.filter(
      (n) => n.visible && n.width > 0 && n.height > 0,
    );
    const union = computeNodesBounds(nonEmptyNodes) ?? {
      x: 0,
      y: 0,
      width: 1000,
      height: 1000,
    };
    targetPages = [
      {
        id: 'infinite-page',
        name: 'Canvas',
        x: union.x,
        y: union.y,
        width: Math.max(1, union.width),
        height: Math.max(1, union.height),
        margin: 0,
        backgroundColor: '#ffffff',
      },
    ];
  } else if (options.pageIds && options.pageIds.length > 0) {
    const idSet = new Set(options.pageIds);
    targetPages = doc.pages.filter((p) => idSet.has(p.id));
  } else {
    targetPages = doc.pages;
  }

  const extGStateCache = new Map<string, ReturnType<typeof PDFName.of>>();
  let gsCounter = 1;
  const getAlphaStateName = (
    page: ReturnType<typeof pdfDoc.addPage>,
    fillAlpha: number,
    strokeAlpha: number = fillAlpha,
  ): ReturnType<typeof PDFName.of> => {
    const ca = Math.min(1, Math.max(0, Number(fillAlpha.toFixed(3))));
    const CA = Math.min(1, Math.max(0, Number(strokeAlpha.toFixed(3))));
    const key = `${ca}:${CA}`;
    let name = extGStateCache.get(key);
    if (!name) {
      name = PDFName.of(`GS${gsCounter++}`);
      extGStateCache.set(key, name);
    }
    const ref = pdfDoc.context.register(
      pdfDoc.context.obj({
        Type: 'ExtGState',
        ca,
        CA,
      }),
    );
    page.node.setExtGState(name, ref);
    return name;
  };

  const embeddedImageCache = new Map<
    string,
    Awaited<ReturnType<typeof pdfDoc.embedPng>>
  >();

  const emitPathCommands = (
    page: ReturnType<typeof pdfDoc.addPage>,
    cmds: readonly PathCommand[],
    closed: boolean,
    fillRule: 'nonzero' | 'evenodd',
    fillPaint: Paint | null,
    strokeStyle: StrokeStyle | null,
    opacity: number,
  ): void => {
    if (cmds.length === 0) return;

    const ops: ReturnType<typeof moveTo>[] = [];
    let curX = 0;
    let curY = 0;
    let hasMove = false;

    for (const c of cmds) {
      switch (c.kind) {
        case 'M':
          ops.push(moveTo(c.x, c.y));
          curX = c.x;
          curY = c.y;
          hasMove = true;
          break;
        case 'L':
          if (!hasMove) {
            ops.push(moveTo(curX, curY));
            hasMove = true;
          }
          ops.push(lineTo(c.x, c.y));
          curX = c.x;
          curY = c.y;
          break;
        case 'Q': {
          if (!hasMove) {
            ops.push(moveTo(curX, curY));
            hasMove = true;
          }
          const c1x = curX + (2 / 3) * (c.cx - curX);
          const c1y = curY + (2 / 3) * (c.cy - curY);
          const c2x = c.x + (2 / 3) * (c.cx - c.x);
          const c2y = c.y + (2 / 3) * (c.cy - c.y);
          ops.push(appendBezierCurve(c1x, c1y, c2x, c2y, c.x, c.y));
          curX = c.x;
          curY = c.y;
          break;
        }
        case 'C':
          if (!hasMove) {
            ops.push(moveTo(curX, curY));
            hasMove = true;
          }
          ops.push(appendBezierCurve(c.c1x, c.c1y, c.c2x, c.c2y, c.x, c.y));
          curX = c.x;
          curY = c.y;
          break;
        case 'Z':
          ops.push(closePath());
          break;
      }
    }
    if (closed && cmds[cmds.length - 1]?.kind !== 'Z') {
      ops.push(closePath());
    }
    if (!hasMove) return;

    const fillRgba = fillPaint ? parseColor(fillPaint.color) : null;
    const strokeRgba =
      strokeStyle && strokeStyle.width > 0 ? parseColor(strokeStyle.color) : null;
    const doFill = Boolean(fillRgba && fillRgba.a > 0);
    const doStroke = Boolean(strokeRgba && strokeRgba.a > 0);
    if (!doFill && !doStroke) return;

    const preOps: ReturnType<typeof pushGraphicsState>[] = [pushGraphicsState()];
    const fillAlpha = doFill
      ? opacity * (fillRgba!.a / 255) * (fillPaint!.opacity ?? 1)
      : 1;
    const strokeAlpha = doStroke
      ? opacity * (strokeRgba!.a / 255) * (strokeStyle!.opacity ?? 1)
      : 1;
    if (fillAlpha < 0.999 || strokeAlpha < 0.999) {
      preOps.push(setGraphicsState(getAlphaStateName(page, fillAlpha, strokeAlpha)));
    }

    if (doFill && fillRgba) {
      preOps.push(
        setFillingRgbColor(fillRgba.r / 255, fillRgba.g / 255, fillRgba.b / 255),
      );
    }
    if (doStroke && strokeRgba && strokeStyle) {
      preOps.push(
        setStrokingRgbColor(
          strokeRgba.r / 255,
          strokeRgba.g / 255,
          strokeRgba.b / 255,
        ),
      );
      preOps.push(setLineWidth(strokeStyle.width));
      preOps.push(
        setLineCap(
          strokeStyle.cap === 'round'
            ? LineCapStyle.Round
            : strokeStyle.cap === 'square'
              ? LineCapStyle.Projecting
              : LineCapStyle.Butt,
        ),
      );
      preOps.push(
        setLineJoin(
          strokeStyle.join === 'round'
            ? LineJoinStyle.Round
            : strokeStyle.join === 'bevel'
              ? LineJoinStyle.Bevel
              : LineJoinStyle.Miter,
        ),
      );
      if (strokeStyle.dashArray && strokeStyle.dashArray.length > 0) {
        preOps.push(
          setDashPattern([...strokeStyle.dashArray], strokeStyle.dashOffset ?? 0),
        );
      }
    }

    let paintOp: ReturnType<typeof fill>;
    if (doFill && doStroke) {
      paintOp =
        fillRule === 'evenodd'
          ? PDFOperator.of(PDFOperatorNames.FillEvenOddAndStroke)
          : fillAndStroke();
    } else if (doFill) {
      paintOp =
        fillRule === 'evenodd'
          ? PDFOperator.of(PDFOperatorNames.FillEvenOdd)
          : fill();
    } else {
      paintOp = stroke();
    }

    page.pushOperators(...preOps, ...ops, paintOp, popGraphicsState());
  };

  const emitNode = async (
    page: ReturnType<typeof pdfDoc.addPage>,
    node: SceneNode,
    parentOpacity: number,
  ): Promise<void> => {
    if (!node.visible) return;
    const opacity = Math.max(0, Math.min(1, node.opacity * parentOpacity));
    if (opacity <= 0) return;

    const m: Mat2D = composeNodeMatrix(node);
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]),
    );

    if (node.kind === 'group' && 'children' in node) {
      const grp = node as GroupNode;
      for (const child of grp.children) {
        await emitNode(page, child, opacity);
      }
      page.pushOperators(popGraphicsState());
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
        emitPathCommands(
          page,
          scaled,
          p.closed,
          p.fillRule,
          p.fill,
          p.stroke,
          opacity,
        );
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.kind === 'shape') {
      const s = node as ShapeNode;
      if (s.shape === 'line' ? (s.width > 0 || s.height > 0) : (s.width > 0 && s.height > 0)) {
        const cmds = shapeNodeToPathCommands(s);
        emitPathCommands(
          page,
          cmds,
          s.shape !== 'line',
          'nonzero',
          s.fill,
          s.stroke,
          opacity,
        );
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.kind === 'image') {
      const imgNode = node as ImageNode;
      if (imgNode.width > 0 && imgNode.height > 0) {
        const imgAsset = assets.getImage(imgNode.assetId);
        const maskAsset = imgNode.mask ? assets.getMask(imgNode.mask.assetId) : undefined;
        const cacheKey = JSON.stringify([
          imgNode.assetId,
          imgAsset?.revision ?? 0,
          imgNode.crop,
          imgNode.mask ?? null,
          maskAsset?.revision ?? 0,
          imgNode.backgroundColor ?? null,
          imgNode.filters,
        ]);
        let embedded = embeddedImageCache.get(cacheKey);
        if (!embedded) {
          const png = await rasterizeImageNodeToPng(imgNode, assets);
          if (png) {
            embedded = await pdfDoc.embedPng(png);
            embeddedImageCache.set(cacheKey, embedded);
          }
        }
        if (embedded) {
          page.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(1, 0, 0, -1, 0, imgNode.height),
          );
          if (opacity < 0.999) {
            page.pushOperators(setGraphicsState(getAlphaStateName(page, opacity)));
          }
          page.drawImage(embedded, {
            x: 0,
            y: 0,
            width: imgNode.width,
            height: imgNode.height,
          });
          page.pushOperators(popGraphicsState());
        }
        if (imgNode.stroke && imgNode.stroke.width > 0) {
          const rectCmds: PathCommand[] = [
            { kind: 'M', x: 0, y: 0 },
            { kind: 'L', x: imgNode.width, y: 0 },
            { kind: 'L', x: imgNode.width, y: imgNode.height },
            { kind: 'L', x: 0, y: imgNode.height },
            { kind: 'Z' },
          ];
          emitPathCommands(
            page,
            rectCmds,
            true,
            'nonzero',
            null,
            imgNode.stroke,
            opacity,
          );
        }
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    const handler = registry.get(node.kind);
    const customCmds = handler?.computeLocalPath?.(node);
    if (customCmds && customCmds.length > 0) {
      emitPathCommands(page, customCmds, true, 'nonzero', null, node.stroke, opacity);
    }
    page.pushOperators(popGraphicsState());
  };

  for (const surface of targetPages) {
    const pageW = Math.max(1, pxToPt(surface.width, dpi));
    const pageH = Math.max(1, pxToPt(surface.height, dpi));
    const page = pdfDoc.addPage([pageW, pageH]);

    if (options.includeBackground !== false && surface.backgroundColor) {
      const bg = parseColor(surface.backgroundColor);
      if (bg && bg.a > 0) {
        page.pushOperators(
          pushGraphicsState(),
          setFillingRgbColor(bg.r / 255, bg.g / 255, bg.b / 255),
          moveTo(0, 0),
          lineTo(pageW, 0),
          lineTo(pageW, pageH),
          lineTo(0, pageH),
          closePath(),
          fill(),
          popGraphicsState(),
        );
      }
    }

    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(
        ptScale,
        0,
        0,
        -ptScale,
        -surface.x * ptScale,
        pageH + surface.y * ptScale,
      ),
    );

    const pageRect = {
      x: surface.x,
      y: surface.y,
      width: surface.width,
      height: surface.height,
    };
    for (const node of doc.nodes) {
      if (!node.visible) continue;
      if (doc.surfaceMode === 'paged') {
        const aabb = getCachedNodeAabb(node);
        const pad = (node.stroke?.width ?? 0) / 2;
        const padded =
          pad > 0
            ? {
                x: aabb.x - pad,
                y: aabb.y - pad,
                width: aabb.width + pad * 2,
                height: aabb.height + pad * 2,
              }
            : aabb;
        if (!rectsIntersect(padded, pageRect)) continue;
      }
      await emitNode(page, node, 1);
    }

    page.pushOperators(popGraphicsState());
  }

  return pdfDoc.save();
}
