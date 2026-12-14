import { describe, expect, it, vi } from 'vitest';
import { createAutoBackend } from '../../src/index.ts';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
import { NodeTypeRegistry } from '../../src/core/document/node-registry.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPathNode,
  createDefaultShapeNode,
  type CustomNode,
} from '../../src/core/document/types.ts';
import { tessellateFill } from '../../src/utils/tessellate.ts';
import type { RenderBackend, RenderFrame } from '../../src/core/render/types.ts';
import { createWebGLBackend } from '../../src/renderers/webgl/index.ts';

function createMockWebGL2Context() {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const deletedTextures: unknown[] = [];
  const deletedBuffers: unknown[] = [];
  const deletedPrograms: unknown[] = [];
  const drawElementsCalls: number[] = [];
  const texImageCalls: Array<{ width: number; height: number; data: Uint8Array | null }> = [];

  const gl = {
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNSIGNED_INT: 0x1405,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    DST_COLOR: 0x0306,
    ONE_MINUS_SRC_COLOR: 0x0301,
    FUNC_ADD: 0x8006,

    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ''),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ''),
    deleteProgram: vi.fn((p: unknown) => deletedPrograms.push(p)),
    useProgram: vi.fn(),
    getUniformLocation: vi.fn(() => ({})),
    getAttribLocation: vi.fn(() => 0),
    uniformMatrix4fv: vi.fn(),
    uniform4f: vi.fn(),
    uniform1i: vi.fn(),
    createVertexArray: vi.fn(() => ({})),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),
    createBuffer: vi.fn(() => ({})),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn((b: unknown) => deletedBuffers.push(b)),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    createTexture: vi.fn(() => ({})),
    activeTexture: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(
      (
        _target: number,
        _level: number,
        _internalformat: number,
        width: number,
        height: number,
        _border: number,
        _format: number,
        _type: number,
        pixels?: Uint8Array | null,
      ) => {
        texImageCalls.push({
          width: typeof width === 'number' ? width : 0,
          height: typeof height === 'number' ? height : 0,
          data: pixels instanceof Uint8Array ? new Uint8Array(pixels) : null,
        });
      },
    ),
    pixelStorei: vi.fn(),
    deleteTexture: vi.fn((t: unknown) => deletedTextures.push(t)),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    blendEquation: vi.fn(),
    blendFuncSeparate: vi.fn(),
    createFramebuffer: vi.fn(() => ({})),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    deleteFramebuffer: vi.fn(),
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    drawElements: vi.fn((_mode: number, count: number) => drawElementsCalls.push(count)),
  };

  const canvas = {
    width: 800,
    height: 600,
    getContext: vi.fn((kind: string) => (kind === 'webgl2' ? gl : null)),
    addEventListener: vi.fn((type: string, cb: (ev: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    }),
    removeEventListener: vi.fn((type: string, cb: (ev: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((fn) => fn !== cb),
      );
    }),
  } as unknown as HTMLCanvasElement;

  const triggerLost = () => {
    for (const cb of listeners.get('webglcontextlost') ?? []) {
      cb({ preventDefault: vi.fn() });
    }
  };

  return {
    gl,
    canvas,
    deletedBuffers,
    deletedPrograms,
    deletedTextures,
    drawElementsCalls,
    texImageCalls,
    triggerLost,
  };
}

describe('createAutoBackend', () => {
  it('selects webgpu when init succeeds and falls back to webgl when webgpu rejects (Review Focus #3)', async () => {
    const canvas = {} as HTMLCanvasElement;
    const gpuBackend: RenderBackend = {
      kind: 'webgpu',
      init: vi.fn(async () => {}),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };
    const glBackend: RenderBackend = {
      kind: 'webgl',
      init: vi.fn(async () => {}),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };

    const chosen1 = await createAutoBackend({
      canvas,
      webgpu: () => gpuBackend,
      webgl: () => glBackend,
    });
    expect(chosen1).toBe(gpuBackend);
    expect(glBackend.init).not.toHaveBeenCalled();

    const failingGpu: RenderBackend = {
      kind: 'webgpu',
      init: vi.fn(async () => {
        throw new Error('No WebGPU');
      }),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };

    const chosen2 = await createAutoBackend({
      canvas,
      webgpu: () => failingGpu,
      webgl: () => glBackend,
    });
    expect(chosen2).toBe(glBackend);
    expect(failingGpu.dispose).toHaveBeenCalledTimes(1);
    expect(glBackend.init).toHaveBeenCalledTimes(1);
  });
});

