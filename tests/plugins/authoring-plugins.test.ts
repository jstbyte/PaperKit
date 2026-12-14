import { describe, expect, it, vi } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import {
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  type ImageNode,
  type PathNode,
  type ShapeNode,
} from '../../src/core/document/types.ts';
import type { PointerInputEvent } from '../../src/core/input/interaction-host.ts';
import {
  cropPlugin,
  gesturesPlugin,
  penPlugin,
  shapesPlugin,
  snapPlugin,
  transformPlugin,
} from '../../src/plugins/index.ts';

function makePointer(
  x: number,
  y: number,
  overrides: Partial<PointerInputEvent> = {},
): PointerInputEvent {
  return {
    pointerId: overrides.pointerId ?? 1,
    pointerType: overrides.pointerType ?? 'mouse',
    clientX: x,
    clientY: y,
    canvasPt: { x, y },
    button: overrides.button ?? 0,
    buttons: overrides.buttons ?? 1,
    shiftKey: overrides.shiftKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    metaKey: overrides.metaKey ?? false,
    altKey: overrides.altKey ?? false,
  };
}

describe('gesturesPlugin', () => {
  it('drags PathNode, resizes ShapeNode with Shift aspect lock, rotates on outer corner, Alt-duplicates, and handles 2-finger pinch stagger', () => {
    vi.useFakeTimers();
    const engine = createPaperEngine([snapPlugin(), gesturesPlugin({ staggerMs: 500 })]);

    const pathNode = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 100, y: 0 },
        { kind: 'L', x: 100, y: 100 },
        { kind: 'Z' },
      ],
      {
        id: 'p1',
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        viewBox: { width: 100, height: 100 },
        closed: true,
        fill: { kind: 'solid', color: '#2563eb' },
      },
    );
    const shapeNode = createDefaultShapeNode('rect', {
      id: 's1',
      x: 300,
      y: 300,
      width: 100,
      height: 100,
    });
    engine.doc.addNodes([pathNode, shapeNode], false);

    // 1. Drag PathNode
    engine.commands.execute('gestures.pointerDown', makePointer(100, 100));
    engine.commands.execute('gestures.pointerMove', makePointer(150, 130));
    engine.commands.execute('gestures.pointerUp', makePointer(150, 130, { buttons: 0 }));
    expect(engine.doc.state$.get().nodes.find((n) => n.id === 'p1')?.x).toBe(100);
    expect(engine.doc.state$.get().nodes.find((n) => n.id === 'p1')?.y).toBe(80);

    // 2. Resize ShapeNode SE corner with Shift aspect lock
    engine.doc.setSelection(['s1']);
    engine.commands.execute('gestures.pointerDown', makePointer(400, 400));
    engine.commands.execute('gestures.pointerMove', makePointer(460, 420, { shiftKey: true }));
    engine.commands.execute('gestures.pointerUp', makePointer(460, 420, { buttons: 0, shiftKey: true }));
    const resized = engine.doc.state$.get().nodes.find((n) => n.id === 's1')!;
    expect(resized.width).toBeCloseTo(resized.height, 4);
    expect(resized.width).toBeGreaterThan(100);

    // 3. Outer corner rotation (SE corner outside handle radius)
    const cx = resized.x + resized.width;
    const cy = resized.y + resized.height;
    engine.commands.execute('gestures.pointerDown', makePointer(cx + 12, cy + 12));
    engine.commands.execute('gestures.pointerMove', makePointer(cx - 50, cy + 20));
    engine.commands.execute('gestures.pointerUp', makePointer(cx - 50, cy + 20, { buttons: 0 }));
    expect(engine.doc.state$.get().nodes.find((n) => n.id === 's1')?.rotationDeg).not.toBe(0);

    // 4. Alt-duplicate drag
    const countBeforeAlt = engine.doc.state$.get().nodes.length;
    engine.commands.execute('gestures.pointerDown', makePointer(120, 100, { altKey: true }));
    engine.commands.execute('gestures.pointerMove', makePointer(160, 100, { altKey: true }));
    engine.commands.execute('gestures.pointerUp', makePointer(160, 100, { buttons: 0 }));
    expect(engine.doc.state$.get().nodes.length).toBe(countBeforeAlt + 1);

    // 5. Two-finger touch pinch & 500ms stagger restore
    const targetBeforePinch = engine.doc.state$.get().nodes.find((n) => n.id === 'p1')!;
    engine.doc.setSelection(['p1']);
    const tcx = targetBeforePinch.x + targetBeforePinch.width / 2;
    const tcy = targetBeforePinch.y + targetBeforePinch.height / 2;
    engine.commands.execute(
      'gestures.pointerDown',
      makePointer(tcx - 20, tcy, { pointerId: 10, pointerType: 'touch' }),
    );
    engine.commands.execute(
      'gestures.pointerDown',
      makePointer(tcx + 20, tcy, { pointerId: 11, pointerType: 'touch' }),
    );
    engine.commands.execute(
      'gestures.pointerMove',
      makePointer(tcx + 40, tcy, { pointerId: 11, pointerType: 'touch' }),
    );
    const pinched = engine.doc.state$.get().nodes.find((n) => n.id === 'p1')!;
    expect(pinched.width).toBeGreaterThan(targetBeforePinch.width);

    // Lift one finger -> stagger prevents immediate single-finger jump
    const xDuringStagger = pinched.x;
    engine.commands.execute(
      'gestures.pointerUp',
      makePointer(tcx + 40, tcy, { pointerId: 11, pointerType: 'touch', buttons: 0 }),
    );
    engine.commands.execute(
      'gestures.pointerMove',
      makePointer(tcx + 100, tcy, { pointerId: 10, pointerType: 'touch' }),
    );
    expect(engine.doc.state$.get().nodes.find((n) => n.id === 'p1')!.x).toBe(xDuringStagger);

    vi.advanceTimersByTime(500);
    engine.commands.execute(
      'gestures.pointerUp',
      makePointer(tcx + 100, tcy, { pointerId: 10, pointerType: 'touch', buttons: 0 }),
    );

    vi.useRealTimers();
    engine.dispose();
  });
});

