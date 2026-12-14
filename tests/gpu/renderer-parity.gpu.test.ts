import { describe, expect, it } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import { AssetStore, selectPreviewBitmap } from '../../src/core/assets/asset-store.ts';
import { registerImageWithMipmaps } from '../../src/core/assets/mipmap-generator.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  createDefaultTextNode,
} from '../../src/core/document/types.ts';
import { exportDocumentPdf, exportDocumentRaster, importDocumentPdf } from '../../src/export/index.ts';
import { computeHomography } from '../../src/utils/geo.ts';
import { penPlugin } from '../../src/plugins/pen.ts';
import { shapesPlugin } from '../../src/plugins/shapes.ts';
import { surfacePlugin } from '../../src/plugins/surface.ts';
import { createWebGPUBackend } from '../../src/renderers/webgpu/index.ts';
import { createWebGLBackend } from '../../src/renderers/webgl/index.ts';

async function buildParityScene() {
  const engine = createPaperEngine([surfacePlugin(), shapesPlugin(), penPlugin()], {
    document: {
      initialPages: [
        createDefaultPageSurface({
          id: 'p1',
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          margin: 20,
          backgroundColor: '#ffffff',
        }),
      ],
    },
  });
  engine.viewport.setViewportSize(400, 300);
  engine.viewport.setTransform(1, 0, 0);

  // Solid red rectangle at (40, 40, 80, 80)
  engine.commands.execute('shapes.create', {
    shape: 'rect',
    x: 40,
    y: 40,
    width: 80,
    height: 80,
    fill: { kind: 'solid', color: '#ff0000' },
    stroke: null,
  });

  // Cubic Bezier green stroke path
  const path = createDefaultPathNode(
    [
      { kind: 'M', x: 0, y: 0 },
      { kind: 'C', c1x: 40, c1y: 0, c2x: 60, c2y: 80, x: 100, y: 80 },
    ],
    {
      id: 'curve-1',
      x: 150,
      y: 40,
      width: 100,
      height: 80,
      viewBox: { width: 100, height: 80 },
      stroke: { color: '#00ff00', width: 8, cap: 'round' },
      fill: null,
    },
  );
  engine.doc.addNodes([path], false);

  // 2x2 solid blue ImageBitmap with slight color filter
  const imgData = new ImageData(
    new Uint8ClampedArray([
      0, 0, 255, 255, 0, 0, 255, 255,
      0, 0, 255, 255, 0, 0, 255, 255,
    ]),
    2,
    2,
  );
  const bmp = await createImageBitmap(imgData);
  const imgId = engine.assets.registerImage({ bitmap: bmp });
  const imgNode = createDefaultImageNode(imgId, {
    id: 'img-1',
    x: 270,
    y: 40,
    width: 80,
    height: 80,
    filters: [{ kind: 'color', color: { contrast: 0.1 } }],
  });
  engine.doc.addNodes([imgNode], false);
  engine.assets.release(imgId);
  engine.doc.setSelection([]);

  return engine;
}

