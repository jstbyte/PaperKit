import { describe, expect, it, vi } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import {
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  type CustomNode,
  type ImageNode,
  type PathNode,
  type ShapeNode,
} from '../../src/core/document/types.ts';
import type { DropTarget, NodeDropPayload, PointerInputEvent } from '../../src/core/input/interaction-host.ts';
import {
  cropPlugin,
  gesturesPlugin,
  penPlugin,
  shapesPlugin,
  snapPlugin,
  textPlugin,
  transformPlugin,
  zoomPanPlugin,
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

  it('dispatches dropNodeAt on drag completion and respects per-node transform capability policies', () => {
    const engine = createPaperEngine([gesturesPlugin()]);
    interface FixedBox extends CustomNode {
      readonly kind: 'fixed-box';
    }
    engine.nodes.register<FixedBox>({
      kind: 'fixed-box',
      getCapabilities: () => ({
        canDrag: true,
        canResize: false,
        canRotate: false,
        canPinch: false,
      }),
    });

    const fixed: FixedBox = {
      id: 'fb-1',
      kind: 'fixed-box',
      name: 'Fixed',
      visible: true,
      locked: false,
      x: 20,
      y: 20,
      width: 80,
      height: 80,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      data: {},
    };
    engine.doc.addNodes([fixed], false);

    const moves: Array<{ nodeIds: readonly string[]; x: number; y: number }> = [];
    const drops: Array<{ payload: NodeDropPayload; x: number; y: number }> = [];
    let leaves = 0;

    const target: DropTarget = {
      id: 'zone',
      hitTest: (pt) => pt.x >= 100 && pt.x <= 300 && pt.y >= 100 && pt.y <= 300,
      onDragMove: (_bounds, info) => {
        if (info) moves.push({ nodeIds: info.nodeIds, x: info.canvasPt.x, y: info.canvasPt.y });
      },
      onDragLeave: () => {
        leaves += 1;
      },
      handleDrop: (payload, pt) => {
        drops.push({ payload: payload as NodeDropPayload, x: pt.x, y: pt.y });
        return true;
      },
    };
    engine.interaction.registerDropTarget(target);

    // Drag works and dispatches dropNodeAt on pointerUp using pointerUp canvasPt
    engine.commands.execute('gestures.pointerDown', makePointer(50, 50));
    engine.commands.execute('gestures.pointerMove', makePointer(160, 140));
    engine.commands.execute('gestures.pointerUp', makePointer(165, 145, { buttons: 0 }));

    expect(moves.length).toBeGreaterThan(0);
    expect(moves[0].nodeIds).toEqual(['fb-1']);
    expect(drops).toHaveLength(1);
    expect(drops[0].payload.kind).toBe('nodes');
    expect(drops[0].payload.nodeIds).toEqual(['fb-1']);
    expect(drops[0].x).toBe(165);
    expect(drops[0].y).toBe(145);
    expect(leaves).toBeGreaterThanOrEqual(1);

    // Resize handle attempt on fixed-box must NOT resize it (drags or leaves size 80x80)
    const afterDrag = engine.doc.state$.get().nodes[0];
    engine.doc.setSelection(['fb-1']);
    engine.commands.execute(
      'gestures.pointerDown',
      makePointer(afterDrag.x + afterDrag.width, afterDrag.y + afterDrag.height),
    );
    engine.commands.execute(
      'gestures.pointerMove',
      makePointer(afterDrag.x + afterDrag.width + 40, afterDrag.y + afterDrag.height + 40),
    );
    engine.commands.execute(
      'gestures.pointerUp',
      makePointer(afterDrag.x + afterDrag.width + 40, afterDrag.y + afterDrag.height + 40, {
        buttons: 0,
      }),
    );
    const afterHandleAttempt = engine.doc.state$.get().nodes[0];
    expect(afterHandleAttempt.width).toBe(80);
    expect(afterHandleAttempt.height).toBe(80);

    // 2-finger pinch on fixed-box must NOT scale or rotate it
    const cx = afterHandleAttempt.x + 40;
    const cy = afterHandleAttempt.y + 40;
    engine.commands.execute(
      'gestures.pointerDown',
      makePointer(cx - 10, cy, { pointerId: 20, pointerType: 'touch' }),
    );
    engine.commands.execute(
      'gestures.pointerDown',
      makePointer(cx + 10, cy, { pointerId: 21, pointerType: 'touch' }),
    );
    engine.commands.execute(
      'gestures.pointerMove',
      makePointer(cx + 50, cy + 20, { pointerId: 21, pointerType: 'touch' }),
    );
    engine.commands.execute(
      'gestures.pointerUp',
      makePointer(cx + 50, cy + 20, { pointerId: 21, pointerType: 'touch', buttons: 0 }),
    );
    engine.commands.execute(
      'gestures.pointerUp',
      makePointer(cx - 10, cy, { pointerId: 20, pointerType: 'touch', buttons: 0 }),
    );
    const afterPinchAttempt = engine.doc.state$.get().nodes[0];
    expect(afterPinchAttempt.width).toBe(80);
    expect(afterPinchAttempt.rotationDeg).toBe(0);

    engine.dispose();
  });

  it('arbitrates 2-finger pinch between gesturesPlugin (node pinch) and zoomPanPlugin (viewport pinch + stagger)', () => {
    vi.useFakeTimers();
    const engine = createPaperEngine([
      zoomPanPlugin(),
      gesturesPlugin({ staggerMs: 500 }),
    ]);
    engine.viewport.setViewportSize(800, 600);
    engine.viewport.setTransform(1, 0, 0);

    const rect = createDefaultShapeNode('rect', {
      id: 'r-pinch',
      x: 100,
      y: 100,
      width: 100,
      height: 100,
    });
    engine.doc.addNodes([rect], false);
    engine.doc.setSelection(['r-pinch']);

    // 1. With node selected, gesturesPlugin owns 2-finger pinch and viewport zoom stays at 1
    const n1Down = makePointer(120, 150, { pointerId: 1, pointerType: 'touch' });
    const n2Down = makePointer(180, 150, { pointerId: 2, pointerType: 'touch' });
    engine.commands.execute('zoomPan.touchPointerDown', n1Down);
    engine.commands.execute('gestures.pointerDown', n1Down);
    engine.commands.execute('zoomPan.touchPointerDown', n2Down);
    engine.commands.execute('gestures.pointerDown', n2Down);

    const n2Move = makePointer(240, 150, { pointerId: 2, pointerType: 'touch' });
    engine.commands.execute('zoomPan.touchPointerMove', n2Move);
    engine.commands.execute('gestures.pointerMove', n2Move);

    expect(engine.viewport.zoom).toBe(1);
    expect(engine.doc.state$.get().nodes[0].width).toBeGreaterThan(100);

    const n2Up = makePointer(240, 150, { pointerId: 2, pointerType: 'touch', buttons: 0 });
    const n1Up = makePointer(120, 150, { pointerId: 1, pointerType: 'touch', buttons: 0 });
    engine.commands.execute('zoomPan.touchPointerUp', n2Up);
    engine.commands.execute('gestures.pointerUp', n2Up);
    engine.commands.execute('zoomPan.touchPointerUp', n1Up);
    engine.commands.execute('gestures.pointerUp', n1Up);

    // 2. On empty canvas (no selection, nothing under midpoint), viewport pinches cleanly and 500ms stagger prevents marquee on lift
    engine.doc.setSelection([]);
    const e1Down = makePointer(400, 300, { pointerId: 3, pointerType: 'touch' });
    const e2Down = makePointer(500, 300, { pointerId: 4, pointerType: 'touch' });
    engine.commands.execute('gestures.pointerDown', e1Down);
    engine.commands.execute('zoomPan.touchPointerDown', e1Down);
    engine.commands.execute('gestures.pointerDown', e2Down);
    engine.commands.execute('zoomPan.touchPointerDown', e2Down);
    expect(engine.interaction.marqueeRect$.get()).toBeNull();

    const e2Move = makePointer(600, 300, { pointerId: 4, pointerType: 'touch' });
    engine.commands.execute('gestures.pointerMove', e2Move);
    engine.commands.execute('zoomPan.touchPointerMove', e2Move);
    expect(engine.viewport.zoom).toBeCloseTo(2, 4);

    // Lift finger 4, move finger 3 within stagger window -> must not start marquee or drag
    const e2Up = makePointer(600, 300, { pointerId: 4, pointerType: 'touch', buttons: 0 });
    engine.commands.execute('gestures.pointerUp', e2Up);
    engine.commands.execute('zoomPan.touchPointerUp', e2Up);
    const e1StaggerMove = makePointer(450, 350, { pointerId: 3, pointerType: 'touch' });
    engine.commands.execute('gestures.pointerMove', e1StaggerMove);
    engine.commands.execute('zoomPan.touchPointerMove', e1StaggerMove);
    expect(engine.interaction.marqueeRect$.get()).toBeNull();

    vi.advanceTimersByTime(500);
    const e1Up = makePointer(450, 350, { pointerId: 3, pointerType: 'touch', buttons: 0 });
    engine.commands.execute('gestures.pointerUp', e1Up);
    engine.commands.execute('zoomPan.touchPointerUp', e1Up);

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
    expect(updatedShape.fill).toEqual({ kind: 'solid', color: '#ef4444' });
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

    // Out-of-bounds crop (extending beyond [0..1]) must be preserved rather than clamped to [0..1]
    engine.commands.execute('edit.setCrop', 'img-1', { x: -0.25, y: -0.1, width: 1.5, height: 1.25 });
    const oob = engine.doc.state$.get().nodes.find((n) => n.id === 'img-1') as ImageNode;
    expect(oob.crop).toEqual({ x: -0.25, y: -0.1, width: 1.5, height: 1.25 });

    engine.dispose();
  });

  it('textPlugin creates TextNode, edits text and styles, and supports node.setFill', () => {
    const engine = createPaperEngine([textPlugin(), transformPlugin()]);
    const txt = engine.commands.execute('text.create', {
      text: 'Initial Copy',
      x: 25,
      y: 40,
      width: 220,
      fontSize: 32,
      align: 'right',
    });
    expect(txt.kind).toBe('text');
    expect(txt.text).toBe('Initial Copy');
    expect(txt.align).toBe('right');

    engine.commands.execute('text.setText', txt.id, 'Updated Copy');
    engine.commands.execute('text.setStyle', txt.id, {
      fontWeight: 'bold',
      fontStyle: 'italic',
      fontSize: 40,
      letterSpacing: 3,
      align: 'center',
    });
    engine.commands.execute('node.setFill', txt.id, { kind: 'solid', color: '#dc2626' });

    const updated = engine.doc.state$.get().nodes[0];
    if (updated.kind !== 'text' || !('fontSize' in updated)) {
      throw new Error('expected TextNode');
    }
    expect(updated.text).toBe('Updated Copy');
    expect(updated.fontWeight).toBe('bold');
    expect(updated.fontStyle).toBe('italic');
    expect(updated.fontSize).toBe(40);
    expect(updated.letterSpacing).toBe(3);
    expect(updated.align).toBe('center');
    expect(updated.fill).toEqual({ kind: 'solid', color: '#dc2626' });

    engine.dispose();
  });
});