describe('penPlugin', () => {
  it('places Bezier anchors, pulls cubic handles, closes on start anchor, and commits PathNode', () => {
    const engine = createPaperEngine([penPlugin()]);
    engine.commands.execute('pen.setMode', 'pen.bezier');
    const mode = engine.interaction.getMode('pen.bezier')!;

    // Anchor 1
    mode.onPointerDown?.(makePointer(100, 100));
    mode.onPointerUp?.(makePointer(100, 100, { buttons: 0 }));

    // Anchor 2 with handle drag
    mode.onPointerDown?.(makePointer(200, 100));
    mode.onPointerMove?.(makePointer(230, 140));
    mode.onPointerUp?.(makePointer(230, 140, { buttons: 0 }));

    // Anchor 3
    mode.onPointerDown?.(makePointer(150, 200));
    mode.onPointerUp?.(makePointer(150, 200, { buttons: 0 }));

    // Close on Anchor 1
    mode.onPointerDown?.(makePointer(101, 101));
    mode.onPointerUp?.(makePointer(101, 101, { buttons: 0 }));

    const nodes = engine.doc.state$.get().nodes;
    expect(nodes).toHaveLength(1);
    const path = nodes[0] as PathNode;
    expect(path.kind).toBe('path');
    expect(path.closed).toBe(true);
    expect(path.commands.some((c) => c.kind === 'C')).toBe(true);
    expect(path.viewBox.width).toBeGreaterThan(0);
    engine.dispose();
  });

  it('captures freehand strokes incrementally and fits cubic Beziers in one undo step', () => {
    const engine = createPaperEngine([penPlugin()]);
    engine.commands.execute('pen.setMode', 'pen.freehand');
    const mode = engine.interaction.getMode('pen.freehand')!;

    mode.onPointerDown?.(makePointer(10, 10));
    for (let i = 1; i <= 25; i++) {
      const t = (i / 25) * Math.PI;
      mode.onPointerMove?.(makePointer(10 + i * 8, 10 + Math.sin(t) * 60));
    }
    mode.onPointerUp?.(makePointer(210, 10, { buttons: 0 }));

    const nodes = engine.doc.state$.get().nodes;
    expect(nodes).toHaveLength(1);
    const path = nodes[0] as PathNode;
    expect(path.kind).toBe('path');
    expect(path.viewBox.width).toBeGreaterThan(0);
    expect(path.viewBox.height).toBeGreaterThan(0);
    expect(path.commands.some((c) => c.kind === 'C')).toBe(true);

    expect(engine.doc.undo()).toBe(true);
    expect(engine.doc.state$.get().nodes).toHaveLength(0);
    engine.dispose();
  });
});

