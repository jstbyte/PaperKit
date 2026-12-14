import { describe, expect, it, vi } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import type { PluginDefinition } from '../../src/core/plugins/types.ts';
import {
  createDefaultPathNode,
  createDefaultShapeNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import { hitTestNodes } from '../../src/core/input/hit-test.ts';
import type { RenderBackend, RenderFrame } from '../../src/core/render/types.ts';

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
});