describe('headless Chromium GPU renderer parity', () => {
  it('renders surface, red ShapeNode, cubic PathNode, and ImageNode cleanly in WebGL2', async () => {
    const engine = await buildParityScene();
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;

    const backend = createWebGLBackend({ antialias: true });
    await engine.attachRenderer(canvas, backend, 1);
    engine.renderNow();

    const gl = canvas.getContext('webgl2')!;
    expect(gl).not.toBeNull();

    const readPixel = (x: number, y: number): Uint8Array => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 300 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };

    // White page background at (10, 10)
    const bgPx = readPixel(10, 10);
    expect(bgPx[0]).toBeGreaterThan(240);
    expect(bgPx[1]).toBeGreaterThan(240);
    expect(bgPx[2]).toBeGreaterThan(240);

    // Red ShapeNode center at (80, 80)
    const redPx = readPixel(80, 80);
    expect(redPx[0]).toBeGreaterThan(230);
    expect(redPx[1]).toBeLessThan(25);
    expect(redPx[2]).toBeLessThan(25);

    // Blue ImageNode center at (310, 80)
    const bluePx = readPixel(310, 80);
    expect(bluePx[2]).toBeGreaterThan(230);
    expect(bluePx[0]).toBeLessThan(25);

    engine.dispose();
  });

  it('compiles WGSL shaders and renders matching pixels in WebGPU when adapter is available', async () => {
    const adapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (!adapter) {
      // SwiftShader / software-only CI without Vulkan WebGPU adapter: verify graceful rejection
      const backend = createWebGPUBackend();
      const canvas = document.createElement('canvas');
      await expect(
        backend.init(canvas, (await buildParityScene()).assets, (await buildParityScene()).nodes),
      ).rejects.toThrow('WebGPU is not supported');
      return;
    }

    const engine = await buildParityScene();
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    document.body.appendChild(canvas);

    // Intercept context + device to read uncaptured errors and texture pixels directly
    const origGetContext = canvas.getContext.bind(canvas);
    let capturedContext: GPUCanvasContext | null = null;
    let capturedDevice: GPUDevice | null = null;
    const gpuErrors: string[] = [];

    let lostReason = '';
    canvas.getContext = ((type: string, ...args: unknown[]) => {
      const ctx = origGetContext(type as '2d', ...(args as []));
      if (type === 'webgpu' && ctx) {
        const gpuCtx = ctx as unknown as GPUCanvasContext;
        const origConfigure = gpuCtx.configure.bind(gpuCtx);
        gpuCtx.configure = (cfg: GPUCanvasConfiguration) => {
          capturedDevice = cfg.device;
          cfg.device.addEventListener('uncapturederror', (ev) => {
            gpuErrors.push(ev.error.message);
          });
          void cfg.device.lost.then((info) => {
            lostReason = `${info.reason}: ${info.message}`;
          });
          origConfigure({
            ...cfg,
            usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
          });
        };
        capturedContext = gpuCtx;
      }
      return ctx;
    }) as typeof canvas.getContext;

    const backend = createWebGPUBackend({ sampleCount: 4 });
    await engine.attachRenderer(canvas, backend, 1);
    engine.renderNow();

    const dev = capturedDevice!;
    const tex = capturedContext!.getCurrentTexture();
    const bytesPerRow = Math.ceil((400 * 4) / 256) * 256;
    const readBuf = dev.createBuffer({
      size: bytesPerRow * 300,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = dev.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 400, height: 300 });
    dev.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const data = new Uint8Array(readBuf.getMappedRange());
    const pxAt = (x: number, y: number): number[] => {
      const off = y * bytesPerRow + x * 4;
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      return isBgra
        ? [data[off + 2], data[off + 1], data[off], data[off + 3]]
        : [data[off], data[off + 1], data[off + 2], data[off + 3]];
    };

    const bgPx = pxAt(10, 10);
    const redPx = pxAt(80, 80);
    const bluePx = pxAt(310, 80);
    readBuf.unmap();
    readBuf.destroy();
    canvas.remove();

    expect(lostReason).toBe('');
    expect(gpuErrors).toEqual([]);
    expect(bgPx[0]).toBeGreaterThan(240);
    expect(bgPx[1]).toBeGreaterThan(240);
    expect(bgPx[2]).toBeGreaterThan(240);
    expect(redPx[0]).toBeGreaterThan(230);
    expect(redPx[1]).toBeLessThan(25);
    expect(bluePx[2]).toBeGreaterThan(230);
    expect(bluePx[0]).toBeLessThan(25);

    engine.dispose();
  });

  it('renders transparent clearColor, selection handles, evenodd/image/text overlays, feathered masks, mipmaps in WebGL2 and exports via Worker', async () => {
    const engine = createPaperEngine([], {
      document: {
        surfaceMode: 'infinite',
        initialPages: [],
      },
    });
    engine.viewport.setViewportSize(300, 200);
    engine.viewport.setTransform(1, 0, 0);

    // 4x4 red image + 2x2 mipmap
    const fullImg = await createImageBitmap(
      new ImageData(
        new Uint8ClampedArray(4 * 4 * 4).map((_, i) =>
          i % 4 === 0 ? 255 : i % 4 === 3 ? 255 : 0,
        ),
        4,
        4,
      ),
    );
    const mipImg = await createImageBitmap(
      new ImageData(
        new Uint8ClampedArray(2 * 2 * 4).map((_, i) =>
          i % 4 === 0 ? 255 : i % 4 === 3 ? 255 : 0,
        ),
        2,
        2,
      ),
    );
    const imgId = engine.assets.registerImage({
      bitmap: fullImg,
      mipmaps: [mipImg],
    });
    const maskId = engine.assets.registerMask({
      width: 4,
      height: 4,
      data: new Uint8Array([
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
        255, 255, 0, 0,
      ]),
    });

    const rect = createDefaultShapeNode('rect', {
      id: 'sel-rect',
      x: 20,
      y: 20,
      width: 60,
      height: 60,
      fill: { kind: 'solid', color: '#e2e8f0' },
    });
    const imgNode = createDefaultImageNode(imgId, {
      id: 'img-oob',
      x: 110,
      y: 20,
      width: 60,
      height: 60,
      crop: { x: -0.5, y: 0, width: 1.5, height: 1 },
      backgroundColor: '#00ff00',
      mask: { assetId: maskId, feather: 4, inverted: false },
      homography: computeHomography(
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
      ),
    });
    engine.doc.addNodes([rect, imgNode], false);
    engine.doc.setSelection(['sel-rect']);

    // Evenodd square with inner hole + image + text overlay
    const ovBmp = await createImageBitmap(
      new ImageData(new Uint8ClampedArray([255, 255, 0, 255]), 1, 1),
    );
    engine.overlays$.set([
      (_doc, _vp, phase) =>
        phase === 'after-nodes'
          ? [
              {
                kind: 'path',
                space: 'canvas',
                commands: [
                  { kind: 'M', x: 190, y: 20 },
                  { kind: 'L', x: 270, y: 20 },
                  { kind: 'L', x: 270, y: 100 },
                  { kind: 'L', x: 190, y: 100 },
                  { kind: 'Z' },
                  { kind: 'M', x: 210, y: 40 },
                  { kind: 'L', x: 210, y: 80 },
                  { kind: 'L', x: 250, y: 80 },
                  { kind: 'L', x: 250, y: 40 },
                  { kind: 'Z' },
                ],
                closed: true,
                fillRule: 'evenodd',
                fill: '#9333ea',
              },
              {
                kind: 'image',
                space: 'screen',
                rect: { x: 20, y: 120, width: 30, height: 30 },
                bitmap: ovBmp,
              },
              {
                kind: 'text',
                space: 'screen',
                x: 70,
                y: 120,
                text: 'Label',
                color: '#ffffff',
                backgroundColor: '#111827',
                padding: 4,
              },
            ]
          : [],
    ]);

    const assertFeatureParityPixels = (readPixel: (x: number, y: number) => Uint8Array) => {
      // Transparent clearColor leaves empty pixel (5, 5) at alpha = 0
      expect(readPixel(5, 5)[3]).toBe(0);

      // Selection handle at top-left corner (20, 20) renders white interior
      const handleCenter = readPixel(20, 20);
      expect(handleCenter[0]).toBeGreaterThan(200);
      expect(handleCenter[1]).toBeGreaterThan(200);
      expect(handleCenter[2]).toBeGreaterThan(200);

      // Evenodd outer ring at (200, 60) is purple, inner hole at (230, 60) is transparent
      const ringPx = readPixel(200, 60);
      expect(ringPx[0]).toBeGreaterThan(100);
      expect(ringPx[2]).toBeGreaterThan(150);
      expect(ringPx[3]).toBeGreaterThan(240);
      const holePx = readPixel(230, 60);
      expect(holePx[3]).toBe(0);

      // Yellow image overlay at (35, 135)
      const ovImgPx = readPixel(35, 135);
      expect(ovImgPx[0]).toBeGreaterThan(230);
      expect(ovImgPx[1]).toBeGreaterThan(230);
      expect(ovImgPx[2]).toBeLessThan(20);

      // Text overlay box at (80, 130) has non-transparent dark background/text
      const ovTextPx = readPixel(80, 130);
      expect(ovTextPx[3]).toBeGreaterThan(200);

      // Out-of-bounds crop left side of img-oob at (115, 50) shows green backgroundColor
      const oobGreenPx = readPixel(115, 50);
      expect(oobGreenPx[1]).toBeGreaterThan(230);
      expect(oobGreenPx[0]).toBeLessThan(25);
    };

    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 200;
    const backend = createWebGLBackend({ clearColor: [0, 0, 0, 0] });
    await engine.attachRenderer(canvas, backend, 1);
    engine.renderNow();

    const gl = canvas.getContext('webgl2')!;
    const readGlPixel = (x: number, y: number): Uint8Array => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 200 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    assertFeatureParityPixels(readGlPixel);

    // Disabling resize via transform policy hides selection handles (corner reverts to shape fill #e2e8f0)
    const unsubNoResize = engine.interaction.registerTransformPolicy(() => ({ canResize: false }));
    engine.renderNow();
    const cornerWithoutHandles = readGlPixel(20, 20);
    expect(cornerWithoutHandles[0]).toBeLessThan(235);
    unsubNoResize();

    // Verify matching WebGPU parity when adapter is available
    const gpuAdapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (gpuAdapter) {
      const gpuCanvas = document.createElement('canvas');
      gpuCanvas.width = 300;
      gpuCanvas.height = 200;
      document.body.appendChild(gpuCanvas);
      const origGetContext = gpuCanvas.getContext.bind(gpuCanvas);
      let gpuContext: GPUCanvasContext | null = null;
      let gpuDevice: GPUDevice | null = null;
      gpuCanvas.getContext = ((type: string, ...args: unknown[]) => {
        const ctx = origGetContext(type as '2d', ...(args as []));
        if (type === 'webgpu' && ctx) {
          const gctx = ctx as unknown as GPUCanvasContext;
          const origConfigure = gctx.configure.bind(gctx);
          gctx.configure = (cfg: GPUCanvasConfiguration) => {
            gpuDevice = cfg.device;
            origConfigure({
              ...cfg,
              usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
          };
          gpuContext = gctx;
        }
        return ctx;
      }) as typeof gpuCanvas.getContext;

      const gpuBackend = createWebGPUBackend({ sampleCount: 4, clearColor: [0, 0, 0, 0] });
      await engine.attachRenderer(gpuCanvas, gpuBackend, 1);
      engine.renderNow();

      const dev = gpuDevice!;
      const tex = gpuContext!.getCurrentTexture();
      const bytesPerRow = Math.ceil((300 * 4) / 256) * 256;
      const readBuf = dev.createBuffer({
        size: bytesPerRow * 200,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = dev.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 300, height: 200 });
      dev.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const gpuData = new Uint8Array(readBuf.getMappedRange());
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      assertFeatureParityPixels((x, y) => {
        const off = y * bytesPerRow + x * 4;
        return isBgra
          ? new Uint8Array([gpuData[off + 2], gpuData[off + 1], gpuData[off], gpuData[off + 3]])
          : new Uint8Array([gpuData[off], gpuData[off + 1], gpuData[off + 2], gpuData[off + 3]]);
      });
      readBuf.unmap();
      readBuf.destroy();
      gpuCanvas.remove();
    }

    // Real Web Worker raster export works in Chromium and keeps fullImg alive
    const rawRgbaId = engine.assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array([
          0, 0, 255, 255, 0, 0, 255, 255,
          0, 0, 255, 255, 0, 0, 255, 255,
        ]),
      } as unknown as ImageBitmap,
    });
    const rawNode = createDefaultImageNode(rawRgbaId, { id: 'raw-img', x: 100, y: 10, width: 40, height: 40 });
    const exportDoc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 200, height: 100, margin: 0, backgroundColor: null })],
      nodes: [{ ...imgNode, x: 10, y: 10 }, rawNode],
    });
    const blob = await exportDocumentRaster(exportDoc, engine.assets, {
      format: 'image/png',
      workerFactory: () =>
        new Worker(new URL('../../src/export/export-worker.ts', import.meta.url), {
          type: 'module',
        }),
    });
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBeGreaterThan(50);
    // Also verify default Worker path resolves cleanly
    const defaultBlob = await exportDocumentRaster(exportDoc, engine.assets, { format: 'image/png' });
    expect(defaultBlob.size).toBeGreaterThan(50);
    expect(fullImg.width).toBe(4);
    const decoded = await createImageBitmap(blob);
    expect(decoded.width).toBe(200);
    expect(decoded.height).toBe(100);
    decoded.close();

    ovBmp.close();
    engine.dispose();
  });

  it('decodes a PNG Blob and generates mipmaps inside a real Web Worker', async () => {
    const engine = createPaperEngine();
    const osc = new OffscreenCanvas(512, 512);
    const ctx = osc.getContext('2d')!;
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(0, 0, 512, 512);
    const blob = await osc.convertToBlob({ type: 'image/png' });

    const assetId = await registerImageWithMipmaps(engine.assets, blob, {
      minEdge: 128,
      workerFactory: () =>
        new Worker(new URL('../../src/core/assets/mipmap-worker.ts', import.meta.url), {
          type: 'module',
        }),
    });
    const asset = engine.assets.getImage(assetId)!;
    expect(asset.bitmap.width).toBe(512);
    expect(asset.bitmap.height).toBe(512);
    expect(asset.mipmaps?.length).toBeGreaterThanOrEqual(2);
    const preview = selectPreviewBitmap(asset, 64, 64);
    expect(preview.width).toBeLessThanOrEqual(128);

    engine.dispose();
  });

  it('exports and imports PDF with embedMetadata inside a real Chromium Web Worker while keeping caller bitmaps alive', async () => {
    const engine = createPaperEngine();
    const fullImg = await createImageBitmap(
      new ImageData(
        new Uint8ClampedArray(4 * 4 * 4).map((_, i) => (i % 4 === 0 || i % 4 === 3 ? 255 : 0)),
        4,
        4,
      ),
    );
    const imgId = engine.assets.registerImage({
      id: 'pdf-worker-img',
      bitmap: fullImg,
      name: 'worker-roundtrip.png',
    });
    const doc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 200, height: 200, margin: 0 })],
      nodes: [createDefaultImageNode(imgId, { id: 'n-pdf', width: 100, height: 100 })],
    });

    const makePdfWorker = () =>
      new Worker(new URL('../../src/export/pdf-worker.ts', import.meta.url), {
        type: 'module',
      });

    const pdfBytes = await exportDocumentPdf(doc, engine.assets, {
      embedMetadata: true,
      workerFactory: makePdfWorker,
    });
    expect(pdfBytes.byteLength).toBeGreaterThan(200);
    expect(fullImg.width).toBe(4);

    const restoredAssets = new AssetStore();
    const restoredDoc = await importDocumentPdf(pdfBytes, restoredAssets, {
      workerFactory: makePdfWorker,
    });
    expect(restoredDoc.nodes).toHaveLength(1);
    const restoredImg = restoredAssets.getImage(imgId);
    expect(restoredImg).toBeDefined();
    expect(restoredImg?.width).toBe(4);
    expect(restoredImg?.height).toBe(4);

    restoredAssets.clear();
    engine.dispose();
  });

  it('renders matching linear and radial gradient pixels in WebGL2 and WebGPU', async () => {
    const engine = createPaperEngine([], {
      document: {
        surfaceMode: 'infinite',
        initialPages: [],
      },
    });
    engine.viewport.setViewportSize(240, 120);
    engine.viewport.setTransform(1, 0, 0);

    const linRect = createDefaultShapeNode('rect', {
      id: 'gpu-lin',
      x: 10,
      y: 10,
      width: 100,
      height: 100,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 0,
        stops: [
          { offset: 0, color: '#ff0000' },
          { offset: 1, color: '#0000ff' },
        ],
      },
      stroke: null,
    });

    const radRect = createDefaultShapeNode('rect', {
      id: 'gpu-rad',
      x: 130,
      y: 10,
      width: 100,
      height: 100,
      fill: {
        kind: 'radial-gradient',
        cx: 0.5,
        cy: 0.5,
        r: 0.5,
        stops: [
          { offset: 0, color: '#00ff00' },
          { offset: 1, color: '#000000' },
        ],
      },
      stroke: null,
    });
    engine.doc.addNodes([linRect, radRect], false);

    const assertGradientPixels = (readPixel: (x: number, y: number) => Uint8Array) => {
      // Linear left edge ~red, right edge ~blue
      const leftPx = readPixel(12, 60);
      expect(leftPx[0]).toBeGreaterThan(220);
      expect(leftPx[2]).toBeLessThan(35);
      const rightPx = readPixel(108, 60);
      expect(rightPx[2]).toBeGreaterThan(220);
      expect(rightPx[0]).toBeLessThan(35);

      // Radial center ~green, edge ~black
      const centerPx = readPixel(180, 60);
      expect(centerPx[1]).toBeGreaterThan(220);
      expect(centerPx[0]).toBeLessThan(35);
      const edgePx = readPixel(228, 60);
      expect(edgePx[1]).toBeLessThan(35);
    };

    const glCanvas = document.createElement('canvas');
    glCanvas.width = 240;
    glCanvas.height = 120;
    const glBackend = createWebGLBackend({ clearColor: '#ffffff' });
    await engine.attachRenderer(glCanvas, glBackend, 1);
    engine.renderNow();
    const gl = glCanvas.getContext('webgl2')!;
    assertGradientPixels((x, y) => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 120 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    });

    const gpuAdapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (gpuAdapter) {
      const gpuCanvas = document.createElement('canvas');
      gpuCanvas.width = 240;
      gpuCanvas.height = 120;
      document.body.appendChild(gpuCanvas);
      const origGetContext = gpuCanvas.getContext.bind(gpuCanvas);
      let gpuContext: GPUCanvasContext | null = null;
      let gpuDevice: GPUDevice | null = null;
      gpuCanvas.getContext = ((type: string, ...args: unknown[]) => {
        const ctx = origGetContext(type as '2d', ...(args as []));
        if (type === 'webgpu' && ctx) {
          const gctx = ctx as unknown as GPUCanvasContext;
          const origConfigure = gctx.configure.bind(gctx);
          gctx.configure = (cfg: GPUCanvasConfiguration) => {
            gpuDevice = cfg.device;
            origConfigure({
              ...cfg,
              usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
          };
          gpuContext = gctx;
        }
        return ctx;
      }) as typeof gpuCanvas.getContext;

      const gpuBackend = createWebGPUBackend({ sampleCount: 4, clearColor: '#ffffff' });
      await engine.attachRenderer(gpuCanvas, gpuBackend, 1);
      engine.renderNow();

      const dev = gpuDevice!;
      const tex = gpuContext!.getCurrentTexture();
      const bytesPerRow = Math.ceil((240 * 4) / 256) * 256;
      const readBuf = dev.createBuffer({
        size: bytesPerRow * 120,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = dev.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 240, height: 120 });
      dev.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const gpuData = new Uint8Array(readBuf.getMappedRange());
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      assertGradientPixels((x, y) => {
        const off = y * bytesPerRow + x * 4;
        return isBgra
          ? new Uint8Array([gpuData[off + 2], gpuData[off + 1], gpuData[off], gpuData[off + 3]])
          : new Uint8Array([gpuData[off], gpuData[off + 1], gpuData[off + 2], gpuData[off + 3]]);
      });
      readBuf.unmap();
      readBuf.destroy();
      gpuCanvas.remove();
    }

    engine.dispose();
  });

  it('renders offset drop shadows behind ShapeNode and ImageNode in WebGL2 and WebGPU', async () => {
    const engine = createPaperEngine([], {
      document: { surfaceMode: 'infinite', initialPages: [] },
    });
    engine.viewport.setViewportSize(240, 140);
    engine.viewport.setTransform(1, 0, 0);

    const imgBmp = await createImageBitmap(
      new ImageData(new Uint8ClampedArray([0, 0, 255, 255]), 1, 1),
    );
    const imgId = engine.assets.registerImage({ bitmap: imgBmp });

    const rect = createDefaultShapeNode('rect', {
      id: 'sh-rect',
      x: 20,
      y: 20,
      width: 60,
      height: 60,
      fill: { kind: 'solid', color: '#2563eb' },
      shadow: { color: '#ff0000', offsetX: 25, offsetY: 25, blur: 4, opacity: 1 },
      stroke: null,
    });
    const img = createDefaultImageNode(imgId, {
      id: 'sh-img',
      x: 130,
      y: 20,
      width: 60,
      height: 60,
      shadow: { color: '#00ff00', offsetX: 20, offsetY: 20, blur: 4, opacity: 1 },
    });
    engine.doc.addNodes([rect, img], false);
    engine.assets.release(imgId);

    const assertShadowPixels = (readPixel: (x: number, y: number) => Uint8Array) => {
      // Unshadowed top-left background stays white
      const bg = readPixel(5, 5);
      expect(bg[0]).toBeGreaterThan(240);
      expect(bg[1]).toBeGreaterThan(240);
      expect(bg[2]).toBeGreaterThan(240);

      // Offset shadow region for rect at (92, 92) is red-tinted, while rect body at (45, 45) is blue
      const rectShadow = readPixel(92, 92);
      expect(rectShadow[0]).toBeGreaterThan(200);
      expect(rectShadow[1]).toBeLessThan(80);
      const rectBody = readPixel(45, 45);
      expect(rectBody[2]).toBeGreaterThan(200);

      // Offset shadow region for image at (198, 90) is green-tinted, while image body at (150, 45) is blue
      const imgShadow = readPixel(198, 90);
      expect(imgShadow[1]).toBeGreaterThan(200);
      expect(imgShadow[0]).toBeLessThan(80);
      const imgBody = readPixel(150, 45);
      expect(imgBody[2]).toBeGreaterThan(200);
    };

    const glCanvas = document.createElement('canvas');
    glCanvas.width = 240;
    glCanvas.height = 140;
    const glBackend = createWebGLBackend({ clearColor: '#ffffff' });
    await engine.attachRenderer(glCanvas, glBackend, 1);
    engine.renderNow();
    const gl = glCanvas.getContext('webgl2')!;
    assertShadowPixels((x, y) => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 140 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    });

    const gpuAdapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (gpuAdapter) {
      const gpuCanvas = document.createElement('canvas');
      gpuCanvas.width = 240;
      gpuCanvas.height = 140;
      document.body.appendChild(gpuCanvas);
      const origGetContext = gpuCanvas.getContext.bind(gpuCanvas);
      let gpuContext: GPUCanvasContext | null = null;
      let gpuDevice: GPUDevice | null = null;
      gpuCanvas.getContext = ((type: string, ...args: unknown[]) => {
        const ctx = origGetContext(type as '2d', ...(args as []));
        if (type === 'webgpu' && ctx) {
          const gctx = ctx as unknown as GPUCanvasContext;
          const origConfigure = gctx.configure.bind(gctx);
          gctx.configure = (cfg: GPUCanvasConfiguration) => {
            gpuDevice = cfg.device;
            origConfigure({
              ...cfg,
              usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
          };
          gpuContext = gctx;
        }
        return ctx;
      }) as typeof gpuCanvas.getContext;

      const gpuBackend = createWebGPUBackend({ sampleCount: 4, clearColor: '#ffffff' });
      await engine.attachRenderer(gpuCanvas, gpuBackend, 1);
      engine.renderNow();

      const dev = gpuDevice!;
      const tex = gpuContext!.getCurrentTexture();
      const bytesPerRow = Math.ceil((240 * 4) / 256) * 256;
      const readBuf = dev.createBuffer({
        size: bytesPerRow * 140,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = dev.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 240, height: 140 });
      dev.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const gpuData = new Uint8Array(readBuf.getMappedRange());
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      assertShadowPixels((x, y) => {
        const off = y * bytesPerRow + x * 4;
        return isBgra
          ? new Uint8Array([gpuData[off + 2], gpuData[off + 1], gpuData[off], gpuData[off + 3]])
          : new Uint8Array([gpuData[off], gpuData[off + 1], gpuData[off + 2], gpuData[off + 3]]);
      });
      readBuf.unmap();
      readBuf.destroy();
      gpuCanvas.remove();
    }

    engine.dispose();
  });

  it('renders true programmable overlay blend mode matching Canvas 2D in WebGL2 and WebGPU', async () => {
    const engine = createPaperEngine([], {
      document: { surfaceMode: 'infinite', initialPages: [] },
    });
    engine.viewport.setViewportSize(240, 120);
    engine.viewport.setTransform(1, 0, 0);

    // Left: dark gray #606060 backdrop + #ff0000 overlay -> dark red (~192, 0, 0), NOT #ff0000
    // Middle: mid gray #808080 backdrop + rgba(255,0,0,0.5) overlay -> (192, 65, 65)
    // Right: light gray #c0c0c0 backdrop + #ff0000 overlay -> bright pink (255, 129, 129), NOT #ff0000
    const bgDark = createDefaultShapeNode('rect', {
      id: 'bg-dark',
      x: 0,
      y: 0,
      width: 80,
      height: 120,
      fill: { kind: 'solid', color: '#606060' },
      stroke: null,
    });
    const bgMid = createDefaultShapeNode('rect', {
      id: 'bg-mid',
      x: 80,
      y: 0,
      width: 80,
      height: 120,
      fill: { kind: 'solid', color: '#808080' },
      stroke: null,
    });
    const bgLight = createDefaultShapeNode('rect', {
      id: 'bg-light',
      x: 160,
      y: 0,
      width: 80,
      height: 120,
      fill: { kind: 'solid', color: '#c0c0c0' },
      stroke: null,
    });
    const ovLeft = createDefaultShapeNode('rect', {
      id: 'ov-left',
      x: 10,
      y: 10,
      width: 60,
      height: 100,
      fill: { kind: 'solid', color: '#ff0000' },
      blendMode: 'overlay',
      stroke: null,
    });
    const ovMid = createDefaultShapeNode('rect', {
      id: 'ov-mid',
      x: 90,
      y: 10,
      width: 60,
      height: 100,
      fill: { kind: 'solid', color: '#ff0000' },
      opacity: 0.5,
      blendMode: 'overlay',
      stroke: null,
    });
    const ovRight = createDefaultShapeNode('rect', {
      id: 'ov-right',
      x: 170,
      y: 10,
      width: 60,
      height: 100,
      fill: { kind: 'solid', color: '#ff0000' },
      blendMode: 'overlay',
      stroke: null,
    });
    const postNormal = createDefaultShapeNode('rect', {
      id: 'post-norm',
      x: 200,
      y: 90,
      width: 20,
      height: 20,
      fill: { kind: 'solid', color: '#00ff00' },
      blendMode: 'normal',
      stroke: null,
    });
    engine.doc.addNodes([bgDark, bgMid, bgLight, ovLeft, ovMid, ovRight, postNormal], false);

    // Canvas 2D ground truth reference
    const refCanvas = new OffscreenCanvas(240, 120);
    const rctx = refCanvas.getContext('2d')!;
    rctx.fillStyle = '#606060';
    rctx.fillRect(0, 0, 80, 120);
    rctx.fillStyle = '#808080';
    rctx.fillRect(80, 0, 80, 120);
    rctx.fillStyle = '#c0c0c0';
    rctx.fillRect(160, 0, 80, 120);
    rctx.globalCompositeOperation = 'overlay';
    rctx.fillStyle = '#ff0000';
    rctx.fillRect(10, 10, 60, 100);
    rctx.globalAlpha = 0.5;
    rctx.fillRect(90, 10, 60, 100);
    rctx.globalAlpha = 1;
    rctx.fillRect(170, 10, 60, 100);
    rctx.globalCompositeOperation = 'source-over';
    rctx.fillStyle = '#00ff00';
    rctx.fillRect(200, 90, 20, 20);
    const refData = rctx.getImageData(0, 0, 240, 120).data;
    const refPx = (x: number, y: number) => {
      const o = (y * 240 + x) * 4;
      return [refData[o], refData[o + 1], refData[o + 2], refData[o + 3]];
    };

    const assertOverlayParity = (readPixel: (x: number, y: number) => Uint8Array) => {
      for (const [px, py] of [
        [40, 60],
        [120, 60],
        [200, 40],
        [210, 100],
      ]) {
        const got = readPixel(px, py);
        const exp = refPx(px, py);
        expect(Math.abs(got[0] - exp[0])).toBeLessThanOrEqual(4);
        expect(Math.abs(got[1] - exp[1])).toBeLessThanOrEqual(4);
        expect(Math.abs(got[2] - exp[2])).toBeLessThanOrEqual(4);
      }
      // Specifically verify left overlay on #606060 is ~192 red, NOT 255 normal red
      expect(readPixel(40, 60)[0]).toBeLessThan(210);
      // Right overlay on #c0c0c0 preserves light tint (~129 G/B), NOT 0 G/B
      expect(readPixel(200, 40)[1]).toBeGreaterThan(110);
    };

    const glCanvas = document.createElement('canvas');
    glCanvas.width = 240;
    glCanvas.height = 120;
    const glBackend = createWebGLBackend({ clearColor: '#ffffff' });
    await engine.attachRenderer(glCanvas, glBackend, 1);
    engine.renderNow();
    const gl = glCanvas.getContext('webgl2')!;
    assertOverlayParity((x, y) => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 120 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    });

    const gpuAdapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (gpuAdapter) {
      const gpuCanvas = document.createElement('canvas');
      gpuCanvas.width = 240;
      gpuCanvas.height = 120;
      document.body.appendChild(gpuCanvas);
      const origGetContext = gpuCanvas.getContext.bind(gpuCanvas);
      let gpuContext: GPUCanvasContext | null = null;
      let gpuDevice: GPUDevice | null = null;
      gpuCanvas.getContext = ((type: string, ...args: unknown[]) => {
        const ctx = origGetContext(type as '2d', ...(args as []));
        if (type === 'webgpu' && ctx) {
          const gctx = ctx as unknown as GPUCanvasContext;
          const origConfigure = gctx.configure.bind(gctx);
          gctx.configure = (cfg: GPUCanvasConfiguration) => {
            gpuDevice = cfg.device;
            origConfigure({
              ...cfg,
              usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
          };
          gpuContext = gctx;
        }
        return ctx;
      }) as typeof gpuCanvas.getContext;

      const gpuBackend = createWebGPUBackend({ sampleCount: 4, clearColor: '#ffffff' });
      await engine.attachRenderer(gpuCanvas, gpuBackend, 1);
      engine.renderNow();

      const dev = gpuDevice!;
      const tex = gpuContext!.getCurrentTexture();
      const bytesPerRow = Math.ceil((240 * 4) / 256) * 256;
      const readBuf = dev.createBuffer({
        size: bytesPerRow * 120,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = dev.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 240, height: 120 });
      dev.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const gpuData = new Uint8Array(readBuf.getMappedRange());
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      assertOverlayParity((x, y) => {
        const off = y * bytesPerRow + x * 4;
        return isBgra
          ? new Uint8Array([gpuData[off + 2], gpuData[off + 1], gpuData[off], gpuData[off + 3]])
          : new Uint8Array([gpuData[off], gpuData[off + 1], gpuData[off + 2], gpuData[off + 3]]);
      });
      readBuf.unmap();
      readBuf.destroy();
      gpuCanvas.remove();
    }

    engine.dispose();
  });

  it('renders TextNode glyphs cleanly in WebGL2 and WebGPU', async () => {
    const engine = createPaperEngine([], {
      document: { surfaceMode: 'infinite', initialPages: [] },
    });
    engine.viewport.setViewportSize(220, 100);
    engine.viewport.setTransform(1, 0, 0);

    const textNode = createDefaultTextNode('MMMM', {
      id: 'gpu-text',
      x: 10,
      y: 20,
      width: 200,
      height: 60,
      fontSize: 48,
      fontWeight: 'bold',
      fill: { kind: 'solid', color: '#dc2626' },
    });
    engine.doc.addNodes([textNode], false);

    const assertTextRendered = (readPixel: (x: number, y: number) => Uint8Array) => {
      // Background corner stays white
      const bg = readPixel(2, 2);
      expect(bg[0]).toBeGreaterThan(240);
      expect(bg[1]).toBeGreaterThan(240);
      expect(bg[2]).toBeGreaterThan(240);

      // Scan text bounding box for red ink pixels
      let redInkCount = 0;
      for (let y = 20; y < 80; y += 2) {
        for (let x = 10; x < 180; x += 2) {
          const px = readPixel(x, y);
          if (px[0] > 180 && px[1] < 100 && px[2] < 100) {
            redInkCount++;
          }
        }
      }
      expect(redInkCount).toBeGreaterThan(20);
    };

    const glCanvas = document.createElement('canvas');
    glCanvas.width = 220;
    glCanvas.height = 100;
    const glBackend = createWebGLBackend({ clearColor: '#ffffff' });
    await engine.attachRenderer(glCanvas, glBackend, 1);
    engine.renderNow();
    const gl = glCanvas.getContext('webgl2')!;
    assertTextRendered((x, y) => {
      const px = new Uint8Array(4);
      gl.readPixels(x, 100 - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    });

    const gpuAdapter =
      typeof navigator !== 'undefined' && navigator.gpu
        ? await navigator.gpu.requestAdapter()
        : null;
    if (gpuAdapter) {
      const gpuCanvas = document.createElement('canvas');
      gpuCanvas.width = 220;
      gpuCanvas.height = 100;
      document.body.appendChild(gpuCanvas);
      const origGetContext = gpuCanvas.getContext.bind(gpuCanvas);
      let gpuContext: GPUCanvasContext | null = null;
      let gpuDevice: GPUDevice | null = null;
      gpuCanvas.getContext = ((type: string, ...args: unknown[]) => {
        const ctx = origGetContext(type as '2d', ...(args as []));
        if (type === 'webgpu' && ctx) {
          const gctx = ctx as unknown as GPUCanvasContext;
          const origConfigure = gctx.configure.bind(gctx);
          gctx.configure = (cfg: GPUCanvasConfiguration) => {
            gpuDevice = cfg.device;
            origConfigure({
              ...cfg,
              usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
          };
          gpuContext = gctx;
        }
        return ctx;
      }) as typeof gpuCanvas.getContext;

      const gpuBackend = createWebGPUBackend({ sampleCount: 4, clearColor: '#ffffff' });
      await engine.attachRenderer(gpuCanvas, gpuBackend, 1);
      engine.renderNow();

      const dev = gpuDevice!;
      const tex = gpuContext!.getCurrentTexture();
      const bytesPerRow = Math.ceil((220 * 4) / 256) * 256;
      const readBuf = dev.createBuffer({
        size: bytesPerRow * 100,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = dev.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow }, { width: 220, height: 100 });
      dev.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const gpuData = new Uint8Array(readBuf.getMappedRange());
      const isBgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
      assertTextRendered((x, y) => {
        const off = y * bytesPerRow + x * 4;
        return isBgra
          ? new Uint8Array([gpuData[off + 2], gpuData[off + 1], gpuData[off], gpuData[off + 3]])
          : new Uint8Array([gpuData[off], gpuData[off + 1], gpuData[off + 2], gpuData[off + 3]]);
      });
      readBuf.unmap();
      readBuf.destroy();
      gpuCanvas.remove();
    }

    engine.dispose();
  });
});
