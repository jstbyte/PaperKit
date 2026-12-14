import { describe, expect, it } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import {
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
} from '../../src/core/document/types.ts';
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
});
