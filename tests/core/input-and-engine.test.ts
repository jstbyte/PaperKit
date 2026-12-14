import { describe, expect, it, vi } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import type { PluginDefinition } from '../../src/core/plugins/types.ts';
import {
  createDefaultPathNode,
  createDefaultShapeNode,
  type CustomNode,
  type GroupNode,
  type SceneNode,
} from '../../src/core/document/types.ts';
import { NodeTypeRegistry } from '../../src/core/document/node-registry.ts';
import { hitTestNodes } from '../../src/core/input/hit-test.ts';
import { InteractionHost, type DropTarget } from '../../src/core/input/interaction-host.ts';
import type { RenderBackend, RenderFrame } from '../../src/core/render/types.ts';
import {
  rasterizeTextOverlay,
  resolveClearColorRgba,
} from '../../src/core/render/overlay-raster.ts';

describe('hitTestNodes', () => {
  it('hits PathNode open strokes, ShapeNode ellipses accurately, atomic GroupNodes, and corner handles', () => {
    const openPath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 100, y: 0 },
        { kind: 'L', x: 100, y: 100 },
      ],
      {
        id: 'path-1',
        x: 10,
        y: 10,
        width: 100,
        height: 100,
        viewBox: { width: 100, height: 100 },
        closed: false,
        fill: null,
        stroke: { color: '#000', width: 8 },
      },
    );
    const ellipse = createDefaultShapeNode('ellipse', {
      id: 'ell-1',
      x: 200,
      y: 200,
      width: 100,
      height: 100,
    });
    const group: GroupNode = {
      id: 'grp-1',
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: 400,
      y: 400,
      width: 80,
      height: 80,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      children: [],
    };
    const nodes = [openPath, ellipse, group];

    // Open path stroke hit vs hollow interior miss
    expect(hitTestNodes(nodes, [], { x: 60, y: 10 }, 1)).toEqual({
      kind: 'body',
      nodeId: 'path-1',
    });
    expect(hitTestNodes(nodes, [], { x: 40, y: 70 }, 1)).toEqual({ kind: 'none' });

    // Ellipse center hits, bounding box corner outside ellipse misses
    expect(hitTestNodes(nodes, [], { x: 250, y: 250 }, 1)).toEqual({
      kind: 'body',
      nodeId: 'ell-1',
    });
    expect(hitTestNodes(nodes, [], { x: 202, y: 202 }, 1)).toEqual({ kind: 'none' });

    // GroupNode atomic bounds
    expect(hitTestNodes(nodes, [], { x: 440, y: 440 }, 1)).toEqual({
      kind: 'body',
      nodeId: 'grp-1',
    });

    // Selected corner handle hit
    expect(hitTestNodes(nodes, ['ell-1'], { x: 300, y: 300 }, 1)).toEqual({
      kind: 'handle',
      nodeId: 'ell-1',
      handle: 'se',
    });
  });
});

