import type * as PdfLibModule from 'pdf-lib';
import type { AssetStore } from '../core/assets/asset-store.ts';
import { serializeDocument } from '../core/document/codec.ts';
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
  type TextNode,
} from '../core/document/types.ts';
import { rectsIntersect } from '../core/input/hit-test.ts';
import {
  evaluateGradientPaintRgba,
  normalizeGradientStops,
  type NormalizedGradientStop,
} from '../core/render/gradient.ts';
import { rasterizeNodeShadow } from '../core/render/shadow.ts';
import { layoutTextLines } from '../core/render/text-layout.ts';
import { computeNodePaddedAabb } from '../core/render/viewport-host.ts';
import { parseColor } from '../utils/color.ts';
import { composeNodeMatrix, type Mat2D } from '../utils/matrix.ts';
import { scalePathCommands, type PathCommand } from '../utils/path.ts';
import { pxToPt } from '../utils/units.ts';
import { renderImageNodeToRgba } from './image-processor.ts';
import {
  PAPERKIT_DOCUMENT_ATTACHMENT,
  PAPERKIT_MANIFEST_ATTACHMENT,
  type EmbeddedImageEntry,
  type EmbeddedMaskEntry,
  type PdfEmbeddedManifest,
} from './pdf-metadata.ts';
import { encodeRgbaPng } from './png-codec.ts';
import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-worker.ts';
import { packageAssetsForWorker } from './worker-assets.ts';

/** Options for `exportDocumentPdf`. */
export interface PdfExportOptions {
  readonly pageIds?: readonly string[];
  readonly registry?: NodeTypeRegistry;
  readonly includeBackground?: boolean;
  /**
   * Raster image encoding inside PDF.
   * - `'png'` (default): 100% lossless deflate-compressed RGBA PNG (`FlateDecode`) for print fidelity.
   * - `'jpeg'`: opt-in lossy JPEG compression for opaque images when `OffscreenCanvas` is available.
   */
  readonly imageFormat?: 'png' | 'jpeg';
  /** JPEG encoding quality `[0..1]` when `imageFormat: 'jpeg'`. Default `0.92`. */
  readonly imageQuality?: number;
  /** Embed serialized PaperKit document JSON and original CoW assets inside the PDF for lossless `importDocumentPdf`. Default `false`. */
  readonly embedMetadata?: boolean;
  /** Offload PDF assembly and PNG encoding to a Web Worker when available. Default `true`. */
  readonly useWorker?: boolean;
  /** Optional factory for supplying a bundled/custom `pdf-worker` instance. */
  readonly workerFactory?: () => Worker;
}

let pdfExportWorkerSeq = 1;

function createPdfExportWorker(customFactory?: () => Worker): Worker {
  if (customFactory) return customFactory();
  const pathname = (() => {
    try {
      return new URL(import.meta.url).pathname;
    } catch {
      return import.meta.url;
    }
  })();
  const isSourceTs = pathname.endsWith('.ts') || pathname.endsWith('.mts');
  const workerUrl = isSourceTs
    ? new URL('./pdf-worker.ts', import.meta.url)
    : new URL('./pdf-worker.js', import.meta.url);
  return new Worker(workerUrl, { type: 'module' });
}

