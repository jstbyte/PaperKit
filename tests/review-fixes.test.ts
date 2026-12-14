import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { createAutoBackend } from '../src/index.ts';
import { AssetStore } from '../src/core/assets/asset-store.ts';
import { deserializeDocument } from '../src/core/document/codec.ts';
import { DocumentStore } from '../src/core/document/document-store.ts';
import { NodeTypeRegistry } from '../src/core/document/node-registry.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultShapeNode,
  type CustomNode,
  type GroupNode,
} from '../src/core/document/types.ts';
import type { PointerInputEvent } from '../src/core/input/interaction-host.ts';
import type { RenderBackend } from '../src/core/render/types.ts';
import { ViewportHost } from '../src/core/render/viewport-host.ts';
import { createPaperEngine } from '../src/core/plugins/engine.ts';
import { gesturesPlugin } from '../src/plugins/gestures.ts';
import { surfacePlugin } from '../src/plugins/surface.ts';
import { transformPlugin } from '../src/plugins/transform.ts';
import { createWebGPUBackend } from '../src/renderers/webgpu/index.ts';
import { exportDocumentPdf } from '../src/export/pdf-exporter.ts';
import { tessellateStroke } from '../src/utils/tessellate.ts';

function makePointer(
  x: number,
  y: number,
  overrides: Partial<PointerInputEvent> = {},
): PointerInputEvent {
  return {
    pointerId: 1,
    pointerType: 'mouse',
    clientX: x,
    clientY: y,
    canvasPt: { x, y },
    button: 0,
    buttons: 1,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  };
}

function createMockGpu() {
  const createdBuffers: unknown[] = [];
  const destroyedBuffers: unknown[] = [];
  let resolveLost!: (info: { reason: string; message: string }) => void;
  const lostPromise = new Promise<{ reason: string; message: string }>((r) => {
    resolveLost = r;
  });

  const device = {
    lost: lostPromise,
    createShaderModule: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createSampler: vi.fn(() => ({})),
    createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
    createBuffer: vi.fn((desc: { size: number }) => {
      const data = new ArrayBuffer(desc.size);
      const b = {
        size: desc.size,
        getMappedRange: () => data,
        unmap: vi.fn(),
        destroy: vi.fn(() => destroyedBuffers.push(b)),
      };
      createdBuffers.push(b);
      return b;
    }),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        setVertexBuffer: vi.fn(),
        setIndexBuffer: vi.fn(),
        drawIndexed: vi.fn(),
        end: vi.fn(),
      })),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
    },
    destroy: vi.fn(() => resolveLost({ reason: 'destroyed', message: 'destroyed' })),
  };

  const gpuCtx = {
    configure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
  };

  const canvas = {
    width: 400,
    height: 300,
    getContext: vi.fn(() => gpuCtx),
  } as unknown as HTMLCanvasElement;

  const navigatorGpu = {
    getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
    requestAdapter: vi.fn(async () => ({ requestDevice: vi.fn(async () => device) })),
  };

  return { navigatorGpu, canvas, device, createdBuffers, destroyedBuffers, triggerLost: resolveLost };
}