describe('shapesPlugin, transformPlugin, and cropPlugin', () => {
  it('draws shapes with Shift constraint, mutates transforms/DPI, and sets crop + homography', () => {
    const engine = createPaperEngine(
      [shapesPlugin(), transformPlugin(), cropPlugin()],
      {
        document: {
          initialPages: [createDefaultPageSurface({ id: 'p1', width: 1000, height: 1000, margin: 50 })],
        },
      },
    );

    // Interactive draw with Shift lock
    engine.commands.execute('shapes.setDrawShape', 'rect');
    const drawMode = engine.interaction.getMode('shapes.draw')!;
    drawMode.onPointerDown?.(makePointer(50, 50));
    drawMode.onPointerMove?.(makePointer(200, 120, { shiftKey: true }));
    drawMode.onPointerUp?.(makePointer(200, 120, { buttons: 0, shiftKey: true }));

    const created = engine.doc.state$.get().nodes[0] as ShapeNode;
    expect(created.kind).toBe('shape');
    expect(created.width).toBe(150);
    expect(created.height).toBe(150);

    // transformPlugin
    engine.commands.execute('node.setFill', created.id, { kind: 'solid', color: '#ef4444' });
    engine.commands.execute('node.setStroke', created.id, { color: '#111827', width: 6 });
    engine.commands.execute('node.setOpacity', created.id, 0.5);
    engine.commands.execute('node.setBlendMode', created.id, 'multiply');
    const updatedShape = engine.doc.state$.get().nodes[0] as ShapeNode;
    expect(updatedShape.fill?.color).toBe('#ef4444');
    expect(updatedShape.stroke?.width).toBe(6);
    expect(updatedShape.opacity).toBe(0.5);
    expect(updatedShape.blendMode).toBe('multiply');

    engine.commands.execute('page.setDpi', 600);
    expect(engine.doc.state$.get().dpi).toBe(600);

    // cropPlugin
    const imgId = engine.assets.registerImage({ bitmap: { width: 100, height: 100 } });
    const imgNode = createDefaultImageNode(imgId, { id: 'img-1' });
    engine.doc.addNodes([imgNode]);
    engine.assets.release(imgId);

    engine.commands.execute('edit.setCrop', 'img-1', { x: 0.1, y: 0.2, width: 0.5, height: 0.5 });
    engine.commands.execute('edit.warpPerspective', 'img-1', [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.05 },
      { x: 0.95, y: 0.95 },
      { x: 0.05, y: 0.9 },
    ]);
    const warped = engine.doc.state$.get().nodes.find((n) => n.id === 'img-1') as ImageNode;
    expect(warped.crop).toEqual({ x: 0.1, y: 0.2, width: 0.5, height: 0.5 });
    expect(warped.homography).toHaveLength(9);

    engine.dispose();
  });
});
