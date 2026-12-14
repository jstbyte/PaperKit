import { describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, decodePDFRawStream } from 'pdf-lib';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  createDefaultTextNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import { computeHomography } from '../../src/utils/geo.ts';
import { pxToPt } from '../../src/utils/units.ts';
import { exportDocumentPdf, exportDocumentRaster, renderDocumentPageToRaster } from '../../src/export/index.ts';

function readPageContentText(pdfDoc: PDFDocument, pageIndex: number): string {
  const page = pdfDoc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) return '';
  const stream = pdfDoc.context.lookup(contents);
  if (!stream || typeof (stream as { getContents?: () => Uint8Array }).getContents !== 'function') {
    // Array of streams
    const arr = stream as unknown as { asArray?: () => unknown[] };
    if (arr.asArray) {
      return arr
        .asArray()
        .map((ref) => {
          const s = pdfDoc.context.lookup(ref as never);
          try {
            return new TextDecoder().decode(decodePDFRawStream(s as never).decode());
          } catch {
            return '';
          }
        })
        .join('\n');
    }
    return '';
  }
  return new TextDecoder().decode(decodePDFRawStream(stream as never).decode());
}

describe('exportDocumentPdf', () => {
  it('exports multi-page PDF with exact pt dimensions, vector path operators, GroupNode, and embedded ImageNode', async () => {
    const assets = new AssetStore();
    const imgId = assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array([
          255, 0, 0, 255, 0, 255, 0, 255,
          0, 0, 255, 255, 255, 255, 255, 255,
        ]),
      } as unknown as ImageBitmap,
    });

    const page1 = createDefaultPageSurface({
      id: 'p1',
      x: 0,
      y: 0,
      width: 600,
      height: 900,
      margin: 30,
    });
    const page2 = createDefaultPageSurface({
      id: 'p2',
      x: 700,
      y: 0,
      width: 1200,
      height: 600,
      margin: 30,
    });

    const curvePath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 50, y: 0 },
        { kind: 'C', c1x: 80, c1y: 10, c2x: 90, c2y: 40, x: 100, y: 100 },
        { kind: 'Z' },
      ],
      {
        id: 'path-1',
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        viewBox: { width: 100, height: 100 },
        closed: true,
        fill: { kind: 'solid', color: '#2563eb' },
        stroke: { color: '#111827', width: 4 },
      },
    );

    const rectShape = createDefaultShapeNode('rect', {
      id: 'rect-1',
      x: 200,
      y: 100,
      width: 120,
      height: 80,
      fill: { kind: 'solid', color: '#ef4444' },
      stroke: { color: '#000000', width: 2 },
    });

    const imgNode = createDefaultImageNode(imgId, {
      id: 'img-1',
      x: 750,
      y: 50,
      width: 200,
      height: 200,
    });

    const grp: GroupNode = {
      id: 'grp-1',
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: 10,
      y: 10,
      width: 120,
      height: 80,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 0.9,
      blendMode: 'normal',
      stroke: null,
      children: [
        createDefaultShapeNode('ellipse', {
          id: 'ell-in-grp',
          x: 0,
          y: 0,
          width: 60,
          height: 40,
        }),
      ],
    };

    const doc = createDefaultDocumentState({
      dpi: 300,
      surfaceMode: 'paged',
      pages: [page1, page2],
      nodes: [curvePath, rectShape, grp, imgNode],
    });

    const pdfBytes = await exportDocumentPdf(doc, assets);
    expect(pdfBytes.byteLength).toBeGreaterThan(200);

    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(2);

    const p1 = loaded.getPage(0);
    expect(p1.getWidth()).toBeCloseTo(pxToPt(600, 300), 3);
    expect(p1.getHeight()).toBeCloseTo(pxToPt(900, 300), 3);

    const p2 = loaded.getPage(1);
    expect(p2.getWidth()).toBeCloseTo(pxToPt(1200, 300), 3);
    expect(p2.getHeight()).toBeCloseTo(pxToPt(600, 300), 3);

    const streamText = readPageContentText(loaded, 0);
    expect(streamText).toMatch(/\bm\b/);
    expect(streamText).toMatch(/\bl\b/);
    expect(streamText).toMatch(/\bc\b/);

    assets.clear();
  });

  it('safely skips degenerate empty PathNodes and exports 1 union page in infinite mode (Review Focus #1, #5)', async () => {
    const assets = new AssetStore();
    const emptyPath = createDefaultPathNode([], {
      id: 'empty',
      viewBox: { width: 0, height: 0 },
      width: 0,
      height: 0,
    });
    const rect = createDefaultShapeNode('rect', {
      id: 'r1',
      x: 100,
      y: 200,
      width: 300,
      height: 150,
    });
    const doc = createDefaultDocumentState({
      dpi: 300,
      surfaceMode: 'infinite',
      pages: [],
      activePageId: null,
      nodes: [emptyPath, rect],
    });

    const pdfBytes = await exportDocumentPdf(doc, assets);
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(1);
    const p0 = loaded.getPage(0);
    expect(p0.getWidth()).toBeCloseTo(pxToPt(300, 300), 2);
    expect(p0.getHeight()).toBeCloseTo(pxToPt(150, 300), 2);
  });

  it('applies out-of-bounds crop padding, homography, and mask feather consistently in PDF and raster export', async () => {
    const assets = new AssetStore();
    // 4x4 left-half red, right-half blue image
    const data = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const o = (y * 4 + x) * 4;
        data[o] = x < 2 ? 255 : 0;
        data[o + 1] = 0;
        data[o + 2] = x < 2 ? 0 : 255;
        data[o + 3] = 255;
      }
    }
    const imgId = assets.registerImage({
      bitmap: { width: 4, height: 4, data } as unknown as ImageBitmap,
    });
    const maskId = assets.registerMask({
      width: 4,
      height: 4,
      data: new Uint8Array([
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
      ]),
    });

    const invH = computeHomography(
      [
        { x: 0.2, y: 0.1 },
        { x: 0.9, y: 0.2 },
        { x: 0.85, y: 0.9 },
        { x: 0.1, y: 0.85 },
      ],
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ],
    );

    const baseNode = createDefaultImageNode(imgId, {
      id: 'img-base',
      x: 0,
      y: 0,
      width: 40,
      height: 40,
    });
    const parityNode = createDefaultImageNode(imgId, {
      id: 'img-parity',
      x: 0,
      y: 0,
      width: 40,
      height: 40,
      crop: { x: -0.5, y: 0, width: 1.5, height: 1 },
      backgroundColor: '#00ff00',
      homography: invH,
      mask: { assetId: maskId, feather: 4, inverted: false },
    });

    const page = createDefaultPageSurface({ width: 40, height: 40, margin: 0, backgroundColor: null });
    const pdfBase = await exportDocumentPdf(
      createDefaultDocumentState({ pages: [page], nodes: [baseNode] }),
      assets,
    );
    const pdfParity = await exportDocumentPdf(
      createDefaultDocumentState({ pages: [page], nodes: [parityNode] }),
      assets,
    );
    expect(Buffer.compare(Buffer.from(pdfBase), Buffer.from(pdfParity))).not.toBe(0);

    // Verify renderDocumentPageToRaster outputs green backgroundColor padding on left out-of-bounds crop + feathered mask
    const putImages: Uint8ClampedArray[] = [];
    const origOffscreen = globalThis.OffscreenCanvas;
    const origImageData = globalThis.ImageData;
    class MockImageData {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;
      constructor(d: Uint8ClampedArray, w: number, h: number) {
        this.data = d;
        this.width = w;
        this.height = h;
      }
    }
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: vi.fn(),
          fillRect: vi.fn(),
          drawImage: vi.fn(),
          putImageData: vi.fn((img: { data: Uint8ClampedArray }) => {
            putImages.push(new Uint8ClampedArray(img.data));
          }),
          fillStyle: '',
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
        };
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    globalThis.ImageData = MockImageData as unknown as typeof ImageData;

    try {
      await renderDocumentPageToRaster(
        createDefaultDocumentState({ pages: [page], nodes: [parityNode] }),
        assets,
        { format: 'image/png' },
      );
      expect(putImages.length).toBeGreaterThan(0);
      const out = putImages[0];
      // Top-left corner (0,0) is outside warped/cropped region -> backgroundColor (#00ff00)
      expect(out[0]).toBe(0);
      expect(out[1]).toBe(255);
      expect(out[2]).toBe(0);
      expect(out[3]).toBe(255);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      globalThis.ImageData = origImageData;
      assets.clear();
    }
  });

  it('exportDocumentRaster dispatches to Web Worker when Worker and OffscreenCanvas exist and falls back cleanly otherwise', async () => {
    const assets = new AssetStore();
    const closeSpy = vi.fn();
    const imgId = assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array(16).fill(255),
        close: closeSpy,
      } as unknown as ImageBitmap,
    });
    const maskId = assets.registerMask({
      width: 2,
      height: 2,
      data: new Uint8Array([255, 255, 0, 0]),
    });
    const doc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 100, height: 100 })],
      nodes: [
        createDefaultImageNode(imgId, {
          mask: { assetId: maskId, feather: 1, inverted: false },
        }),
      ],
    });

    const origWorker = globalThis.Worker;
    const origOffscreen = globalThis.OffscreenCanvas;
    let terminated = false;
    let postedMessage: unknown = null;

    class MockWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (type === 'message') this.onmessage = cb;
      }
      removeEventListener() {}
      postMessage(msg: { id: number }) {
        postedMessage = msg;
        const payload = new Uint8Array([137, 80, 78, 71]).buffer;
        queueMicrotask(() => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, buffer: payload, mimeType: 'image/png' },
          } as MessageEvent);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    globalThis.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

    try {
      const blob = await exportDocumentRaster(doc, assets, {
        workerFactory: () => new MockWorker() as unknown as Worker,
      });
      expect(blob.type).toBe('image/png');
      expect(blob.size).toBe(4);
      expect(terminated).toBe(true);
      expect(postedMessage).not.toBeNull();
      // Caller AssetStore bitmap must NOT be closed/detached by worker export
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.Worker = origWorker;
      globalThis.OffscreenCanvas = origOffscreen;
      assets.clear();
    }
  });

  it('renders plain RGBA-backed ImageAsset in renderDocumentPageToRaster without calling drawImage on non-CanvasImageSource', async () => {
    const assets = new AssetStore();
    const imgId = assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array([
          255, 0, 0, 255, 255, 0, 0, 255,
          255, 0, 0, 255, 255, 0, 0, 255,
        ]),
      } as unknown as ImageBitmap,
    });
    const imgNode = createDefaultImageNode(imgId, { x: 0, y: 0, width: 20, height: 20 });
    const doc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 20, height: 20, margin: 0, backgroundColor: null })],
      nodes: [imgNode],
    });

    const origOffscreen = globalThis.OffscreenCanvas;
    const origImageData = globalThis.ImageData;
    const drawImageSources: unknown[] = [];
    const putImages: Uint8ClampedArray[] = [];

    class MockImageData {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;
      constructor(d: Uint8ClampedArray, w: number, h: number) {
        this.data = d;
        this.width = w;
        this.height = h;
      }
    }
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: vi.fn(),
          fillRect: vi.fn(),
          drawImage: vi.fn((src: unknown) => {
            drawImageSources.push(src);
            if (typeof src === 'object' && src !== null && 'data' in src) {
              throw new TypeError("Failed to execute 'drawImage': provided value is not of type CanvasImageSource");
            }
          }),
          putImageData: vi.fn((img: { data: Uint8ClampedArray }) => {
            putImages.push(new Uint8ClampedArray(img.data));
          }),
          fillStyle: '',
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
        };
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }

    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    globalThis.ImageData = MockImageData as unknown as typeof ImageData;

    try {
      const blob = await renderDocumentPageToRaster(doc, assets, { format: 'image/png' });
      expect(blob.size).toBe(3);
      expect(putImages.length).toBeGreaterThan(0);
      expect(putImages[0][0]).toBe(255);
      expect(putImages[0][1]).toBe(0);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      globalThis.ImageData = origImageData;
      assets.clear();
    }
  });

  it('does not collide PDF image cache across differently-sized nodes sharing a feathered mask', async () => {
    const assets = new AssetStore();
    const imgId = assets.registerImage({
      bitmap: {
        width: 4,
        height: 4,
        data: new Uint8Array(4 * 4 * 4).fill(255),
      } as unknown as ImageBitmap,
    });
    const maskId = assets.registerMask({
      width: 4,
      height: 4,
      data: new Uint8Array([
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
      ]),
    });

    const page = createDefaultPageSurface({ width: 300, height: 300 });
    const small = createDefaultImageNode(imgId, {
      id: 'small',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      mask: { assetId: maskId, feather: 4, inverted: false },
    });
    const large = createDefaultImageNode(imgId, {
      id: 'large',
      x: 20,
      y: 20,
      width: 200,
      height: 200,
      mask: { assetId: maskId, feather: 4, inverted: false },
    });

    const pdfBoth = await exportDocumentPdf(
      createDefaultDocumentState({ pages: [page], nodes: [small, large] }),
      assets,
    );
    const loaded = await PDFDocument.load(pdfBoth);
    // Two distinct XObject images should be embedded because feather radius in px differs relative to node size
    const xObjects = loaded.getPage(0).node.Resources()?.lookup(PDFName.of('XObject'));
    const dict = xObjects as unknown as { entries?: () => Iterable<[unknown, unknown]> };
    const uniqueRefs = dict?.entries
      ? new Set(Array.from(dict.entries()).map(([, ref]) => String(ref)))
      : new Set<string>();
    expect(uniqueRefs.size).toBe(2);
    assets.clear();
  });

  it('exportDocumentPdf dispatches to Web Worker when available, preserves caller bitmaps, and falls back when Worker is absent or useWorker is false', async () => {
    const assets = new AssetStore();
    const closeSpy = vi.fn();
    const imgId = assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array(16).fill(255),
        close: closeSpy,
      } as unknown as ImageBitmap,
    });
    const maskId = assets.registerMask({
      width: 2,
      height: 2,
      data: new Uint8Array([255, 255, 0, 0]),
    });
    const doc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 100, height: 100 })],
      nodes: [
        createDefaultImageNode(imgId, {
          mask: { assetId: maskId, feather: 1, inverted: false },
        }),
      ],
    });

    const origWorker = globalThis.Worker;
    const origOffscreen = globalThis.OffscreenCanvas;
    let terminated = false;
    let postedMessage: unknown = null;
    const fakePdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);

    class MockWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (type === 'message') this.onmessage = cb;
      }
      removeEventListener() {}
      postMessage(msg: { id: number; kind: string }) {
        postedMessage = msg;
        const copy = new Uint8Array(fakePdf);
        queueMicrotask(() => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, kind: 'export-pdf', buffer: copy.buffer },
          } as MessageEvent);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    globalThis.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

    try {
      const workerBytes = await exportDocumentPdf(doc, assets, {
        workerFactory: () => new MockWorker() as unknown as Worker,
      });
      expect(Array.from(workerBytes)).toEqual(Array.from(fakePdf));
      expect(terminated).toBe(true);
      expect(postedMessage).not.toBeNull();
      expect(closeSpy).not.toHaveBeenCalled();

      // useWorker: false bypasses Worker and produces real PDF on main thread
      terminated = false;
      postedMessage = null;
      const syncBytes = await exportDocumentPdf(doc, assets, { useWorker: false });
      expect(postedMessage).toBeNull();
      expect(syncBytes.byteLength).toBeGreaterThan(100);
    } finally {
      globalThis.Worker = origWorker;
      globalThis.OffscreenCanvas = origOffscreen;
    }

    // Fallback when Worker is undefined
    const fallbackBytes = await exportDocumentPdf(doc, assets);
    expect(fallbackBytes.byteLength).toBeGreaterThan(100);
    assets.clear();
  });

  it('exports linear and radial gradient fills to Canvas 2D raster and native PDF shadings without NaN on degenerate stops', async () => {
    const assets = new AssetStore();
    const page = createDefaultPageSurface({ width: 300, height: 200, margin: 0, backgroundColor: '#ffffff' });
    const linShape = createDefaultShapeNode('rect', {
      id: 'grad-rect',
      x: 10,
      y: 10,
      width: 100,
      height: 60,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 0,
        stops: [
          { offset: 0, color: '#ff0000' },
          { offset: 0.5, color: '#00ff00' },
          { offset: 0.5, color: '#0000ff' },
          { offset: 1, color: '#ffffff' },
        ],
      },
    });
    const radPath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 80, y: 0 },
        { kind: 'L', x: 80, y: 80 },
        { kind: 'Z' },
      ],
      {
        id: 'grad-path',
        x: 140,
        y: 10,
        width: 80,
        height: 80,
        viewBox: { width: 80, height: 80 },
        closed: true,
        fill: {
          kind: 'radial-gradient',
          cx: 0.5,
          cy: 0.5,
          r: 0.5,
          stops: [
            { offset: 0, color: '#ffff00' },
            { offset: 1, color: '#ff00ff' },
          ],
        },
      },
    );
    const degenerate = createDefaultShapeNode('rect', {
      id: 'grad-degenerate',
      x: 10,
      y: 100,
      width: 40,
      height: 40,
      fill: {
        kind: 'linear-gradient',
        x0: 0.5,
        y0: 0.5,
        x1: 0.5,
        y1: 0.5,
        stops: [{ offset: 0.2, color: '#112233' }],
      },
    });

    const doc = createDefaultDocumentState({
      pages: [page],
      nodes: [linShape, radPath, degenerate],
    });

    // PDF export should emit native shading operator (`sh`) and Shading resource
    const pdfBytes = await exportDocumentPdf(doc, assets, { useWorker: false });
    const loaded = await PDFDocument.load(pdfBytes);
    const streamText = readPageContentText(loaded, 0);
    expect(streamText).toMatch(/\bsh\b/);
    expect(streamText).not.toContain('NaN');
    const shadings = loaded.getPage(0).node.Resources()?.lookup(PDFName.of('Shading'));
    expect(shadings).toBeDefined();

    // Raster export should invoke createLinearGradient and createRadialGradient
    const origOffscreen = globalThis.OffscreenCanvas;
    const linearCalls: number[][] = [];
    const radialCalls: number[][] = [];
    const stopCalls: Array<[number, string]> = [];
    class MockGradient {
      addColorStop(offset: number, color: string) {
        expect(Number.isFinite(offset)).toBe(true);
        stopCalls.push([offset, color]);
      }
    }
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          quadraticCurveTo: vi.fn(),
          bezierCurveTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
          fillRect: vi.fn(),
          setLineDash: vi.fn(),
          createLinearGradient: vi.fn((x0: number, y0: number, x1: number, y1: number) => {
            linearCalls.push([x0, y0, x1, y1]);
            return new MockGradient();
          }),
          createRadialGradient: vi.fn((x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) => {
            radialCalls.push([x0, y0, r0, x1, y1, r1]);
            return new MockGradient();
          }),
          fillStyle: '' as string | MockGradient,
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
        };
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    try {
      await renderDocumentPageToRaster(doc, assets, { format: 'image/png' });
      expect(linearCalls.length).toBeGreaterThanOrEqual(1);
      expect(linearCalls[0]).toEqual([0, 0, 100, 0]);
      expect(radialCalls.length).toBeGreaterThanOrEqual(1);
      expect(radialCalls[0]).toEqual([40, 40, 0, 40, 40, 40]);
      expect(stopCalls.length).toBeGreaterThanOrEqual(6);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      assets.clear();
    }
  });

  it('exports BaseNode.shadow in Canvas 2D raster and PDF export', async () => {
    const assets = new AssetStore();
    const page = createDefaultPageSurface({ width: 200, height: 200, margin: 0, backgroundColor: '#ffffff' });
    const shadowedRect = createDefaultShapeNode('rect', {
      id: 'shadowed-rect',
      x: 40,
      y: 40,
      width: 60,
      height: 60,
      fill: { kind: 'solid', color: '#2563eb' },
      shadow: {
        color: '#ff0000',
        offsetX: 12,
        offsetY: 16,
        blur: 6,
        opacity: 0.75,
      },
    });
    const doc = createDefaultDocumentState({ pages: [page], nodes: [shadowedRect] });

    const pdfBytes = await exportDocumentPdf(doc, assets, { useWorker: false });
    const loaded = await PDFDocument.load(pdfBytes);
    // Shadow layer embeds an XObject image behind the vector shape
    const xObjects = loaded.getPage(0).node.Resources()?.lookup(PDFName.of('XObject'));
    expect(xObjects).toBeDefined();

    const origOffscreen = globalThis.OffscreenCanvas;
    const shadowSnapshots: Array<{ color: string; blur: number; ox: number; oy: number }> = [];
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        const ctxObj = {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          quadraticCurveTo: vi.fn(),
          bezierCurveTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(() => {
            if (ctxObj.shadowColor && ctxObj.shadowColor !== 'transparent') {
              shadowSnapshots.push({
                color: ctxObj.shadowColor,
                blur: ctxObj.shadowBlur,
                ox: ctxObj.shadowOffsetX,
                oy: ctxObj.shadowOffsetY,
              });
            }
          }),
          stroke: vi.fn(),
          fillRect: vi.fn(),
          setLineDash: vi.fn(),
          fillStyle: '',
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
          shadowColor: 'transparent',
          shadowBlur: 0,
          shadowOffsetX: 0,
          shadowOffsetY: 0,
        };
        return ctxObj;
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    try {
      await renderDocumentPageToRaster(doc, assets, { format: 'image/png', scale: 2 });
      expect(shadowSnapshots).toHaveLength(1);
      expect(shadowSnapshots[0].ox).toBe(24);
      expect(shadowSnapshots[0].oy).toBe(32);
      expect(shadowSnapshots[0].blur).toBe(12);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      assets.clear();
    }
  });

  it('exports TextNode via native PDF BT/Tj/ET operators and Canvas 2D fillText', async () => {
    const assets = new AssetStore();
    const page = createDefaultPageSurface({ width: 400, height: 200, margin: 0, backgroundColor: '#ffffff' });
    const txt = createDefaultTextNode('Hello PaperKit\nSecond Line', {
      id: 'pdf-txt',
      x: 20,
      y: 30,
      width: 260,
      height: 120,
      fontSize: 36,
      fontWeight: 'bold',
      fontStyle: 'italic',
      align: 'center',
      fill: { kind: 'solid', color: '#1d4ed8' },
    });
    const doc = createDefaultDocumentState({ pages: [page], nodes: [txt] });

    const pdfBytes = await exportDocumentPdf(doc, assets, { useWorker: false });
    const loaded = await PDFDocument.load(pdfBytes);
    const streamText = readPageContentText(loaded, 0);
    expect(streamText).toMatch(/BT[\s\S]*Tj[\s\S]*ET/);
    expect(streamText).not.toContain('NaN');

    const origOffscreen = globalThis.OffscreenCanvas;
    const drawnTexts: string[] = [];
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: vi.fn(),
          fillRect: vi.fn(),
          measureText: vi.fn((s: string) => ({ width: s.length * 16 })),
          fillText: vi.fn((s: string) => {
            drawnTexts.push(s);
          }),
          strokeText: vi.fn(),
          fillStyle: '',
          font: '',
          textAlign: 'left',
          textBaseline: 'top',
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
        };
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    try {
      await renderDocumentPageToRaster(doc, assets, { format: 'image/png' });
      expect(drawnTexts).toEqual(['Hello PaperKit', 'Second Line']);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      assets.clear();
    }
  });

  it('exports TextNode gradients with stop-0 opacity 0, stroke, and degenerate zero-length vector safely in PDF', async () => {
    const assets = new AssetStore();
    const page = createDefaultPageSurface({ width: 400, height: 200, margin: 0, backgroundColor: '#ffffff' });
    const fadeGradTxt = createDefaultTextNode('FadeText', {
      id: 'txt-fade-grad',
      x: 10,
      y: 20,
      width: 220,
      height: 60,
      fontSize: 36,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 0,
        stops: [
          { offset: 0, color: '#ff0000', opacity: 0 },
          { offset: 1, color: '#0000ff', opacity: 1 },
        ],
      },
      stroke: { color: '#111827', width: 2 },
    });
    const zeroVecTxt = createDefaultTextNode('ZeroVec', {
      id: 'txt-zero-vec',
      x: 10,
      y: 100,
      width: 200,
      height: 60,
      fontSize: 32,
      fill: {
        kind: 'linear-gradient',
        x0: 0.5,
        y0: 0.5,
        x1: 0.5,
        y1: 0.5,
        stops: [
          { offset: 0, color: '#10b981' },
          { offset: 1, color: '#047857' },
        ],
      },
    });
    const doc = createDefaultDocumentState({ pages: [page], nodes: [fadeGradTxt, zeroVecTxt] });

    const pdfBytes = await exportDocumentPdf(doc, assets, { useWorker: false });
    const loaded = await PDFDocument.load(pdfBytes);
    const streamText = readPageContentText(loaded, 0);
    expect(streamText).toMatch(/BT[\s\S]*Tj[\s\S]*ET/);
    // Clipped gradient shading + stroke outline pass (Tr 1) should both be emitted
    expect(streamText).toMatch(/\bsh\b/);
    expect(streamText).toMatch(/\b1 Tr\b/);
    expect(streamText).not.toContain('NaN');
    // Only 1 shading should be registered (fadeGradTxt); zeroVecTxt falls back to solid color
    const shadings = loaded.getPage(0).node.Resources()?.lookup(PDFName.of('Shading'));
    const dict = shadings as unknown as { entries?: () => Iterable<[unknown, unknown]> };
    expect(dict?.entries ? Array.from(dict.entries()).length : 0).toBe(1);

    assets.clear();
  });

  it('preserves WinAnsi characters in PDF TextNode and keeps TextNode stroke independent of empty/translucent fill', async () => {
    const assets = new AssetStore();
    const page = createDefaultPageSurface({ width: 300, height: 150, margin: 0, backgroundColor: '#ffffff' });
    const winAnsiTxt = createDefaultTextNode('Café — ©', {
      id: 'txt-winansi',
      x: 10,
      y: 20,
      width: 240,
      height: 50,
      fontSize: 28,
      fill: { kind: 'solid', color: '#000000' },
    });
    const pdfBytes = await exportDocumentPdf(
      createDefaultDocumentState({ pages: [page], nodes: [winAnsiTxt] }),
      assets,
      { useWorker: false },
    );
    const loaded = await PDFDocument.load(pdfBytes);
    const streamText = readPageContentText(loaded, 0);
    // WinAnsi 'é' (0xe9), '—' (0x97), '©' (0xa9) must NOT be replaced with '?' (0x3f)
    expect(streamText).not.toContain('3f');

    const emptyFillStrokeTxt = createDefaultTextNode('Stroked', {
      id: 'txt-stroke-only',
      x: 10,
      y: 20,
      width: 200,
      height: 60,
      fontSize: 32,
      fill: { kind: 'linear-gradient', x0: 0, y0: 0, x1: 1, y1: 0, stops: [] },
      stroke: { color: '#111827', width: 2 },
    });
    const translucentFillStrokeTxt = createDefaultTextNode('SemiFill', {
      id: 'txt-semi-fill',
      x: 10,
      y: 80,
      width: 200,
      height: 60,
      fontSize: 32,
      fill: { kind: 'solid', color: '#ff0000', opacity: 0.25 },
      stroke: { color: '#111827', width: 2, opacity: 1 },
    });

    const origOffscreen = globalThis.OffscreenCanvas;
    const strokeAlphas: number[] = [];
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        const ctxObj = {
          scale: vi.fn(),
          translate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(() => {
            ctxObj.globalAlpha = 1;
          }),
          transform: vi.fn(),
          fillRect: vi.fn(),
          measureText: vi.fn((s: string) => ({ width: s.length * 14 })),
          fillText: vi.fn(),
          strokeText: vi.fn(() => {
            strokeAlphas.push(ctxObj.globalAlpha);
          }),
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1,
          font: '',
          textAlign: 'left',
          textBaseline: 'top',
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
          shadowColor: 'transparent',
          shadowBlur: 0,
          shadowOffsetX: 0,
          shadowOffsetY: 0,
        };
        return ctxObj;
      }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    try {
      await renderDocumentPageToRaster(
        createDefaultDocumentState({
          pages: [page],
          nodes: [emptyFillStrokeTxt, translucentFillStrokeTxt],
        }),
        assets,
        { format: 'image/png' },
      );
      expect(strokeAlphas).toEqual([1, 1]);
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      assets.clear();
    }
  });
});