describe('PaperEngine lifecycle & ViewportHost', () => {
  it('runs plugin disposers in strict LIFO order even when one throws', () => {
    const order: string[] = [];
    const engine = createPaperEngine();

    const p1: PluginDefinition = {
      id: 'p1',
      setup: (ctx) => {
        ctx.track(() => order.push('p1-track'));
        return () => order.push('p1-return');
      },
    };
    const p2: PluginDefinition = {
      id: 'p2',
      setup: (ctx) => {
        ctx.track(() => {
          order.push('p2-throws');
          throw new Error('cleanup error');
        });
        return () => order.push('p2-return');
      },
    };

    engine.useAll([p1, p2]);
    engine.dispose();

    expect(order).toEqual(['p2-return', 'p2-throws', 'p1-return', 'p1-track']);
  });

  it('attaches RenderBackend, culls off-screen nodes, renders on state changes, and detaches cleanly', async () => {
    const engine = createPaperEngine();
    engine.viewport.setViewportSize(500, 500);
    engine.viewport.setTransform(1, 0, 0);

    const visibleNode = createDefaultShapeNode('rect', {
      id: 'vis',
      x: 50,
      y: 50,
      width: 100,
      height: 100,
    });
    const offscreenNode = createDefaultShapeNode('rect', {
      id: 'off',
      x: 5000,
      y: 5000,
      width: 100,
      height: 100,
    });
    engine.doc.addNodes([visibleNode, offscreenNode]);

    const frames: RenderFrame[] = [];
    const backend: RenderBackend = {
      kind: 'mock',
      init: vi.fn(async () => {}),
      renderFrame: vi.fn((frame: RenderFrame) => {
        frames.push(frame);
      }),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };

    const canvas = {} as HTMLCanvasElement;
    await engine.attachRenderer(canvas, backend);
    engine.renderNow();

    expect(backend.init).toHaveBeenCalledTimes(1);
    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(frames[0].visibleNodes.map((n) => n.id)).toEqual(['vis']);

    const countBeforeUpdate = frames.length;
    engine.doc.updateNode('vis', (n) => ({ ...n, x: 80 }));
    engine.renderNow();
    expect(frames.length).toBeGreaterThan(countBeforeUpdate);

    engine.detachRenderer();
    expect(backend.dispose).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it('clamps dpr when AttachRendererOptions.maxDpr is set while preserving numeric dpr', async () => {
    const engine = createPaperEngine();
    engine.viewport.setViewportSize(400, 300);
    const frames: RenderFrame[] = [];
    const backend: RenderBackend = {
      kind: 'mock',
      init: vi.fn(async () => {}),
      renderFrame: vi.fn((frame: RenderFrame) => {
        frames.push(frame);
      }),
      invalidateNode: vi.fn(),
      dispose: vi.fn(),
    };
    const canvas = {} as HTMLCanvasElement;

    await engine.attachRenderer(canvas, backend, { dpr: 3, maxDpr: 2 });
    engine.renderNow();
    expect(frames.at(-1)?.dpr).toBe(2);

    await engine.attachRenderer(canvas, backend, { dpr: 1.5, maxDpr: 2 });
    engine.renderNow();
    expect(frames.at(-1)?.dpr).toBe(1.5);

    await engine.attachRenderer(canvas, backend, 3);
    engine.renderNow();
    expect(frames.at(-1)?.dpr).toBe(3);

    engine.dispose();
  });

  it('enforces per-node transform capability policies in hitTestNodes and ViewportHost showHandles', async () => {
    const registry = new NodeTypeRegistry();
    interface PinNode extends CustomNode {
      readonly kind: 'pin';
    }
    registry.register<PinNode>({
      kind: 'pin',
      getCapabilities: () => ({ canDrag: true, canResize: false, canRotate: false, canPinch: false }),
    });

    const engine = createPaperEngine([], { registry });
    engine.viewport.setViewportSize(500, 500);
    engine.viewport.setTransform(1, 0, 0);

    const pin: PinNode = {
      id: 'pin-1',
      kind: 'pin',
      name: 'Pin',
      visible: true,
      locked: false,
      x: 100,
      y: 100,
      width: 100,
      height: 100,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      data: {},
    };
    const rect = createDefaultShapeNode('rect', {
      id: 'rect-1',
      x: 260,
      y: 100,
      width: 100,
      height: 100,
    });
    engine.doc.addNodes([pin, rect]);

    const policy = (n: SceneNode) =>
      engine.interaction.getNodeCapabilities(n, engine.nodes, engine.doc.state$.get());

    // Pin corner (100, 100) should hit body rather than handle, and outer corner should not hit rotate
    expect(
      hitTestNodes(
        engine.doc.state$.get().nodes,
        ['pin-1'],
        { x: 100, y: 100 },
        1,
        { capabilityPolicy: policy },
        registry,
      ),
    ).toEqual({ kind: 'body', nodeId: 'pin-1' });
    expect(
      hitTestNodes(
        engine.doc.state$.get().nodes,
        ['pin-1'],
        { x: 86, y: 86 },
        1,
        { capabilityPolicy: policy },
        registry,
      ),
    ).toEqual({ kind: 'none' });

    // ViewportHost passes showHandles: false for pin-1 and showHandles: true for rect-1
    const frames: RenderFrame[] = [];
    await engine.attachRenderer({} as HTMLCanvasElement, {
      kind: 'mock',
      init: async () => {},
      renderFrame: (f) => frames.push(f),
      invalidateNode: () => {},
      dispose: () => {},
    });
    engine.doc.setSelection(['pin-1']);
    engine.renderNow();
    expect(frames.at(-1)?.selectionOverlay?.showHandles).toBe(false);

    engine.doc.setSelection(['rect-1']);
    engine.renderNow();
    expect(frames.at(-1)?.selectionOverlay?.showHandles).toBe(true);

    // InteractionHost policy can restrict rect-1 resize dynamically
    const unsubPolicy = engine.interaction.registerTransformPolicy((n) =>
      n.id === 'rect-1' ? { canResize: false } : null,
    );
    engine.renderNow();
    expect(frames.at(-1)?.selectionOverlay?.showHandles).toBe(false);
    unsubPolicy();
    engine.dispose();
  });

  it('orders DropTargets by priority and hitTest during dragNodeMove and dropNodeAt', () => {
    const host = new InteractionHost();
    const calls: string[] = [];

    const low: DropTarget = {
      id: 'low',
      priority: 1,
      hitTest: (pt) => pt.x >= 0 && pt.x <= 200 && pt.y >= 0 && pt.y <= 200,
      onDragMove: (bounds, info) => calls.push(`low:move:${info?.nodeIds.join(',')}:${bounds.x}`),
      onDragLeave: () => calls.push('low:leave'),
      handleDrop: () => {
        calls.push('low:drop');
        return true;
      },
    };
    const high: DropTarget = {
      id: 'high',
      priority: 10,
      hitTest: (pt) => pt.x >= 50 && pt.x <= 150 && pt.y >= 50 && pt.y <= 150,
      onDragMove: (bounds, info) => calls.push(`high:move:${info?.nodeIds.join(',')}:${bounds.x}`),
      onDragLeave: () => calls.push('high:leave'),
      handleDrop: (_payload, pt) => {
        calls.push(`high:drop:${pt.x},${pt.y}`);
        return true;
      },
    };

    host.registerDropTarget(low);
    host.registerDropTarget(high);

    host.dragNodeMove({ x: 80, y: 80, width: 40, height: 40 }, { nodeIds: ['n1'], canvasPt: { x: 100, y: 100 } });
    expect(calls).toContain('high:move:n1:80');
    expect(calls).not.toContain('low:move:n1:80');

    expect(host.dropNodeAt({ kind: 'nodes', nodeIds: ['n1'], bounds: { x: 80, y: 80, width: 40, height: 40 } }, { x: 100, y: 100 })).toBe(true);
    expect(calls).toContain('high:drop:100,100');
    expect(calls).not.toContain('low:drop');

    // dropNodeAt forwards NodeDropPayload.bounds to target.hitTest(canvasPt, bounds)
    const seenBounds: Array<{ x: number; width: number } | undefined> = [];
    const boundsAware: DropTarget = {
      id: 'bounds-aware',
      priority: 20,
      hitTest: (_pt, bounds) => {
        seenBounds.push(bounds ? { x: bounds.x, width: bounds.width } : undefined);
        return Boolean(bounds && bounds.width === 40);
      },
      handleDrop: () => true,
    };
    host.registerDropTarget(boundsAware);
    expect(
      host.dropNodeAt(
        { kind: 'nodes', nodeIds: ['n1'], bounds: { x: 80, y: 80, width: 40, height: 40 } },
        { x: 100, y: 100 },
      ),
    ).toBe(true);
    expect(seenBounds).toEqual([{ x: 80, width: 40 }]);
  });

  it('resolves clearColor variants and rasterizes text overlay metrics', () => {
    expect(resolveClearColorRgba(undefined)).toEqual([0.94, 0.95, 0.96, 1]);
    expect(resolveClearColorRgba(null)).toEqual([0, 0, 0, 0]);
    expect(resolveClearColorRgba('transparent')).toEqual([0, 0, 0, 0]);
    expect(resolveClearColorRgba([0, 0, 0, 0])).toEqual([0, 0, 0, 0]);
    expect(resolveClearColorRgba('rgba(200, 100, 50, 0.5)')).toEqual([
      expect.closeTo((200 / 255) * (128 / 255), 3),
      expect.closeTo((100 / 255) * (128 / 255), 3),
      expect.closeTo((50 / 255) * (128 / 255), 3),
      expect.closeTo(128 / 255, 3),
    ]);

    const leftTop = rasterizeTextOverlay({
      kind: 'text',
      space: 'screen',
      x: 20,
      y: 30,
      text: '120 mm',
      fontSize: 12,
      align: 'center',
      baseline: 'middle',
      backgroundColor: 'rgba(15, 23, 42, 0.8)',
      padding: 4,
    });
    expect(leftTop).not.toBeNull();
    expect(leftTop!.logicalWidth).toBeGreaterThan(20);
    expect(leftTop!.logicalHeight).toBeGreaterThan(12);
    expect(leftTop!.offsetX).toBeCloseTo(-leftTop!.logicalWidth / 2, 3);
    expect(leftTop!.offsetY).toBeCloseTo(-leftTop!.logicalHeight / 2, 3);
  });
});