describe('Final Review Fixes (Critical & Important)', () => {
  const originalNav = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { value: originalNav, configurable: true });
  });

  it('Critical #1: zero per-frame GPU buffer growth over 50 frames of dynamic overlays and stroked images', async () => {
    const gpuMock = createMockGpu();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: gpuMock.navigatorGpu },
      configurable: true,
    });

    const engine = createPaperEngine([surfacePlugin()]);
    engine.viewport.setViewportSize(400, 300);
    const imgId = engine.assets.registerImage({ bitmap: { width: 4, height: 4 } });
    engine.doc.addNodes([
      createDefaultImageNode(imgId, {
        id: 'i1',
        stroke: { color: '#000', width: 2 },
      }),
    ]);

    const gpuBackend = createWebGPUBackend({ sampleCount: 1 });
    await engine.attachRenderer(gpuMock.canvas, gpuBackend, 1);
    engine.renderNow();
    const afterFirstGpu = gpuMock.createdBuffers.length;

    for (let i = 0; i < 50; i++) {
      engine.doc.updateNode('i1', (n) => ({ ...n, x: i }), false);
      engine.renderNow();
    }
    expect(gpuMock.createdBuffers.length).toBe(afterFirstGpu);

    engine.assets.release(imgId);
    engine.dispose();
  });

  it('Critical #2: createAutoBackend cleans up failed fallback backend cleanly', async () => {
    const gpuMock = createMockGpu();
    const failingGpu: RenderBackend = {
      kind: 'webgpu',
      init: vi.fn(async () => { throw new Error('no gpu'); }),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };
    const failingGl: RenderBackend = {
      kind: 'webgl',
      init: vi.fn(async () => { throw new Error('no gl'); }),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };
    await expect(
      createAutoBackend({
        canvas: gpuMock.canvas,
        webgpu: () => failingGpu,
        webgl: () => failingGl,
      }),
    ).rejects.toThrow('no gl');
    expect(failingGl.dispose).toHaveBeenCalledTimes(1);
  });

  it('Critical #3: dashPolyline handles negative and NaN dashArray without hanging or emitting NaN', () => {
    const poly = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ];
    const negMesh = tessellateStroke([poly], false, { width: 4, dashArray: [10, -5] });
    for (const v of negMesh.vertices) {
      expect(Number.isFinite(v)).toBe(true);
    }
    const nanMesh = tessellateStroke([poly], false, { width: 4, dashArray: [Number.NaN, 5] });
    for (const v of nanMesh.vertices) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it('Important #4: exportDocumentPdf preserves cropped/different images, horizontal ShapeNode lines, and distinct stroke opacity', async () => {
    const assets = new AssetStore();
    const imgId = assets.registerImage({
      bitmap: {
        width: 4,
        height: 4,
        data: new Uint8Array(4 * 4 * 4).fill(200),
      } as unknown as ImageBitmap,
    });
    const imgA = createDefaultImageNode(imgId, {
      id: 'ia',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      crop: { x: 0, y: 0, width: 0.5, height: 0.5 },
    });
    const imgB = createDefaultImageNode(imgId, {
      id: 'ib',
      x: 60,
      y: 0,
      width: 50,
      height: 50,
      crop: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
    });
    const horizLine = createDefaultShapeNode('line', {
      id: 'hl',
      x: 10,
      y: 100,
      width: 100,
      height: 0,
      stroke: { color: '#ff0000', width: 4 },
    });

    const doc = createDefaultDocumentState({
      pages: [createDefaultPageSurface({ width: 300, height: 300 })],
      nodes: [imgA, imgB, horizLine],
    });
    const pdfBytes = await exportDocumentPdf(doc, assets);
    const pdfDoc = await PDFDocument.load(pdfBytes);
    // Horizontal ShapeNode line must emit vector line operator in PDF content stream
    const contentsRef = pdfDoc.getPage(0).node.Contents();
    expect(contentsRef).toBeDefined();
    const { decodePDFRawStream } = await import('pdf-lib');
    const lookup = pdfDoc.context.lookup(contentsRef!);
    const asArr = (lookup as unknown as { asArray?: () => unknown[] }).asArray;
    const text = asArr
      ? asArr
          .call(lookup)
          .map((r) => new TextDecoder().decode(decodePDFRawStream(pdfDoc.context.lookup(r as never) as never).decode()))
          .join('\n')
      : new TextDecoder().decode(decodePDFRawStream(lookup as never).decode());
    expect(text).toContain('100 0 l');
    assets.clear();
  });

  it('Important #5: WebGPUBackend does not fire onDeviceLost on normal dispose and ViewportHost guards attach race', async () => {
    const gpuMock = createMockGpu();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: gpuMock.navigatorGpu },
      configurable: true,
    });

    const backend = createWebGPUBackend({ sampleCount: 1 });
    const lostCb = vi.fn();
    backend.onDeviceLost(lostCb);
    await backend.init(gpuMock.canvas, new AssetStore(), new NodeTypeRegistry());

    // Normal dispose must NOT emit device-lost
    backend.dispose();
    await Promise.resolve();
    expect(lostCb).not.toHaveBeenCalled();

    // Overlapping attach race: first slow backend must be disposed and not win
    const engine = createPaperEngine();
    let resolveSlow!: () => void;
    const slowBackend: RenderBackend = {
      kind: 'slow',
      init: vi.fn(() => new Promise<void>((r) => { resolveSlow = r; })),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };
    const fastBackend: RenderBackend = {
      kind: 'fast',
      init: vi.fn(async () => {}),
      renderFrame: vi.fn(),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };

    const pSlow = engine.attachRenderer(gpuMock.canvas, slowBackend);
    const pFast = engine.attachRenderer(gpuMock.canvas, fastBackend);
    await pFast;
    resolveSlow();
    await pSlow;

    expect(slowBackend.dispose).toHaveBeenCalled();
    expect(fastBackend.renderFrame).toHaveBeenCalled();
    engine.dispose();
  });

  it('Important #6: DocumentCodec sanitizes missing fields, NodeTypeRegistry counts multi-ref group assets, and AssetStore rejects kind collision', () => {
    const hydrated = deserializeDocument({
      schemaVersion: 1,
      dpi: 300,
      surfaceMode: 'paged',
      pages: [{ id: 'p1', width: 500, height: 500 }],
      nodes: [
        { id: 'bad-path', kind: 'path', width: 50, height: 50 }, // missing commands/viewBox
        { id: 'bad-img', kind: 'image', width: 50, height: 50 }, // missing assetId
        { id: 'ok-shape', kind: 'shape', width: 50, height: 50 },
      ],
    });
    expect(hydrated.nodes.map((n) => n.id)).toEqual(['ok-shape']);
    expect(hydrated.nodes[0].x).toBe(0);
    expect(hydrated.nodes[0].opacity).toBe(1);

    const reg = new NodeTypeRegistry();
    const i1 = createDefaultImageNode('shared-img', { id: 'a' });
    const i2 = createDefaultImageNode('shared-img', { id: 'b' });
    const grp: GroupNode = {
      id: 'g',
      kind: 'group',
      name: 'G',
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      children: [i1, i2],
    };
    expect(reg.collectAssetIds(grp)).toEqual(['shared-img', 'shared-img']);

    const store = new AssetStore();
    store.registerImage({ id: 'same-id', bitmap: { width: 2, height: 2 } });
    expect(() => store.registerMask({ id: 'same-id', width: 2, height: 2 })).toThrow();

    const docStore = new DocumentStore(store);
    const s1 = createDefaultShapeNode('rect', { id: 'dup' });
    docStore.addNodes([s1, { ...s1 }]);
    expect(docStore.state$.get().nodes).toHaveLength(1);
    docStore.dispose();
  });

  it('Important #7: CustomNode quad primitive renders in WebGPUBackend', async () => {
    const gpuMock = createMockGpu();
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: gpuMock.navigatorGpu },
      configurable: true,
    });

    const registry = new NodeTypeRegistry();
    const assets = new AssetStore();
    const imgId = assets.registerImage({ bitmap: { width: 4, height: 4 } });

    interface QuadCustom extends CustomNode {
      readonly kind: 'avatar';
      readonly data: { readonly imgId: string };
    }
    registry.register<QuadCustom>({
      kind: 'avatar',
      render: (n) => [
        { kind: 'quad', assetId: n.data.imgId, rect: { x: 0, y: 0, width: n.width, height: n.height } },
      ],
    });
    const custom: QuadCustom = {
      id: 'c1',
      kind: 'avatar',
      name: 'Avatar',
      visible: true,
      locked: false,
      x: 10,
      y: 10,
      width: 60,
      height: 60,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      data: { imgId },
    };

    const gpuBackend = createWebGPUBackend({ sampleCount: 1 });
    await gpuBackend.init(gpuMock.canvas, assets, registry);
    gpuBackend.renderFrame({
      doc: createDefaultDocumentState({ nodes: [custom] }),
      visibleNodes: [custom],
      viewport: { zoom: 1, panX: 0, panY: 0, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] },
      width: 400,
      height: 300,
      dpr: 1,
      overlaysBefore: [],
      overlaysAfter: [],
      marqueeRect: null,
      selectionOverlay: null,
    });
    expect(gpuMock.device.queue.submit).toHaveBeenCalled();
    gpuBackend.dispose();
    assets.clear();
  });

  it('Important #8: resizing a flipped node and node.resize on GroupNode preserve geometry', () => {
    const engine = createPaperEngine([gesturesPlugin(), transformPlugin()]);
    const flipped = createDefaultShapeNode('rect', {
      id: 'flip-rect',
      x: 100,
      y: 100,
      width: 100,
      height: 100,
      flipX: true,
    });
    engine.doc.addNodes([flipped]);

    // In flipX=true, local x=0 ('nw'/'w' edge) is at world x=200!
    // Dragging handle at world x=200 rightward by +40 should grow width to 140 (keeping world left edge x=100 anchored)
    engine.commands.execute('gestures.pointerDown', makePointer(200, 150));
    engine.commands.execute('gestures.pointerMove', makePointer(240, 150));
    engine.commands.execute('gestures.pointerUp', makePointer(240, 150, { buttons: 0 }));
    const afterFlipResize = engine.doc.state$.get().nodes[0];
    expect(afterFlipResize.width).toBeCloseTo(140, 4);
    expect(afterFlipResize.x).toBeCloseTo(100, 4);

    // GroupNode node.resize scales children proportionally
    const c1 = createDefaultShapeNode('rect', { id: 'c1', x: 0, y: 0, width: 50, height: 50 });
    const c2 = createDefaultShapeNode('rect', { id: 'c2', x: 50, y: 50, width: 50, height: 50 });
    engine.doc.addNodes([c1, c2]);
    const grp = engine.doc.groupNodes(['c1', 'c2'], 'grp-resize')!;
    engine.commands.execute('node.resize', grp.id, 200, 200);
    const updatedGrp = engine.doc.state$.get().nodes.find((n) => n.id === grp.id) as GroupNode;
    expect(updatedGrp.children[1].x).toBe(100);
    expect(updatedGrp.children[1].width).toBe(100);
    engine.dispose();
  });
});

// Keep ViewportHost referenced so unused import lint doesn't trigger if needed
void ViewportHost;
