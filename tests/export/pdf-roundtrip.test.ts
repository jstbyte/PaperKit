import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { AssetStore, type BitmapLike } from '../../src/core/assets/asset-store.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  createDefaultTextNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import { pxToPt } from '../../src/utils/units.ts';
import { exportDocumentPdf, importDocumentPdf } from '../../src/export/index.ts';
import { decodePngToRgba, encodeRgbaPng } from '../../src/export/png-codec.ts';

interface PixelBitmap extends BitmapLike {
  readonly data: Uint8Array;
}

function makeBitmap(width: number, height: number, data: Uint8Array): PixelBitmap {
  return { width, height, data };
}

describe('PDF compression and lossless round-trip', () => {
  it('compresses repeating RGBA image payloads with deflate instead of storing raw pixels', async () => {
    const assets = new AssetStore();
    const width = 128;
    const height = 128;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 40;
      rgba[i + 1] = 120;
      rgba[i + 2] = 200;
      rgba[i + 3] = 255;
    }

    const imgId = assets.registerImage({
      bitmap: makeBitmap(width, height, rgba),
      name: 'solid.png',
    });

    const doc = createDefaultDocumentState({
      dpi: 300,
      pages: [createDefaultPageSurface({ id: 'p1', width: 512, height: 512, margin: 0 })],
      nodes: [
        createDefaultImageNode(imgId, {
          id: 'img-compressed',
          width: 256,
          height: 256,
        }),
      ],
    });

    const pdfBytes = await exportDocumentPdf(doc, assets, {
      imageFormat: 'png',
    });

    // Uncompressed 128x128 RGBA is 65,536 bytes; deflated PDF should be far smaller.
    expect(pdfBytes.byteLength).toBeLessThan(12_000);

    // Raw PNG codec also compresses repeating patterns cleanly and decodes losslessly.
    const pngBytes = await encodeRgbaPng(width, height, rgba);
    expect(pngBytes.byteLength).toBeLessThan(2_000);
    const decoded = await decodePngToRgba(pngBytes);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(decoded.data[0]).toBe(40);
    expect(decoded.data[1]).toBe(120);
    expect(decoded.data[2]).toBe(200);
    expect(decoded.data[3]).toBe(255);
  });

  it('uses lossless PNG by default even when OffscreenCanvas is available, and uses opt-in JPEG only when requested on opaque images', async () => {
    const convertFormats: Array<{ type?: string; quality?: number }> = [];
    // Minimal 1x1 valid baseline JPEG so pdf-lib embedJpg succeeds.
    const TINY_JPEG = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
      0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02,
      0x02, 0x03, 0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04,
      0x05, 0x0a, 0x07, 0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d,
      0x0e, 0x12, 0x10, 0x0d, 0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14,
      0x15, 0x15, 0x15, 0x0c, 0x0f, 0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff,
      0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00,
      0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xda, 0x00, 0x08,
      0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
    ]);

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return { putImageData: () => undefined };
      }
      async convertToBlob(opts?: { type?: string; quality?: number }): Promise<Blob> {
        convertFormats.push(opts ?? {});
        return new Blob([TINY_JPEG], { type: opts?.type ?? 'image/jpeg' });
      }
    }
    class MockImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, w: number, h: number) {
        this.data = data;
        this.width = w;
        this.height = h;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    vi.stubGlobal('ImageData', MockImageData);
    try {
      const assets = new AssetStore();
      const opaqueId = assets.registerImage({
        bitmap: makeBitmap(1, 1, new Uint8Array([10, 20, 30, 255])),
      });
      const alphaId = assets.registerImage({
        bitmap: makeBitmap(1, 1, new Uint8Array([10, 20, 30, 128])),
      });
      const doc = createDefaultDocumentState({
        pages: [createDefaultPageSurface({ id: 'p1', width: 200, height: 200, margin: 0 })],
        nodes: [
          createDefaultImageNode(opaqueId, { id: 'opaque', width: 50, height: 50 }),
          createDefaultImageNode(alphaId, { id: 'alpha', x: 60, width: 50, height: 50 }),
        ],
      });

      // Default must stay 100% lossless PNG (never invoke lossy JPEG encoder).
      const losslessBytes = await exportDocumentPdf(doc, assets);
      expect(losslessBytes.byteLength).toBeGreaterThan(100);
      expect(convertFormats).toEqual([]);

      // Explicit opt-in JPEG applies only to opaque images.
      const optInBytes = await exportDocumentPdf(doc, assets, {
        imageFormat: 'jpeg',
        imageQuality: 0.72,
      });
      expect(optInBytes.byteLength).toBeGreaterThan(100);
      expect(convertFormats).toEqual([{ type: 'image/jpeg', quality: 0.72 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('losslessly round-trips DocumentState, crops, filters, masks, groups, and raw assets when embedMetadata is true', async () => {
    const exportAssets = new AssetStore();
    const width = 8;
    const height = 6;
    const rawPixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rawPixels[off] = x * 30;
        rawPixels[off + 1] = y * 40;
        rawPixels[off + 2] = (x + y) * 15;
        rawPixels[off + 3] = x === 0 ? 128 : 255;
      }
    }
    const imgId = exportAssets.registerImage({
      id: 'asset-photo-1',
      bitmap: makeBitmap(width, height, rawPixels),
      mimeType: 'image/png',
      name: 'hero-photo.png',
    });

    const maskData = new Uint8Array(width * height);
    for (let i = 0; i < maskData.length; i++) {
      maskData[i] = (i * 19) % 256;
    }
    const maskId = exportAssets.registerMask({
      id: 'mask-1',
      width,
      height,
      data: maskData,
    });

    const page1 = createDefaultPageSurface({
      id: 'p1',
      name: 'Front',
      x: 0,
      y: 0,
      width: 1200,
      height: 1800,
      margin: 60,
      backgroundColor: '#fefefe',
    });
    const page2 = createDefaultPageSurface({
      id: 'p2',
      name: 'Back',
      x: 1300,
      y: 0,
      width: 2400,
      height: 1200,
      margin: 80,
      backgroundColor: '#f2f4f8',
    });

    const editedImage = createDefaultImageNode(imgId, {
      id: 'hero-img',
      name: 'Hero Photo',
      x: 100,
      y: 120,
      width: 400,
      height: 300,
      rotationDeg: 15,
      opacity: 0.85,
      crop: { x: 0.25, y: 0.125, width: 0.5, height: 0.75 },
      homography: [1.05, 0.02, 0, -0.01, 0.98, 0, 0, 0, 1],
      filters: [
        {
          kind: 'curves',
          curves: {
            rgb: [
              { x: 0, y: 0.05 },
              { x: 0.5, y: 0.6 },
              { x: 1, y: 0.95 },
            ],
          },
        },
        {
          kind: 'color',
          color: { exposure: 0.4, contrast: 0.2, saturation: -0.15, temperature: 12, tint: -5 },
        },
      ],
      mask: {
        assetId: maskId,
        feather: 12,
        inverted: true,
      },
      stroke: { color: '#112233', width: 4 },
    });

    const nestedImage = createDefaultImageNode(imgId, {
      id: 'nested-img',
      x: 20,
      y: 30,
      width: 120,
      height: 90,
    });

    const group: GroupNode = {
      id: 'grp-1',
      kind: 'group',
      name: 'Photo Group',
      visible: true,
      locked: false,
      x: 1400,
      y: 100,
      width: 300,
      height: 250,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      children: [nestedImage],
    };

    const bezier = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'C', c1x: 20, c1y: 5, c2x: 80, c2y: 95, x: 100, y: 100 },
        { kind: 'Z' },
      ],
      {
        id: 'path-bezier',
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        viewBox: { width: 100, height: 100 },
        closed: true,
        fill: { kind: 'solid', color: '#336699' },
      },
    );

    const shape = createDefaultShapeNode('rect', {
      id: 'shape-rect',
      x: 1420,
      y: 400,
      width: 200,
      height: 120,
      cornerRadius: 16,
      fill: { kind: 'solid', color: '#ffaa00' },
    });

    const sourceDoc = createDefaultDocumentState({
      dpi: 600,
      surfaceMode: 'paged',
      pages: [page1, page2],
      activePageId: 'p2',
      nodes: [editedImage, group, bezier, shape],
      selectedIds: ['hero-img'],
    });

    const pdfBytes = await exportDocumentPdf(sourceDoc, exportAssets, {
      embedMetadata: true,
    });

    // Must still be a valid PDF with exact page dimensions
    const parsedPdf = await PDFDocument.load(pdfBytes);
    expect(parsedPdf.getPageCount()).toBe(2);
    expect(parsedPdf.getPage(0).getWidth()).toBeCloseTo(pxToPt(1200, 600), 2);

    // Reconstruct into a completely fresh AssetStore using only the PDF bytes!
    const importAssets = new AssetStore();
    const restoredDoc = await importDocumentPdf(pdfBytes, importAssets);

    expect(restoredDoc.dpi).toBe(600);
    expect(restoredDoc.surfaceMode).toBe('paged');
    expect(restoredDoc.pages).toHaveLength(2);
    expect(restoredDoc.pages[1].name).toBe('Back');
    expect(restoredDoc.nodes).toHaveLength(4);

    const restoredImg = restoredDoc.nodes[0];
    if (restoredImg.kind !== 'image' || !('assetId' in restoredImg)) {
      throw new Error('expected image node');
    }
    expect(restoredImg.crop).toEqual({ x: 0.25, y: 0.125, width: 0.5, height: 0.75 });
    expect(restoredImg.homography).toEqual([1.05, 0.02, 0, -0.01, 0.98, 0, 0, 0, 1]);
    expect(restoredImg.filters).toHaveLength(2);
    expect(restoredImg.filters[0].kind).toBe('curves');
    expect(restoredImg.filters[1].kind).toBe('color');
    expect(restoredImg.mask).toEqual({ assetId: maskId, feather: 12, inverted: true });

    const restoredAsset = importAssets.getImage(imgId);
    expect(restoredAsset).toBeDefined();
    expect(restoredAsset?.width).toBe(width);
    expect(restoredAsset?.height).toBe(height);
    expect(restoredAsset?.name).toBe('hero-photo.png');
    const restoredPixels = (restoredAsset?.bitmap as PixelBitmap | undefined)?.data;
    expect(Array.from(restoredPixels ?? [])).toEqual(Array.from(rawPixels));

    const restoredMask = importAssets.getMask(maskId);
    expect(restoredMask).toBeDefined();
    expect(restoredMask?.width).toBe(width);
    expect(restoredMask?.height).toBe(height);
    expect(Array.from(restoredMask?.data ?? [])).toEqual(Array.from(maskData));

    const restoredGroup = restoredDoc.nodes[1];
    if (restoredGroup.kind !== 'group' || !('children' in restoredGroup)) {
      throw new Error('expected group');
    }
    expect(restoredGroup.children).toHaveLength(1);
    expect(restoredGroup.children[0].id).toBe('nested-img');
  });

  it('falls back gracefully on plain external PDFs without metadata and honors requireMetadata', async () => {
    const plainPdf = await PDFDocument.create();
    // 8.5 x 11 inches at 72 pt/in = 612 x 792 pt -> at 300 DPI = 2550 x 3300 px
    plainPdf.addPage([612, 792]);
    plainPdf.addPage([400, 600]);
    const plainBytes = await plainPdf.save();

    const assets = new AssetStore();
    const fallbackDoc = await importDocumentPdf(plainBytes, assets, { dpi: 300 });
    expect(fallbackDoc.dpi).toBe(300);
    expect(fallbackDoc.surfaceMode).toBe('paged');
    expect(fallbackDoc.pages).toHaveLength(2);
    expect(fallbackDoc.pages[0].width).toBeCloseTo(2550, 0);
    expect(fallbackDoc.pages[0].height).toBeCloseTo(3300, 0);
    expect(fallbackDoc.pages[1].x).toBeGreaterThan(fallbackDoc.pages[0].width);

    await expect(
      importDocumentPdf(plainBytes, new AssetStore(), { requireMetadata: true }),
    ).rejects.toThrow(/metadata/i);
  });

  it('importDocumentPdf hydrates AssetStore from Worker response and supports useWorker: false', async () => {
    const exportAssets = new AssetStore();
    const imgId = exportAssets.registerImage({
      id: 'w-img-1',
      bitmap: makeBitmap(2, 2, new Uint8Array(16).fill(200)),
      name: 'worker.png',
    });
    const maskId = exportAssets.registerMask({
      id: 'w-mask-1',
      width: 2,
      height: 2,
      data: new Uint8Array([255, 0, 255, 0]),
    });
    const sourceDoc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ id: 'p1', width: 200, height: 200 })],
      nodes: [
        createDefaultImageNode(imgId, {
          id: 'n1',
          mask: { assetId: maskId, feather: 0, inverted: false },
        }),
      ],
    });
    const pdfBytes = await exportDocumentPdf(sourceDoc, exportAssets, {
      embedMetadata: true,
      useWorker: false,
    });

    const origWorker = globalThis.Worker;
    const origOffscreen = globalThis.OffscreenCanvas;
    let terminated = false;

    class MockImportWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (type === 'message') this.onmessage = cb;
      }
      removeEventListener() {}
      postMessage(msg: { id: number }) {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              kind: 'import-pdf',
              doc: sourceDoc,
              images: [
                {
                  id: imgId,
                  width: 2,
                  height: 2,
                  rgba: new Uint8Array(16).fill(200),
                  name: 'worker.png',
                },
              ],
              masks: [
                {
                  id: maskId,
                  width: 2,
                  height: 2,
                  data: new Uint8Array([255, 0, 255, 0]),
                },
              ],
            },
          } as MessageEvent);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    globalThis.Worker = MockImportWorker as unknown as typeof Worker;
    globalThis.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

    try {
      const workerImportAssets = new AssetStore();
      const imported = await importDocumentPdf(pdfBytes, workerImportAssets, {
        workerFactory: () => new MockImportWorker() as unknown as Worker,
      });
      expect(terminated).toBe(true);
      expect(imported.nodes).toHaveLength(1);
      expect(workerImportAssets.getImage(imgId)?.name).toBe('worker.png');
      expect(workerImportAssets.getMask(maskId)?.data[0]).toBe(255);
      workerImportAssets.clear();
    } finally {
      globalThis.Worker = origWorker;
      globalThis.OffscreenCanvas = origOffscreen;
      exportAssets.clear();
    }
  });

  it('losslessly round-trips TextNode, DropShadowStyle, and gradient Paint when embedMetadata is true', async () => {
    const assets = new AssetStore();
    const gradShape = createDefaultShapeNode('rect', {
      id: 'rt-grad',
      x: 20,
      y: 20,
      width: 120,
      height: 80,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 1,
        stops: [
          { offset: 0, color: '#ef4444' },
          { offset: 1, color: '#3b82f6' },
        ],
      },
      shadow: { color: '#000000', offsetX: 8, offsetY: 12, blur: 6, opacity: 0.4 },
    });
    const textNode = createDefaultTextNode('Rich Authoring PDF', {
      id: 'rt-text',
      x: 30,
      y: 130,
      width: 240,
      height: 80,
      fontSize: 42,
      fontWeight: 'bold',
      fontStyle: 'italic',
      letterSpacing: 1.5,
      align: 'center',
      fill: {
        kind: 'radial-gradient',
        cx: 0.5,
        cy: 0.5,
        r: 0.6,
        stops: [
          { offset: 0, color: '#111827' },
          { offset: 1, color: '#4f46e5' },
        ],
      },
      shadow: { color: '#1e293b', offsetX: 4, offsetY: 6, blur: 3 },
    });

    const sourceDoc = createDefaultDocumentState({
      dpi: 300,
      pages: [createDefaultPageSurface({ id: 'p1', width: 400, height: 300, margin: 0 })],
      nodes: [gradShape, textNode],
    });

    const pdfBytes = await exportDocumentPdf(sourceDoc, assets, {
      embedMetadata: true,
      useWorker: false,
    });
    const importAssets = new AssetStore();
    const restored = await importDocumentPdf(pdfBytes, importAssets, { useWorker: false });

    expect(restored.nodes).toHaveLength(2);
    expect(restored.nodes[0]).toEqual(gradShape);
    expect(restored.nodes[1]).toEqual(textNode);

    importAssets.clear();
    assets.clear();
  });
});
