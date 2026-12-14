import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFilterLut, applyLutToRgba } from '../../src/core/render/lut.ts';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
import { NodeTypeRegistry } from '../../src/core/document/node-registry.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPathNode,
  createDefaultShapeNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import type { RenderFrame } from '../../src/core/render/types.ts';
import { createWebGPUBackend } from '../../src/renderers/webgpu/index.ts';

function createMockGpuEnvironment() {
  const destroyedTextures: unknown[] = [];
  const destroyedBuffers: unknown[] = [];
  const createdBuffers: Array<{ size: number; usage: number; label?: string }> = [];
  const drawIndexedCalls: number[] = [];
  const drawCalls: number[] = [];
  let resolveLost!: (info: { reason: string; message: string }) => void;
  const lostPromise = new Promise<{ reason: string; message: string }>((r) => {
    resolveLost = r;
  });

  const makeBuffer = (desc: { size: number; usage: number; label?: string }) => {
    createdBuffers.push(desc);
    const data = new ArrayBuffer(desc.size);
    const buf = {
      size: desc.size,
      usage: desc.usage,
      getMappedRange: () => data,
      unmap: vi.fn(),
      destroy: vi.fn(() => {
        destroyedBuffers.push(buf);
      }),
    };
    return buf;
  };

  const makeTexture = () => {
    const tex = {
      createView: vi.fn(() => ({})),
      destroy: vi.fn(() => {
        destroyedTextures.push(tex);
      }),
    };
    return tex;
  };

  const passEncoder = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    setIndexBuffer: vi.fn(),
    draw: vi.fn((count: number) => drawCalls.push(count)),
    drawIndexed: vi.fn((count: number) => drawIndexedCalls.push(count)),
    end: vi.fn(),
  };

  const device = {
    lost: lostPromise,
    createShaderModule: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createSampler: vi.fn(() => ({})),
    createTexture: vi.fn(() => makeTexture()),
    createBuffer: vi.fn(makeBuffer),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => passEncoder),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
    },
    destroy: vi.fn(),
  };

  const gpuCtx = {
    configure: vi.fn(),
    getCurrentTexture: vi.fn(() => makeTexture()),
    unconfigure: vi.fn(),
  };

  const canvas = {
    width: 800,
    height: 600,
    getContext: vi.fn(() => gpuCtx),
  } as unknown as HTMLCanvasElement;

  const navigatorGpu = {
    getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
    requestAdapter: vi.fn(async () => ({
      requestDevice: vi.fn(async () => device),
    })),
  };

  return {
    navigatorGpu,
    canvas,
    device,
    createdBuffers,
    destroyedBuffers,
    destroyedTextures,
    drawCalls,
    drawIndexedCalls,
    triggerLost: (reason: string, message: string) => resolveLost({ reason, message }),
  };
}

describe('curves & color LUT builder', () => {
  it('builds identity and spline-adjusted 256x4 RGBA8 LUTs and applies to RGBA pixels', () => {
    const idLut = buildFilterLut([]);
    expect(idLut).toHaveLength(256 * 4);
    expect(idLut[0]).toBe(0);
    expect(idLut[128 * 4]).toBe(128);
    expect(idLut[255 * 4]).toBe(255);

    const brightLut = buildFilterLut([
      {
        kind: 'curves',
        curves: {
          rgb: [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.75 },
            { x: 1, y: 1 },
          ],
        },
      },
    ]);
    expect(brightLut[128 * 4]).toBeGreaterThan(170);

    const pixels = new Uint8ClampedArray([128, 128, 128, 255]);
    applyLutToRgba(pixels, brightLut);
    expect(pixels[0]).toBeGreaterThan(170);
    expect(pixels[3]).toBe(255);
  });
});

