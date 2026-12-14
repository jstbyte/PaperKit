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
import { detectMobileProfile } from '../../src/index.ts';

function createMockGpuEnvironment() {
  const destroyedTextures: unknown[] = [];
  const destroyedBuffers: unknown[] = [];
  const createdBuffers: Array<{ size: number; usage: number; label?: string }> = [];
  const drawIndexedCalls: number[] = [];
  const drawCalls: number[] = [];
  const renderPassDescriptors: GPURenderPassDescriptor[] = [];
  const writeTextureCalls: Array<{ data: Uint8Array; width: number; height: number }> = [];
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
      beginRenderPass: vi.fn((desc: GPURenderPassDescriptor) => {
        renderPassDescriptors.push(desc);
        return passEncoder;
      }),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(
        (
          _dst: unknown,
          data: ArrayBufferView | ArrayBuffer,
          _layout: unknown,
          size: { width: number; height: number },
        ) => {
          const bytes =
            data instanceof Uint8Array
              ? new Uint8Array(data)
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
          writeTextureCalls.push({ data: bytes, width: size.width, height: size.height });
        },
      ),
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
    renderPassDescriptors,
    writeTextureCalls,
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

  it('renders 8 selection handles, respects clearColor, draws text/image/evenodd overlays, feathers masks, and selects preview mipmaps', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const fullData = new Uint8Array(1000 * 1000 * 4).fill(255);
    const mipSmall = new Uint8Array(64 * 64 * 4).fill(180);
    const imgId = assets.registerImage({
      bitmap: { width: 1000, height: 1000, data: fullData } as unknown as ImageBitmap,
      mipmaps: [{ width: 64, height: 64, data: mipSmall } as unknown as ImageBitmap],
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

    const imgNode = createDefaultImageNode(imgId, {
      id: 'i-mip',
      x: 10,
      y: 10,
      width: 40,
      height: 40,
      mask: { assetId: maskId, feather: 4, inverted: false },
    });

    const backend = createWebGPUBackend({ sampleCount: 1, clearColor: [0, 0, 0, 0] });
    await backend.init(mock.canvas, assets, registry);

    const baseFrame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [imgNode], selectedIds: ['i-mip'] }),
      visibleNodes: [imgNode],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 400,
      height: 300,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [
        {
          kind: 'path',
          space: 'canvas',
          commands: [
            { kind: 'M', x: 0, y: 0 },
            { kind: 'L', x: 100, y: 0 },
            { kind: 'L', x: 100, y: 100 },
            { kind: 'L', x: 0, y: 100 },
            { kind: 'Z' },
            { kind: 'M', x: 25, y: 25 },
            { kind: 'L', x: 25, y: 75 },
            { kind: 'L', x: 75, y: 75 },
            { kind: 'L', x: 75, y: 25 },
            { kind: 'Z' },
          ],
          closed: true,
          fillRule: 'evenodd',
          fill: '#10b981',
        },
        {
          kind: 'image',
          space: 'screen',
          rect: { x: 10, y: 10, width: 20, height: 20 },
          bitmap: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } as unknown as ImageBitmap,
          opacity: 0.9,
        },
        {
          kind: 'text',
          space: 'screen',
          x: 50,
          y: 20,
          text: '100 mm',
          color: '#ffffff',
          backgroundColor: '#1e293b',
        },
      ],
      marqueeRect: null,
      selectionOverlay: {
        bounds: { x: 10, y: 10, width: 40, height: 40 },
        rotationDeg: 0,
        nodeIds: ['i-mip'],
        showHandles: true,
      },
    };

    backend.renderFrame(baseFrame);
    const drawsWithHandles = mock.drawIndexedCalls.length;
    const clearVal = (mock.renderPassDescriptors[0].colorAttachments as GPURenderPassColorAttachment[])[0].clearValue;
    expect(clearVal).toEqual({ r: 0, g: 0, b: 0, a: 0 });

    // Mipmap (64x64) was uploaded instead of 1000x1000 full-res bitmap
    expect(mock.writeTextureCalls.some((c) => c.width === 64 && c.height === 64)).toBe(true);
    expect(mock.writeTextureCalls.some((c) => c.width === 1000 && c.height === 1000)).toBe(false);

    // Feathered mask upload contains intermediate values (not only 0 and 255)
    const featheredUpload = mock.writeTextureCalls.find(
      (c) => c.width >= 4 && c.height >= 4 && c.data.some((v, idx) => idx % 4 === 0 && v > 10 && v < 245),
    );
    expect(featheredUpload).toBeDefined();

    // Hiding handles reduces draw calls by 16 (8 fills + 8 strokes)
    backend.renderFrame({
      ...baseFrame,
      clearColor: '#ff0000',
      selectionOverlay: {
        ...baseFrame.selectionOverlay!,
        showHandles: false,
      },
    });
    const drawsWithoutHandles = mock.drawIndexedCalls.length - drawsWithHandles;
    expect(drawsWithHandles - drawsWithoutHandles).toBe(16);
    const clearVal2 = (mock.renderPassDescriptors[1].colorAttachments as GPURenderPassColorAttachment[])[0].clearValue;
    expect(clearVal2).toEqual({ r: 1, g: 0, b: 0, a: 1 });

    // 50 dynamic frames with text/image overlays allocate zero extra GPU buffers
    const buffersAfterWarmup = mock.createdBuffers.length;
    for (let i = 0; i < 50; i++) {
      backend.renderFrame({
        ...baseFrame,
        overlaysAfter: [
          {
            kind: 'text',
            space: 'screen',
            x: 50 + i,
            y: 20,
            text: '100 mm',
            color: '#ffffff',
            backgroundColor: '#1e293b',
          },
        ],
      });
    }
    expect(mock.createdBuffers.length).toBe(buffersAfterWarmup);

    backend.dispose();
    assets.clear();
  });

  it('caches multiple mipmap resolutions per shared CoW assetId without mid-frame destroy', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const imgId = assets.registerImage({
      bitmap: { width: 1000, height: 1000, data: new Uint8Array(1000 * 1000 * 4).fill(255) } as unknown as ImageBitmap,
      mipmaps: [{ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(128) } as unknown as ImageBitmap],
    });
    const smallNode = createDefaultImageNode(imgId, { id: 'small', width: 40, height: 40 });
    const largeNode = createDefaultImageNode(imgId, { id: 'large', x: 60, width: 800, height: 800 });

    const backend = createWebGPUBackend({ sampleCount: 1 });
    await backend.init(mock.canvas, assets, registry);
    const frame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [smallNode, largeNode] }),
      visibleNodes: [smallNode, largeNode],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 1000,
      height: 1000,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    };

    backend.renderFrame(frame);
    const destroyedAfterFrame1 = mock.destroyedTextures.length;
    expect(destroyedAfterFrame1).toBe(0);

    const writesAfterFrame1 = mock.writeTextureCalls.length;
    backend.renderFrame(frame);
    expect(mock.writeTextureCalls.length).toBe(writesAfterFrame1);
    expect(mock.destroyedTextures.length).toBe(0);

    backend.dispose();
    assets.clear();
  });

  it('detectMobileProfile returns recommended maxDpr and sampleCount for mobile vs desktop', () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
        maxTouchPoints: 5,
      },
      configurable: true,
    });
    expect(detectMobileProfile()).toEqual({
      isMobile: true,
      recommendedMaxDpr: 2,
      recommendedSampleCount: 1,
    });

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        maxTouchPoints: 0,
      },
      configurable: true,
    });
    expect(detectMobileProfile()).toEqual({
      isMobile: false,
      recommendedMaxDpr: 2,
      recommendedSampleCount: 4,
    });
  });

  it('enforces maxImageTextureBytes LRU budget across frames without mid-frame texture destruction', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const idA = assets.registerImage({
      bitmap: { width: 10, height: 10, data: new Uint8Array(400).fill(1) } as unknown as ImageBitmap,
    });
    const idB = assets.registerImage({
      bitmap: { width: 10, height: 10, data: new Uint8Array(400).fill(2) } as unknown as ImageBitmap,
    });
    const idC = assets.registerImage({
      bitmap: { width: 10, height: 10, data: new Uint8Array(400).fill(3) } as unknown as ImageBitmap,
    });

    const nodeA = createDefaultImageNode(idA, { id: 'a', width: 10, height: 10 });
    const nodeB = createDefaultImageNode(idB, { id: 'b', x: 20, width: 10, height: 10 });
    const nodeC = createDefaultImageNode(idC, { id: 'c', x: 40, width: 10, height: 10 });

    const makeFrame = (visibleNodes: typeof nodeA[]): RenderFrame => ({
      doc: createDefaultDocumentState({ nodes: [nodeA, nodeB, nodeC] }),
      visibleNodes,
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 200,
      height: 200,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    });

    // 1. Cross-frame LRU eviction: room for 2x 10x10 RGBA (800 bytes).
    const backend = createWebGPUBackend({ sampleCount: 1, maxImageTextureBytes: 4 * 10 * 10 * 2 });
    await backend.init(mock.canvas, assets, registry);

    let destroyedBeforeSubmit = 0;
    mock.device.queue.submit.mockImplementation(() => {
      destroyedBeforeSubmit = mock.destroyedTextures.length;
    });

    backend.renderFrame(makeFrame([nodeA]));
    backend.renderFrame(makeFrame([nodeB]));
    expect(mock.destroyedTextures.length).toBe(0);

    // Rendering C pushes total to 1200 > 800; A is evicted and destroyed AFTER submit.
    backend.renderFrame(makeFrame([nodeC]));
    expect(destroyedBeforeSubmit).toBe(0);
    expect(mock.destroyedTextures.length).toBe(1);

    // B and C stay cached without re-uploading
    const writesAfterEvict = mock.writeTextureCalls.length;
    backend.renderFrame(makeFrame([nodeB, nodeC]));
    expect(mock.writeTextureCalls.length).toBe(writesAfterEvict);
    expect(mock.destroyedTextures.length).toBe(1);

    // 2. Single-frame burst exceeding budget: A, B, C all in one frame must NOT destroy bound textures pre-submit.
    const mock2 = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock2.navigatorGpu },
      configurable: true,
    });
    let burstDestroyedBeforeSubmit = 0;
    mock2.device.queue.submit.mockImplementation(() => {
      burstDestroyedBeforeSubmit = mock2.destroyedTextures.length;
    });
    const backend2 = createWebGPUBackend({ sampleCount: 1, maxImageTextureBytes: 4 * 10 * 10 * 2 });
    await backend2.init(mock2.canvas, assets, registry);
    backend2.renderFrame(makeFrame([nodeA, nodeB, nodeC]));
    expect(burstDestroyedBeforeSubmit).toBe(0);
    expect(mock2.destroyedTextures.length).toBe(0);

    backend.dispose();
    backend2.dispose();
    assets.clear();
  });

  it('renders linear and radial gradient fills using cached 256x1 ramp textures and handles degenerate stops', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const linShape = createDefaultShapeNode('rect', {
      id: 'lin-1',
      x: 10,
      y: 10,
      width: 100,
      height: 50,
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
    });
    const radPath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 60, y: 0 },
        { kind: 'L', x: 60, y: 60 },
        { kind: 'Z' },
      ],
      {
        id: 'rad-1',
        x: 120,
        y: 10,
        width: 60,
        height: 60,
        viewBox: { width: 60, height: 60 },
        closed: true,
        fill: {
          kind: 'radial-gradient',
          cx: 0.5,
          cy: 0.5,
          r: 0,
          stops: [{ offset: 0.5, color: '#00ff00' }],
        },
      },
    );
    const emptyStopsShape = createDefaultShapeNode('rect', {
      id: 'empty-stops',
      x: 200,
      y: 10,
      width: 40,
      height: 40,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 0,
        y1: 0,
        stops: [],
      },
    });

    const backend = createWebGPUBackend({ sampleCount: 1 });
    await backend.init(mock.canvas, assets, registry);

    const frame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [linShape, radPath, emptyStopsShape] }),
      visibleNodes: [linShape, radPath, emptyStopsShape],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 300,
      height: 200,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    };

    backend.renderFrame(frame);
    const rampUploads = mock.writeTextureCalls.filter((c) => c.width === 256 && c.height === 1);
    // Identity LUT (1) + at least 2 gradient ramps (linShape + radPath)
    expect(rampUploads.length).toBeGreaterThanOrEqual(3);
    const linRamp = rampUploads.find((c) => c.data[0] === 255 && c.data[2] === 0 && c.data[255 * 4 + 2] === 255);
    expect(linRamp).toBeDefined();

    const drawsBeforeSecond = mock.drawIndexedCalls.length;
    const uploadsBeforeSecond = mock.writeTextureCalls.length;
    backend.renderFrame(frame);
    expect(mock.drawIndexedCalls.length).toBeGreaterThan(drawsBeforeSecond);
    expect(mock.writeTextureCalls.length).toBe(uploadsBeforeSecond);

    backend.dispose();
    assets.clear();
  });

  it('lazily allocates ping-pong overlay targets only when overlay blendMode is present, resizes cleanly, and destroys on dispose', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });

    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const normalRect = createDefaultShapeNode('rect', {
      id: 'n-norm',
      width: 100,
      height: 100,
      fill: { kind: 'solid', color: '#808080' },
      blendMode: 'normal',
    });
    const overlayRect = createDefaultShapeNode('rect', {
      id: 'n-ov',
      x: 20,
      y: 20,
      width: 60,
      height: 60,
      fill: { kind: 'solid', color: '#ff0000' },
      blendMode: 'overlay',
    });

    const backend = createWebGPUBackend({ sampleCount: 1 });
    await backend.init(mock.canvas, assets, registry);
    const texturesAfterInit = mock.device.createTexture.mock.calls.length;

    const makeFrame = (
      visibleNodes: typeof normalRect[],
      width = 200,
      height = 200,
    ): RenderFrame => ({
      doc: createDefaultDocumentState({ nodes: visibleNodes }),
      visibleNodes,
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width,
      height,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    });

    // Normal frame: zero offscreen ping-pong textures allocated, 1 render pass
    backend.renderFrame(makeFrame([normalRect]));
    expect(mock.device.createTexture.mock.calls.length).toBe(texturesAfterInit);
    expect(mock.renderPassDescriptors).toHaveLength(1);

    // Overlay frame: allocates 3 offscreen textures (sceneA, sceneB, overlaySrc) & uses multiple passes
    backend.renderFrame(makeFrame([normalRect, overlayRect]));
    const texturesAfterOverlay = mock.device.createTexture.mock.calls.length;
    expect(texturesAfterOverlay).toBe(texturesAfterInit + 3);
    expect(mock.renderPassDescriptors.length).toBeGreaterThan(2);

    // Same size second overlay frame: reuses offscreen textures (0 new textures)
    backend.renderFrame(makeFrame([normalRect, overlayRect]));
    expect(mock.device.createTexture.mock.calls.length).toBe(texturesAfterOverlay);

    // Resizing viewport destroys old 3 offscreen textures and creates 3 new ones
    const destroyedBeforeResize = mock.destroyedTextures.length;
    backend.renderFrame(makeFrame([normalRect, overlayRect], 300, 250));
    expect(mock.destroyedTextures.length).toBe(destroyedBeforeResize + 3);
    expect(mock.device.createTexture.mock.calls.length).toBe(texturesAfterOverlay + 3);

    // Dispose destroys active 3 offscreen textures as well
    const destroyedBeforeDispose = mock.destroyedTextures.length;
    backend.dispose();
    expect(mock.destroyedTextures.length).toBeGreaterThanOrEqual(destroyedBeforeDispose + 3);
    assets.clear();
  });

  it('defers inline bitmap cache eviction destroy until after queue.submit', async () => {
    const mock = createMockGpuEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: mock.navigatorGpu },
      configurable: true,
    });
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const backend = createWebGPUBackend({ sampleCount: 1 });
    await backend.init(mock.canvas, assets, registry);

    let destroyedBeforeSubmit = 0;
    mock.device.queue.submit.mockImplementation(() => {
      destroyedBeforeSubmit = mock.destroyedTextures.length;
    });

    const overlays = Array.from({ length: 260 }, (_, i) => ({
      kind: 'image' as const,
      space: 'screen' as const,
      rect: { x: i, y: 0, width: 2, height: 2 },
      bitmap: { width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) } as unknown as ImageBitmap,
    }));

    backend.renderFrame({
      doc: createDefaultDocumentState(),
      visibleNodes: [],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 300,
      height: 100,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: overlays,
      marqueeRect: null,
      selectionOverlay: null,
    });

    expect(destroyedBeforeSubmit).toBe(0);
    expect(mock.destroyedTextures.length).toBeGreaterThanOrEqual(4);

    backend.dispose();
    assets.clear();
  });
});