describe('WebGLBackend', () => {
  it('initializes WebGL2, renders image/vector/overlays, handles context loss, and disposes resources', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const imgId = assets.registerImage({ bitmap: { width: 2, height: 2 } });
    const maskId = assets.registerMask({
      width: 2,
      height: 2,
      data: new Uint8Array([255, 255, 0, 0]),
    });

    const imgNode = createDefaultImageNode(imgId, {
      id: 'i1',
      mask: { assetId: maskId, feather: 0, inverted: true },
    });
    const rectNode = createDefaultShapeNode('rect', {
      id: 's1',
      stroke: { color: '#000000', width: 2 },
    });
    const pathNode = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 50, y: 50 },
      ],
      { id: 'p1', viewBox: { width: 50, height: 50 }, width: 50, height: 50 },
    );

    const doc = createDefaultDocumentState({
      nodes: [imgNode, rectNode, pathNode],
      selectedIds: ['s1'],
    });

    const backend = createWebGLBackend({ antialias: true });
    const lostReasons: string[] = [];
    backend.onDeviceLost?.((r) => lostReasons.push(r));

    await backend.init(mock.canvas, assets, registry);

    const frame: RenderFrame = {
      doc,
      visibleNodes: doc.nodes,
      viewport: {
        zoom: 1,
        panX: 0,
        panY: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        inverse: [1, 0, 0, 1, 0, 0],
      },
      width: 800,
      height: 600,
      dpr: 1,
      overlaysBefore: [
        { kind: 'rect', space: 'canvas', rect: { x: 0, y: 0, width: 100, height: 100 }, fill: '#ffffff' },
      ],
      overlaysAfter: [
        { kind: 'circle', space: 'screen', cx: 50, cy: 50, radius: 4, fill: '#2563eb' },
      ],
      marqueeRect: null,
      selectionOverlay: { bounds: { x: 0, y: 0, width: 200, height: 200 }, rotationDeg: 0, nodeIds: ['s1'] },
    };

    backend.renderFrame(frame);
    expect(mock.drawElementsCalls.length).toBeGreaterThan(0);

    mock.triggerLost();
    expect(lostReasons).toHaveLength(1);

    backend.dispose();
    expect(mock.deletedPrograms.length).toBeGreaterThanOrEqual(2);
    expect(mock.deletedBuffers.length).toBeGreaterThan(0);
    expect(mock.deletedTextures.length).toBeGreaterThan(0);
  });

  it('reuses transient buffers across 50 frames and resets WeakMaps on dispose/re-init (Critical #1 & #2)', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const imgId = assets.registerImage({ bitmap: { width: 4, height: 4 } });
    const imgNode = createDefaultImageNode(imgId, {
      id: 'i1',
      stroke: { color: '#000', width: 2 },
    });
    const rectNode = createDefaultShapeNode('rect', { id: 'r1', width: 50, height: 50 });

    const backend = createWebGLBackend();
    await backend.init(mock.canvas, assets, registry);

    const frame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [imgNode, rectNode] }),
      visibleNodes: [imgNode, rectNode],
      viewport: {
        zoom: 1,
        panX: 0,
        panY: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        inverse: [1, 0, 0, 1, 0, 0],
      },
      width: 400,
      height: 300,
      dpr: 1,
      overlaysBefore: [
        { kind: 'line', space: 'canvas', x1: 0, y1: 0, x2: 100, y2: 100, stroke: '#2563eb' },
      ],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    };

    backend.renderFrame(frame);
    const buffersAfterFirst = mock.gl.createBuffer.mock.calls.length;
    for (let i = 0; i < 50; i++) {
      backend.renderFrame({
        ...frame,
        overlaysBefore: [
          { kind: 'line', space: 'canvas', x1: i, y1: 0, x2: 100 + i, y2: 100, stroke: '#2563eb' },
        ],
      });
    }
    expect(mock.gl.createBuffer.mock.calls.length).toBe(buffersAfterFirst);

    backend.dispose();
    const callsBeforeReinit = mock.gl.createBuffer.mock.calls.length;
    await backend.init(mock.canvas, assets, registry);
    backend.renderFrame(frame);
    expect(mock.gl.createBuffer.mock.calls.length).toBeGreaterThan(callsBeforeReinit + 4);
    backend.dispose();
    assets.clear();
  });

  it('renders 8 selection handles, respects clearColor, draws text/image/evenodd overlays, feathers masks, and selects preview mipmaps', async () => {
    const mock = createMockWebGL2Context();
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

    const backend = createWebGLBackend({ clearColor: [0, 0, 0, 0] });
    await backend.init(mock.canvas, assets, registry);

    const frame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [imgNode], selectedIds: ['i-mip'] }),
      visibleNodes: [imgNode],
      viewport: {
        zoom: 1,
        panX: 0,
        panY: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        inverse: [1, 0, 0, 1, 0, 0],
      },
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

    backend.renderFrame(frame);
    expect(mock.gl.clearColor).toHaveBeenLastCalledWith(0, 0, 0, 0);
    const drawsWithHandles = mock.drawElementsCalls.length;

    // Mipmap (64x64) uploaded instead of 1000x1000
    expect(mock.texImageCalls.some((c) => c.width === 64 && c.height === 64)).toBe(true);
    expect(mock.texImageCalls.some((c) => c.width === 1000 && c.height === 1000)).toBe(false);

    // Feathered mask uploaded with intermediate values
    expect(
      mock.texImageCalls.some(
        (c) =>
          c.width >= 4 &&
          c.height >= 4 &&
          c.data !== null &&
          c.data.some((v, idx) => idx % 4 === 0 && v > 10 && v < 245),
      ),
    ).toBe(true);

    // Hiding handles drops 16 drawElements calls, and frame.clearColor overrides backend clearColor
    backend.renderFrame({
      ...frame,
      clearColor: '#00ff00',
      selectionOverlay: {
        ...frame.selectionOverlay!,
        showHandles: false,
      },
    });
    expect(mock.gl.clearColor).toHaveBeenLastCalledWith(0, 1, 0, 1);
    const drawsWithoutHandles = mock.drawElementsCalls.length - drawsWithHandles;
    expect(drawsWithHandles - drawsWithoutHandles).toBe(16);

    // 50 dynamic frames allocate zero extra WebGL buffers/textures
    const bufCountAfterWarmup = mock.gl.createBuffer.mock.calls.length;
    const texCountAfterWarmup = mock.gl.createTexture.mock.calls.length;
    for (let i = 0; i < 50; i++) {
      backend.renderFrame({
        ...frame,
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
    expect(mock.gl.createBuffer.mock.calls.length).toBe(bufCountAfterWarmup);
    expect(mock.gl.createTexture.mock.calls.length).toBe(texCountAfterWarmup);

    backend.dispose();
    assets.clear();
  });

  it('caches multiple mipmap resolutions per shared CoW assetId without per-frame texture thrashing', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const imgId = assets.registerImage({
      bitmap: { width: 1000, height: 1000, data: new Uint8Array(1000 * 1000 * 4).fill(255) } as unknown as ImageBitmap,
      mipmaps: [{ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(128) } as unknown as ImageBitmap],
    });
    const smallNode = createDefaultImageNode(imgId, { id: 'small', width: 40, height: 40 });
    const largeNode = createDefaultImageNode(imgId, { id: 'large', x: 60, width: 800, height: 800 });

    const backend = createWebGLBackend();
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
    expect(mock.deletedTextures.length).toBe(0);

    const uploadsAfterFrame1 = mock.texImageCalls.length;
    backend.renderFrame(frame);
    expect(mock.texImageCalls.length).toBe(uploadsAfterFrame1);
    expect(mock.deletedTextures.length).toBe(0);

    backend.dispose();
    assets.clear();
  });

  it('enforces maxImageTextureBytes LRU budget across frames without mid-frame texture deletion', async () => {
    const mock = createMockWebGL2Context();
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

    const backend = createWebGLBackend({ maxImageTextureBytes: 4 * 10 * 10 * 2 });
    await backend.init(mock.canvas, assets, registry);

    backend.renderFrame(makeFrame([nodeA]));
    backend.renderFrame(makeFrame([nodeB]));
    expect(mock.deletedTextures.length).toBe(0);

    backend.renderFrame(makeFrame([nodeC]));
    expect(mock.deletedTextures.length).toBe(1);

    // B and C stay cached without re-uploading
    const uploadsAfterEvict = mock.texImageCalls.length;
    backend.renderFrame(makeFrame([nodeB, nodeC]));
    expect(mock.texImageCalls.length).toBe(uploadsAfterEvict);
    expect(mock.deletedTextures.length).toBe(1);

    // Same-frame burst exceeding budget keeps all active textures alive during that frame
    const mock2 = createMockWebGL2Context();
    const backend2 = createWebGLBackend({ maxImageTextureBytes: 4 * 10 * 10 * 2 });
    await backend2.init(mock2.canvas, assets, registry);
    backend2.renderFrame(makeFrame([nodeA, nodeB, nodeC]));
    expect(mock2.deletedTextures.length).toBe(0);

    backend.dispose();
    backend2.dispose();
    assets.clear();
  });

  it('renders linear and radial gradient fills using cached 256x1 ramp textures', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const linShape = createDefaultShapeNode('rect', {
      id: 'lin-gl',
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
        { kind: 'L', x: 50, y: 0 },
        { kind: 'L', x: 50, y: 50 },
        { kind: 'Z' },
      ],
      {
        id: 'rad-gl',
        x: 120,
        width: 50,
        height: 50,
        viewBox: { width: 50, height: 50 },
        closed: true,
        fill: {
          kind: 'radial-gradient',
          cx: 0.5,
          cy: 0.5,
          r: 0.5,
          stops: [
            { offset: 0, color: '#00ff00' },
            { offset: 0.5, color: '#00ff00' },
            { offset: 1, color: '#000000' },
          ],
        },
      },
    );

    const backend = createWebGLBackend();
    await backend.init(mock.canvas, assets, registry);
    const frame: RenderFrame = {
      doc: createDefaultDocumentState({ nodes: [linShape, radPath] }),
      visibleNodes: [linShape, radPath],
      viewport: {
        zoom: 1,
        panX: 0,
        panY: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        inverse: [1, 0, 0, 1, 0, 0],
      },
      width: 300,
      height: 200,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    };

    backend.renderFrame(frame);
    const rampUploads = mock.texImageCalls.filter((c) => c.width === 256 && c.height === 1);
    expect(rampUploads.length).toBeGreaterThanOrEqual(3);
    expect(mock.drawElementsCalls.length).toBeGreaterThanOrEqual(2);

    const uploadsAfterFirst = mock.texImageCalls.length;
    backend.renderFrame(frame);
    expect(mock.texImageCalls.length).toBe(uploadsAfterFirst);

    backend.dispose();
    assets.clear();
  });

  it('lazily allocates ping-pong FBOs only when overlay blendMode is present, resizes cleanly, and cleans up on dispose', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    const normalRect = createDefaultShapeNode('rect', {
      id: 'gl-norm',
      width: 100,
      height: 100,
      fill: { kind: 'solid', color: '#808080' },
      blendMode: 'normal',
    });
    const overlayRect = createDefaultShapeNode('rect', {
      id: 'gl-ov',
      x: 20,
      y: 20,
      width: 60,
      height: 60,
      fill: { kind: 'solid', color: '#ff0000' },
      blendMode: 'overlay',
    });

    const backend = createWebGLBackend();
    await backend.init(mock.canvas, assets, registry);

    const makeFrame = (
      visibleNodes: typeof normalRect[],
      width = 200,
      height = 200,
    ): RenderFrame => ({
      doc: createDefaultDocumentState({ nodes: visibleNodes }),
      visibleNodes,
      viewport: {
        zoom: 1,
        panX: 0,
        panY: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        inverse: [1, 0, 0, 1, 0, 0],
      },
      width,
      height,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    });

    // Normal frame: zero FBOs created
    backend.renderFrame(makeFrame([normalRect]));
    expect(mock.gl.createFramebuffer).not.toHaveBeenCalled();

    // Overlay frame: creates 3 FBOs and 3 offscreen textures
    const texBeforeOverlay = mock.gl.createTexture.mock.calls.length;
    backend.renderFrame(makeFrame([normalRect, overlayRect]));
    expect(mock.gl.createFramebuffer).toHaveBeenCalledTimes(3);
    expect(mock.gl.createTexture.mock.calls.length).toBe(texBeforeOverlay + 3);

    // Same size second frame: reuses FBOs
    backend.renderFrame(makeFrame([normalRect, overlayRect]));
    expect(mock.gl.createFramebuffer).toHaveBeenCalledTimes(3);

    // Resizing deletes old FBOs/textures and allocates new ones
    const delTexBeforeResize = mock.deletedTextures.length;
    backend.renderFrame(makeFrame([normalRect, overlayRect], 320, 240));
    expect(mock.gl.deleteFramebuffer).toHaveBeenCalledTimes(3);
    expect(mock.deletedTextures.length).toBe(delTexBeforeResize + 3);
    expect(mock.gl.createFramebuffer).toHaveBeenCalledTimes(6);

    // Dispose cleans up active FBOs and offscreen textures
    const delTexBeforeDispose = mock.deletedTextures.length;
    backend.dispose();
    expect(mock.gl.deleteFramebuffer).toHaveBeenCalledTimes(6);
    expect(mock.deletedTextures.length).toBeGreaterThanOrEqual(delTexBeforeDispose + 3);
    assets.clear();
  });

  it('allocates overlay FBOs for CustomNode mesh primitives specifying blendMode overlay', async () => {
    const mock = createMockWebGL2Context();
    const assets = new AssetStore();
    const registry = new NodeTypeRegistry();
    registry.register({
      kind: 'badge-ov',
      render: (node) => [
        {
          kind: 'mesh',
          mesh: tessellateFill(
            [
              [
                { x: 0, y: 0 },
                { x: node.width, y: 0 },
                { x: node.width, y: node.height },
                { x: 0, y: node.height },
              ],
            ],
            'nonzero',
          ),
          fill: { kind: 'solid', color: '#ff0000' },
          stroke: null,
          blendMode: 'overlay',
        },
      ],
    });
    const customNode: CustomNode = {
      id: 'c-ov',
      kind: 'badge-ov',
      name: 'Badge',
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      width: 40,
      height: 40,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      data: {},
    };
    const backend = createWebGLBackend();
    await backend.init(mock.canvas, assets, registry);
    backend.renderFrame({
      doc: createDefaultDocumentState({ nodes: [customNode] }),
      visibleNodes: [customNode],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 100,
      height: 100,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    });
    expect(mock.gl.createFramebuffer).toHaveBeenCalledTimes(3);
    backend.dispose();
    assets.clear();
  });
});