describe('WebGPUBackend', () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
    });
  });

  it('rejects cleanly when navigator.gpu is unavailable or adapter is null (Review Focus #3)', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
    });
    const backend = createWebGPUBackend();
    await expect(
      backend.init({} as HTMLCanvasElement, new AssetStore(), new NodeTypeRegistry()),
    ).rejects.toThrow('WebGPU is not supported in this environment');

    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: { requestAdapter: async () => null } },
      configurable: true,
    });
    const backend2 = createWebGPUBackend();
    await expect(
      backend2.init({} as HTMLCanvasElement, new AssetStore(), new NodeTypeRegistry()),
    ).rejects.toThrow('WebGPU is not supported in this environment');
  });

  it('caches vector buffers across transform-only updates, handles GroupNode/overlays, device loss, and dispose', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const imgId = assets.registerImage({ bitmap: { width: 4, height: 4 } });
    const maskId = assets.registerMask({
      width: 2,
      height: 2,
      data: new Uint8Array([255, 128, 64, 0]),
    });

    const imgNode = createDefaultImageNode(imgId, {
      id: 'i1',
      x: 10,
      y: 10,
      width: 50,
      height: 50,
      mask: { assetId: maskId, feather: 0, inverted: false },
    });
    const shapeNode = createDefaultShapeNode('rect', {
      id: 's1',
      x: 100,
      y: 100,
      width: 80,
      height: 60,
      stroke: { color: '#000000', width: 2 },
    });
    const pathNode = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'C', c1x: 20, c1y: 0, c2x: 40, c2y: 40, x: 60, y: 40 },
      ],
      { id: 'p1', x: 200, y: 50, width: 60, height: 40, viewBox: { width: 60, height: 40 } },
    );
    const group: GroupNode = {
      id: 'g1',
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: 20,
      y: 20,
      width: 100,
      height: 100,
      rotationDeg: 15,
      flipX: false,
      flipY: false,
      opacity: 0.8,
      blendMode: 'normal',
      stroke: null,
      children: [imgNode],
    };

    const doc = createDefaultDocumentState({
      nodes: [group, shapeNode, pathNode],
      selectedIds: ['s1'],
    });

    const backend = createWebGPUBackend({ sampleCount: 4 });
    const lostReasons: string[] = [];
    backend.onDeviceLost?.((r) => lostReasons.push(r));

    await backend.init(mock.canvas, assets, registry);

    const frame1: RenderFrame = {
      doc,
      visibleNodes: doc.nodes,
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 800,
      height: 600,
      dpr: 1,
      overlaysBefore: [
        { kind: 'rect', space: 'canvas', rect: { x: 0, y: 0, width: 200, height: 200 }, fill: '#ffffff' },
      ],
      overlaysAfter: [
        { kind: 'line', space: 'canvas', x1: 0, y1: 0, x2: 100, y2: 100, stroke: '#2563eb', strokeWidth: 2 },
      ],
      marqueeRect: { x: 10, y: 10, width: 40, height: 40 },
      selectionOverlay: { bounds: { x: 100, y: 100, width: 80, height: 60 }, rotationDeg: 0, nodeIds: ['s1'] },
    };

    backend.renderFrame(frame1);
    const buffersAfterFrame1 = mock.createdBuffers.length;
    expect(mock.drawIndexedCalls.length + mock.drawCalls.length).toBeGreaterThan(0);

    // Move shapeNode only -> geometry buffers must be reused without creating new vertex/index buffers
    const movedShape = { ...shapeNode, x: 150, rotationDeg: 30 };
    backend.renderFrame({
      ...frame1,
      visibleNodes: [group, movedShape, pathNode],
    });
    expect(mock.createdBuffers.length).toBe(buffersAfterFrame1);

    mock.triggerLost('destroyed', 'Simulated GPU device loss');
    await Promise.resolve();
    expect(lostReasons.length).toBe(1);

    backend.dispose();
    expect(mock.destroyedBuffers.length).toBeGreaterThan(0);
    expect(mock.destroyedTextures.length).toBeGreaterThan(0);
  });
});