async function runPdfExportInWorker(
  doc: DocumentState,
  assets: AssetStore,
  options: PdfExportOptions,
): Promise<Uint8Array> {
  const packaged = await packageAssetsForWorker(doc, assets, options.registry);
  const worker = createPdfExportWorker(options.workerFactory);
  const reqId = pdfExportWorkerSeq++;

  return new Promise<Uint8Array>((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onMessage = (ev: MessageEvent<PdfWorkerResponse>): void => {
      const data = ev.data;
      if (!data || data.id !== reqId) return;
      cleanup();
      if (data.ok && data.kind === 'export-pdf') {
        resolve(new Uint8Array(data.buffer));
      } else {
        reject(new Error(data.ok ? 'Unexpected PDF worker response' : data.error));
      }
    };

    const onError = (ev: ErrorEvent): void => {
      cleanup();
      reject(new Error(ev.message || 'PDF export worker failed'));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const req: PdfWorkerRequest = {
      id: reqId,
      kind: 'export-pdf',
      doc,
      images: packaged.images,
      masks: packaged.masks,
      options: {
        pageIds: options.pageIds,
        includeBackground: options.includeBackground,
        imageFormat: options.imageFormat,
        imageQuality: options.imageQuality,
        embedMetadata: options.embedMetadata,
      },
    };
    try {
      worker.postMessage(req, packaged.transfer);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

interface EncodedPdfImage {
  readonly format: 'png' | 'jpeg';
  readonly bytes: Uint8Array;
}

function isRgbaOpaque(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return false;
  }
  return true;
}

async function encodeJpegFromRgba(
  width: number,
  height: number,
  rgba: Uint8Array,
  quality: number,
): Promise<Uint8Array | null> {
  if (typeof OffscreenCanvas === 'undefined' || typeof ImageData === 'undefined') {
    return null;
  }
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const clamped = new Uint8ClampedArray(rgba.byteLength);
    clamped.set(rgba);
    ctx.putImageData(new ImageData(clamped, width, height), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

async function rasterizeImageNode(
  node: ImageNode,
  assets: AssetStore,
  imageFormat: 'png' | 'jpeg',
  imageQuality: number,
): Promise<EncodedPdfImage | null> {
  const asset = assets.getImage(node.assetId);
  if (!asset || asset.width <= 0 || asset.height <= 0) return null;

  let outW = Math.min(4096, Math.max(1, Math.round(Math.abs(node.crop.width) * asset.width)));
  let outH = Math.min(4096, Math.max(1, Math.round(Math.abs(node.crop.height) * asset.height)));
  if ((node.mask?.feather ?? 0) > 0 || node.homography) {
    outW = Math.min(4096, Math.max(outW, Math.round(node.width)));
    outH = Math.min(4096, Math.max(outH, Math.round(node.height)));
  }

  const rgba = renderImageNodeToRgba(node, assets, outW, outH);
  if (!rgba) return null;

  if (imageFormat === 'jpeg' && isRgbaOpaque(rgba)) {
    const jpegBytes = await encodeJpegFromRgba(outW, outH, rgba, imageQuality);
    if (jpegBytes) {
      return { format: 'jpeg', bytes: jpegBytes };
    }
  }
  return {
    format: 'png',
    bytes: await encodeRgbaPng(outW, outH, rgba),
  };
}

async function readAssetRawPng(
  assets: AssetStore,
  assetId: string,
): Promise<{ readonly bytes: Uint8Array; readonly width: number; readonly height: number } | null> {
  const asset = assets.getImage(assetId);
  if (!asset || asset.width <= 0 || asset.height <= 0) return null;

  const bmpData = (asset.bitmap as unknown as { data?: Uint8Array | Uint8ClampedArray }).data;
  if (bmpData && bmpData.length >= asset.width * asset.height * 4) {
    const rgba = new Uint8Array(bmpData.subarray(0, asset.width * asset.height * 4));
    return {
      width: asset.width,
      height: asset.height,
      bytes: await encodeRgbaPng(asset.width, asset.height, rgba),
    };
  }

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(asset.width, asset.height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(asset.bitmap as unknown as CanvasImageSource, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return {
        width: asset.width,
        height: asset.height,
        bytes: new Uint8Array(await blob.arrayBuffer()),
      };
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
  const canUseWorker =
    options.useWorker !== false &&
    typeof Worker !== 'undefined' &&
    (Boolean(options.workerFactory) || typeof OffscreenCanvas !== 'undefined');

  if (canUseWorker) {
    try {
      return await runPdfExportInWorker(doc, assets, options);
    } catch (err) {
      if (options.workerFactory) {
        throw err;
      }
      // Fall back to main thread if Worker cannot be spawned (e.g. CSP)
    }
  }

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
    PDFDict,
    PDFName,
    PDFOperator,
    PDFOperatorNames,
    StandardFonts,
    TextRenderingMode,
    LineCapStyle,
    LineJoinStyle,
    pushGraphicsState,
    popGraphicsState,
    concatTransformationMatrix,
    moveTo,
    lineTo,
    appendBezierCurve,
    closePath,
    clip,
    clipEvenOdd,
    endPath,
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
    beginText,
    endText,
    setFontAndSize,
    setCharacterSpacing,
    setTextRenderingMode,
    showText,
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

  const embeddedFontCache = new Map<
    string,
    { readonly font: Awaited<ReturnType<typeof pdfDoc.embedFont>>; readonly key: ReturnType<typeof PDFName.of> }
  >();
  let fontCounter = 1;
  const resolveStandardFontId = (node: TextNode): PdfLibModule.StandardFonts => {
    const fam = node.fontFamily.toLowerCase();
    const bold =
      node.fontWeight === 'bold' ||
      (typeof node.fontWeight === 'number' && node.fontWeight >= 600);
    const italic = node.fontStyle === 'italic';
    if (fam.includes('mono') || fam.includes('courier') || fam.includes('code')) {
      if (bold && italic) return StandardFonts.CourierBoldOblique;
      if (bold) return StandardFonts.CourierBold;
      if (italic) return StandardFonts.CourierOblique;
      return StandardFonts.Courier;
    }
    if (fam.includes('serif') && !fam.includes('sans')) {
      if (bold && italic) return StandardFonts.TimesRomanBoldItalic;
      if (bold) return StandardFonts.TimesRomanBold;
      if (italic) return StandardFonts.TimesRomanItalic;
      return StandardFonts.TimesRoman;
    }
    if (bold && italic) return StandardFonts.HelveticaBoldOblique;
    if (bold) return StandardFonts.HelveticaBold;
    if (italic) return StandardFonts.HelveticaOblique;
    return StandardFonts.Helvetica;
  };
  const getPageFont = async (
    page: ReturnType<typeof pdfDoc.addPage>,
    node: TextNode,
  ) => {
    const stdId = resolveStandardFontId(node);
    let cached = embeddedFontCache.get(stdId);
    if (!cached) {
      const font = await pdfDoc.embedFont(stdId);
      const key = PDFName.of(`PKF${fontCounter++}`);
      cached = { font, key };
      embeddedFontCache.set(stdId, cached);
    }
    page.node.setFontDictionary(cached.key, cached.font.ref);
    return cached;
  };

  let shadingCounter = 1;
  const buildPdfGradientFunction = (stops: readonly NormalizedGradientStop[]) => {
    const padded = [...stops];
    if (padded[0].offset > 1e-5) {
      padded.unshift({ ...padded[0], offset: 0 });
    }
    if (padded[padded.length - 1].offset < 1 - 1e-5) {
      padded.push({ ...padded[padded.length - 1], offset: 1 });
    }

    const segments: Array<{
      readonly fn: ReturnType<typeof pdfDoc.context.register>;
      readonly endOffset: number;
    }> = [];
    for (let i = 0; i < padded.length - 1; i++) {
      const a = padded[i];
      const b = padded[i + 1];
      if (b.offset - a.offset <= 1e-6) continue;
      const fnRef = pdfDoc.context.register(
        pdfDoc.context.obj({
          FunctionType: 2,
          Domain: [0, 1],
          C0: [a.r, a.g, a.b],
          C1: [b.r, b.g, b.b],
          N: 1,
        }),
      );
      segments.push({ fn: fnRef, endOffset: b.offset });
    }

    if (segments.length === 0) {
      const s = padded[0];
      return pdfDoc.context.register(
        pdfDoc.context.obj({
          FunctionType: 2,
          Domain: [0, 1],
          C0: [s.r, s.g, s.b],
          C1: [s.r, s.g, s.b],
          N: 1,
        }),
      );
    }
    if (segments.length === 1) {
      return segments[0].fn;
    }
    const bounds = segments.slice(0, -1).map((seg) => seg.endOffset);
    const encode: number[] = [];
    for (let i = 0; i < segments.length; i++) {
      encode.push(0, 1);
    }
    return pdfDoc.context.register(
      pdfDoc.context.obj({
        FunctionType: 3,
        Domain: [0, 1],
        Functions: segments.map((seg) => seg.fn),
        Bounds: bounds,
        Encode: encode,
      }),
    );
  };

  const registerPageShading = (
    page: ReturnType<typeof pdfDoc.addPage>,
    paint: Exclude<Paint, { kind: 'solid' }>,
    stops: readonly NormalizedGradientStop[],
    boxWidth: number,
    boxHeight: number,
  ): ReturnType<typeof PDFName.of> => {
    const fnRef = buildPdfGradientFunction(stops);
    const coords =
      paint.kind === 'linear-gradient'
        ? [
            paint.x0 * boxWidth,
            paint.y0 * boxHeight,
            paint.x1 * boxWidth,
            paint.y1 * boxHeight,
          ]
        : [
            paint.cx * boxWidth,
            paint.cy * boxHeight,
            0,
            paint.cx * boxWidth,
            paint.cy * boxHeight,
            Math.max(0, paint.r) * Math.max(boxWidth, boxHeight),
          ];
    const shRef = pdfDoc.context.register(
      pdfDoc.context.obj({
        ShadingType: paint.kind === 'linear-gradient' ? 2 : 3,
        ColorSpace: PDFName.of('DeviceRGB'),
        Coords: coords,
        Domain: [0, 1],
        Function: fnRef,
        Extend: [true, true],
      }),
    );
    page.node.normalize();
    const resources = page.node.Resources()!;
    let shadings = resources.lookupMaybe(PDFName.of('Shading'), PDFDict);
    if (!shadings) {
      shadings = pdfDoc.context.obj({});
      resources.set(PDFName.of('Shading'), shadings);
    }
    const name = PDFName.of(`SH${shadingCounter++}`);
    shadings.set(name, shRef);
    return name;
  };

  const emitPathCommands = async (
    page: ReturnType<typeof pdfDoc.addPage>,
    cmds: readonly PathCommand[],
    closed: boolean,
    fillRule: 'nonzero' | 'evenodd',
    fillPaint: Paint | null,
    strokeStyle: StrokeStyle | null,
    opacity: number,
    boxWidth: number = 0,
    boxHeight: number = 0,
  ): Promise<void> => {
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

    const strokeRgba =
      strokeStyle && strokeStyle.width > 0 ? parseColor(strokeStyle.color) : null;
    const doStroke = Boolean(strokeRgba && strokeRgba.a > 0);

    if (fillPaint && fillPaint.kind !== 'solid') {
      const norm = normalizeGradientStops(fillPaint.stops);
      const gradOpacity = opacity * (fillPaint.opacity ?? 1);
      if (norm.length > 0 && gradOpacity > 0 && boxWidth > 0 && boxHeight > 0) {
        const isZeroLinear =
          fillPaint.kind === 'linear-gradient' &&
          (fillPaint.x1 - fillPaint.x0) * boxWidth * ((fillPaint.x1 - fillPaint.x0) * boxWidth) +
            (fillPaint.y1 - fillPaint.y0) * boxHeight * ((fillPaint.y1 - fillPaint.y0) * boxHeight) <=
            1e-8;
        const isZeroRadial =
          fillPaint.kind === 'radial-gradient' &&
          Math.max(0, fillPaint.r) * Math.max(boxWidth, boxHeight) <= 1e-6;

        if (norm.length === 1 || isZeroLinear || isZeroRadial) {
          const fallbackStop = isZeroRadial ? norm[norm.length - 1] : norm[0];
          const alpha = gradOpacity * fallbackStop.a;
          if (alpha > 0) {
            const preOps: ReturnType<typeof pushGraphicsState>[] = [pushGraphicsState()];
            if (alpha < 0.999) {
              preOps.push(setGraphicsState(getAlphaStateName(page, alpha, alpha)));
            }
            preOps.push(setFillingRgbColor(fallbackStop.r, fallbackStop.g, fallbackStop.b));
            const fillOp =
              fillRule === 'evenodd'
                ? PDFOperator.of(PDFOperatorNames.FillEvenOdd)
                : fill();
            page.pushOperators(...preOps, ...ops, fillOp, popGraphicsState());
          }
        } else {
          let minA = 1;
          let maxA = 0;
          for (const s of norm) {
            if (s.a < minA) minA = s.a;
            if (s.a > maxA) maxA = s.a;
          }
          const clipOp = fillRule === 'evenodd' ? clipEvenOdd() : clip();

          if (maxA - minA < 1e-3) {
            const fillAlpha = gradOpacity * maxA;
            if (fillAlpha > 0) {
              const shName = registerPageShading(page, fillPaint, norm, boxWidth, boxHeight);
              const preOps: ReturnType<typeof pushGraphicsState>[] = [pushGraphicsState()];
              if (fillAlpha < 0.999) {
                preOps.push(setGraphicsState(getAlphaStateName(page, fillAlpha, fillAlpha)));
              }
              page.pushOperators(
                ...preOps,
                ...ops,
                clipOp,
                endPath(),
                PDFOperator.of(PDFOperatorNames.ShadingFill, [shName]),
                popGraphicsState(),
              );
            }
          } else {
            // Varying stop opacity: clip to native PDF path and draw rasterized gradient PNG
            const gradW = Math.min(512, Math.max(16, Math.round(boxWidth)));
            const gradH = Math.min(512, Math.max(16, Math.round(boxHeight)));
            const rgba = new Uint8Array(gradW * gradH * 4);
            for (let py = 0; py < gradH; py++) {
              const ly = ((py + 0.5) / gradH) * boxHeight;
              for (let px = 0; px < gradW; px++) {
                const lx = ((px + 0.5) / gradW) * boxWidth;
                const [r, g, b, a] = evaluateGradientPaintRgba(
                  fillPaint,
                  lx,
                  ly,
                  boxWidth,
                  boxHeight,
                  1,
                );
                const off = (py * gradW + px) * 4;
                rgba[off] = r;
                rgba[off + 1] = g;
                rgba[off + 2] = b;
                rgba[off + 3] = a;
              }
            }
            const pngBytes = await encodeRgbaPng(gradW, gradH, rgba);
            const embeddedGrad = await pdfDoc.embedPng(pngBytes);
            const preOps: ReturnType<typeof pushGraphicsState>[] = [pushGraphicsState()];
            if (gradOpacity < 0.999) {
              preOps.push(setGraphicsState(getAlphaStateName(page, gradOpacity, gradOpacity)));
            }
            page.pushOperators(
              ...preOps,
              ...ops,
              clipOp,
              endPath(),
              concatTransformationMatrix(1, 0, 0, -1, 0, boxHeight),
            );
            page.drawImage(embeddedGrad, { x: 0, y: 0, width: boxWidth, height: boxHeight });
            page.pushOperators(popGraphicsState());
          }
        }
      }
      if (doStroke && strokeRgba && strokeStyle) {
        await emitPathCommands(
          page,
          cmds,
          closed,
          fillRule,
          null,
          strokeStyle,
          opacity,
          boxWidth,
          boxHeight,
        );
      }
      return;
    }

    const fillRgba = fillPaint && fillPaint.kind === 'solid' ? parseColor(fillPaint.color) : null;
    const doFill = Boolean(fillRgba && fillRgba.a > 0);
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

    if (node.kind === 'group' && 'children' in node) {
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]),
      );
      const grp = node as GroupNode;
      for (const child of grp.children) {
        await emitNode(page, child, opacity);
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.shadow) {
      const shRaster = rasterizeNodeShadow(node, assets, 1);
      const shData = (shRaster?.bitmap as unknown as { data?: Uint8Array })?.data;
      if (shRaster && shData) {
        const pngBytes = await encodeRgbaPng(
          shRaster.bitmap.width,
          shRaster.bitmap.height,
          shData,
        );
        const embeddedShadow = await pdfDoc.embedPng(pngBytes);
        page.pushOperators(
          pushGraphicsState(),
          concatTransformationMatrix(1, 0, 0, 1, node.shadow.offsetX, node.shadow.offsetY),
          concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]),
          concatTransformationMatrix(
            1,
            0,
            0,
            -1,
            -shRaster.padLocal,
            node.height + shRaster.padLocal,
          ),
        );
        if (opacity < 0.999) {
          page.pushOperators(setGraphicsState(getAlphaStateName(page, opacity)));
        }
        page.drawImage(embeddedShadow, {
          x: 0,
          y: 0,
          width: shRaster.logicalWidth,
          height: shRaster.logicalHeight,
        });
        page.pushOperators(popGraphicsState());
      }
    }

    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]),
    );

    if (node.kind === 'path') {
      const p = node as PathNode;
      if (p.viewBox.width > 0 && p.viewBox.height > 0 && p.commands.length > 0) {
        const scaled = scalePathCommands(
          p.commands,
          p.width / p.viewBox.width,
          p.height / p.viewBox.height,
        );
        await emitPathCommands(
          page,
          scaled,
          p.closed,
          p.fillRule,
          p.fill,
          p.stroke,
          opacity,
          p.width,
          p.height,
        );
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.kind === 'shape') {
      const s = node as ShapeNode;
      if (s.shape === 'line' ? (s.width > 0 || s.height > 0) : (s.width > 0 && s.height > 0)) {
        const cmds = shapeNodeToPathCommands(s);
        await emitPathCommands(
          page,
          cmds,
          s.shape !== 'line',
          'nonzero',
          s.fill,
          s.stroke,
          opacity,
          s.width,
          s.height,
        );
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.kind === 'text') {
      const t = node as TextNode;
      if (t.text && t.width > 0 && t.height > 0) {
        const { font, key: fontName } = await getPageFont(page, t);
        const layout = layoutTextLines(t);
        const fontSize = Math.max(1, t.fontSize);
        const spacing = Number.isFinite(t.letterSpacing) ? t.letterSpacing : 0;
        const topOffset = Math.max(0, (layout.lineHeightPx - fontSize) * 0.12);
        const baselineOffset = topOffset + fontSize * 0.85;

        let solidRgb: readonly [number, number, number] | null = null;
        let fillAlpha = 0;
        let shadingName: ReturnType<typeof PDFName.of> | null = null;

        if (t.fill) {
          if (t.fill.kind === 'solid') {
            const parsed = parseColor(t.fill.color);
            if (parsed && parsed.a > 0) {
              solidRgb = [parsed.r / 255, parsed.g / 255, parsed.b / 255];
              fillAlpha = opacity * (parsed.a / 255) * (t.fill.opacity ?? 1);
            }
          } else {
            const norm = normalizeGradientStops(t.fill.stops);
            if (norm.length > 0) {
              const isZeroLinear =
                t.fill.kind === 'linear-gradient' &&
                Math.pow((t.fill.x1 - t.fill.x0) * t.width, 2) +
                  Math.pow((t.fill.y1 - t.fill.y0) * t.height, 2) <=
                  1e-8;
              const isZeroRadial =
                t.fill.kind === 'radial-gradient' &&
                Math.max(0, t.fill.r) * Math.max(t.width, t.height) <= 1e-6;
              if (norm.length === 1 || isZeroLinear || isZeroRadial) {
                const stop = isZeroRadial ? norm[norm.length - 1] : norm[0];
                solidRgb = [stop.r, stop.g, stop.b];
                fillAlpha = opacity * stop.a * (t.fill.opacity ?? 1);
              } else {
                const maxStopAlpha = norm.reduce((acc, s) => Math.max(acc, s.a), 0);
                fillAlpha = opacity * maxStopAlpha * (t.fill.opacity ?? 1);
                if (fillAlpha > 0) {
                  shadingName = registerPageShading(page, t.fill, norm, t.width, t.height);
                }
              }
            }
          }
        }

        const strokeRgba =
          t.stroke && t.stroke.width > 0 ? parseColor(t.stroke.color) : null;
        const strokeAlpha =
          t.stroke && strokeRgba ? opacity * (strokeRgba.a / 255) * (t.stroke.opacity ?? 1) : 0;

        const doFill = Boolean(t.fill && fillAlpha > 0 && (solidRgb !== null || shadingName !== null));
        const doStroke = Boolean(t.stroke && strokeAlpha > 0);
        if (doFill || doStroke) {
          for (let i = 0; i < layout.lines.length; i++) {
            const line = layout.lines[i];
            if (!line) continue;
            let safeLine = line;
            let encoded;
            try {
              encoded = font.encodeText(safeLine);
            } catch {
              let sanitized = '';
              for (const ch of line) {
                try {
                  font.encodeText(ch);
                  sanitized += ch;
                } catch {
                  sanitized += '?';
                }
              }
              safeLine = sanitized;
              encoded = font.encodeText(safeLine);
            }
            const measuredW =
              font.widthOfTextAtSize(safeLine, fontSize) +
              Math.max(0, safeLine.length - 1) * spacing;
            const lineX =
              t.align === 'center'
                ? (t.width - measuredW) / 2
                : t.align === 'right'
                  ? t.width - measuredW
                  : 0;
            const baselineY = i * layout.lineHeightPx + baselineOffset;

            if (doFill) {
              const fillOps: ReturnType<typeof pushGraphicsState>[] = [
                pushGraphicsState(),
                concatTransformationMatrix(1, 0, 0, -1, lineX, baselineY),
              ];
              if (shadingName) {
                if (fillAlpha < 0.999) {
                  fillOps.push(setGraphicsState(getAlphaStateName(page, fillAlpha, 1)));
                }
                fillOps.push(beginText(), setFontAndSize(fontName, fontSize));
                if (Math.abs(spacing) > 1e-4) {
                  fillOps.push(setCharacterSpacing(spacing));
                }
                fillOps.push(
                  setTextRenderingMode(TextRenderingMode.Clip),
                  showText(encoded),
                  endText(),
                  concatTransformationMatrix(1, 0, 0, -1, -lineX, baselineY),
                  PDFOperator.of(PDFOperatorNames.ShadingFill, [shadingName]),
                  popGraphicsState(),
                );
              } else {
                if (fillAlpha < 0.999 || (doStroke && strokeAlpha < 0.999)) {
                  fillOps.push(
                    setGraphicsState(
                      getAlphaStateName(
                        page,
                        fillAlpha,
                        doStroke ? strokeAlpha : 1,
                      ),
                    ),
                  );
                }
                if (solidRgb) {
                  fillOps.push(setFillingRgbColor(solidRgb[0], solidRgb[1], solidRgb[2]));
                }
                if (doStroke && strokeRgba && t.stroke) {
                  fillOps.push(
                    setStrokingRgbColor(
                      strokeRgba.r / 255,
                      strokeRgba.g / 255,
                      strokeRgba.b / 255,
                    ),
                    setLineWidth(t.stroke.width),
                  );
                }
                fillOps.push(beginText(), setFontAndSize(fontName, fontSize));
                if (Math.abs(spacing) > 1e-4) {
                  fillOps.push(setCharacterSpacing(spacing));
                }
                if (doStroke) {
                  fillOps.push(setTextRenderingMode(TextRenderingMode.FillAndOutline));
                }
                fillOps.push(showText(encoded), endText(), popGraphicsState());
              }
              page.pushOperators(...fillOps);
            }

            if (doStroke && (!doFill || shadingName !== null) && strokeRgba && t.stroke) {
              const strokeOps: ReturnType<typeof pushGraphicsState>[] = [
                pushGraphicsState(),
                concatTransformationMatrix(1, 0, 0, -1, lineX, baselineY),
              ];
              if (strokeAlpha < 0.999) {
                strokeOps.push(setGraphicsState(getAlphaStateName(page, 1, strokeAlpha)));
              }
              strokeOps.push(
                setStrokingRgbColor(
                  strokeRgba.r / 255,
                  strokeRgba.g / 255,
                  strokeRgba.b / 255,
                ),
                setLineWidth(t.stroke.width),
                beginText(),
                setFontAndSize(fontName, fontSize),
              );
              if (Math.abs(spacing) > 1e-4) {
                strokeOps.push(setCharacterSpacing(spacing));
              }
              strokeOps.push(
                setTextRenderingMode(TextRenderingMode.Outline),
                showText(encoded),
                endText(),
                popGraphicsState(),
              );
              page.pushOperators(...strokeOps);
            }
          }
        }
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    if (node.kind === 'image') {
      const imgNode = node as ImageNode;
      if (imgNode.width > 0 && imgNode.height > 0) {
        const imgAsset = assets.getImage(imgNode.assetId);
        const maskAsset = imgNode.mask ? assets.getMask(imgNode.mask.assetId) : undefined;
        const imageFormat = options.imageFormat ?? 'png';
        const imageQuality = Math.max(0.1, Math.min(1, options.imageQuality ?? 0.92));
        const needsSizeKey = (imgNode.mask?.feather ?? 0) > 0 || Boolean(imgNode.homography);
        const cacheKey = JSON.stringify([
          imgNode.assetId,
          imgAsset?.revision ?? 0,
          imgNode.crop,
          imgNode.homography ?? null,
          imgNode.mask ?? null,
          maskAsset?.revision ?? 0,
          needsSizeKey ? imgNode.width : null,
          needsSizeKey ? imgNode.height : null,
          imgNode.backgroundColor ?? null,
          imgNode.filters,
          imageFormat,
          imageQuality,
        ]);
        let embedded = embeddedImageCache.get(cacheKey);
        if (!embedded) {
          const encoded = await rasterizeImageNode(
            imgNode,
            assets,
            imageFormat,
            imageQuality,
          );
          if (encoded) {
            embedded =
              encoded.format === 'jpeg'
                ? await pdfDoc.embedJpg(encoded.bytes)
                : await pdfDoc.embedPng(encoded.bytes);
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
          await emitPathCommands(
            page,
            rectCmds,
            true,
            'nonzero',
            null,
            imgNode.stroke,
            opacity,
            imgNode.width,
            imgNode.height,
          );
        }
      }
      page.pushOperators(popGraphicsState());
      return;
    }

    const handler = registry.get(node.kind);
    const customCmds = handler?.computeLocalPath?.(node);
    if (customCmds && customCmds.length > 0) {
      await emitPathCommands(
        page,
        customCmds,
        true,
        'nonzero',
        null,
        node.stroke,
        opacity,
        node.width,
        node.height,
      );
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
        const padded = computeNodePaddedAabb(node);
        if (!rectsIntersect(padded, pageRect)) continue;
      }
      await emitNode(page, node, 1);
    }

    page.pushOperators(popGraphicsState());
  }

  if (options.embedMetadata) {
    const encoder = new TextEncoder();
    const docJson = JSON.stringify(serializeDocument(doc));
    await pdfDoc.attach(encoder.encode(docJson), PAPERKIT_DOCUMENT_ATTACHMENT, {
      mimeType: 'application/json',
      description: 'PaperKit serialized document state',
    });

    const assetIds = new Set<string>();
    for (const node of doc.nodes) {
      for (const id of registry.collectAssetIds(node)) {
        assetIds.add(id);
      }
    }

    const imageEntries: EmbeddedImageEntry[] = [];
    const maskEntries: EmbeddedMaskEntry[] = [];
    let imgIdx = 0;
    let maskIdx = 0;

    for (const assetId of assetIds) {
      const imgAsset = assets.getImage(assetId);
      if (imgAsset) {
        const rawPng = await readAssetRawPng(assets, assetId);
        if (rawPng) {
          const fileName = `paperkit-asset-${imgIdx++}.png`;
          await pdfDoc.attach(rawPng.bytes, fileName, {
            mimeType: 'image/png',
            description: `PaperKit original image asset ${assetId}`,
          });
          imageEntries.push({
            id: imgAsset.id,
            fileName,
            width: rawPng.width,
            height: rawPng.height,
            mimeType: imgAsset.mimeType,
            name: imgAsset.name,
          });
        }
        continue;
      }

      const maskAsset = assets.getMask(assetId);
      if (maskAsset) {
        const fileName = `paperkit-mask-${maskIdx++}.bin`;
        await pdfDoc.attach(maskAsset.data, fileName, {
          mimeType: 'application/octet-stream',
          description: `PaperKit alpha mask asset ${assetId}`,
        });
        maskEntries.push({
          id: maskAsset.id,
          fileName,
          width: maskAsset.width,
          height: maskAsset.height,
        });
      }
    }

    const manifest: PdfEmbeddedManifest = {
      version: 1,
      images: imageEntries,
      masks: maskEntries,
    };
    await pdfDoc.attach(
      encoder.encode(JSON.stringify(manifest)),
      PAPERKIT_MANIFEST_ATTACHMENT,
      {
        mimeType: 'application/json',
        description: 'PaperKit embedded assets manifest',
      },
    );
  }

  return pdfDoc.save();
}
