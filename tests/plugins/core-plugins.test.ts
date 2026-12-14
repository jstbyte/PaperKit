import { describe, expect, it, vi } from 'vitest';
import { createPaperEngine } from '../../src/core/plugins/engine.ts';
import type { PointerInputEvent } from '../../src/core/input/interaction-host.ts';
import {
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultShapeNode,
} from '../../src/core/document/types.ts';
import { surfacePlugin } from '../../src/plugins/surface.ts';
import { historyPlugin } from '../../src/plugins/history.ts';
import { zoomPanPlugin } from '../../src/plugins/zoom-pan.ts';
import { gesturesPlugin } from '../../src/plugins/gestures.ts';
import { snapPlugin } from '../../src/plugins/snap.ts';
import { selectPlugin } from '../../src/plugins/select.ts';
import { alignPlugin } from '../../src/plugins/align.ts';
import { arrangePlugin } from '../../src/plugins/arrange.ts';

describe('core plugins part 1', () => {
  it('surfacePlugin emits primitives for 2 pages in paged mode and [] in infinite mode (Review Focus #5)', () => {
    const engine = createPaperEngine([surfacePlugin()], {
      document: {
        initialPages: [
          createDefaultPageSurface({ id: 'p1', x: 0, y: 0, width: 1000, height: 1400, margin: 50, bleed: 20 }),
          createDefaultPageSurface({ id: 'p2', x: 1100, y: 0, width: 1000, height: 1400, margin: 50 }),
        ],
      },
    });

    const provider = engine.overlays$.get()[0];
    const pagedPrimitives = provider(engine.doc.state$.get(), engine.viewport.matrix, 'before-nodes');
    // p1: shadow + sheet + bleed + margin (4), p2: shadow + sheet + margin (3) = 7
    expect(pagedPrimitives.length).toBe(7);

    engine.doc.setSurfaceMode('infinite');
    const infinitePrimitives = provider(engine.doc.state$.get(), engine.viewport.matrix, 'before-nodes');
    expect(infinitePrimitives).toEqual([]);
    engine.dispose();
  });

  it('historyPlugin executes undo/redo commands and ignores editable keyboard targets', () => {
    const engine = createPaperEngine([historyPlugin()]);
    const rect = createDefaultShapeNode('rect', { id: 'r1', x: 10 });
    engine.doc.addNodes([rect]);
    engine.doc.updateNode('r1', (n) => ({ ...n, x: 50 }));

    expect(
      engine.dispatchKeyDown({
        key: 'z',
        code: 'KeyZ',
        shiftKey: false,
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        targetIsEditable: true,
      }),
    ).toBe(false);
    expect(engine.doc.state$.get().nodes[0].x).toBe(50);

    expect(
      engine.dispatchKeyDown({
        key: 'z',
        code: 'KeyZ',
        shiftKey: false,
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        targetIsEditable: false,
      }),
    ).toBe(true);
    expect(engine.doc.state$.get().nodes[0].x).toBe(10);

    expect(engine.commands.execute('history.redo')).toBe(true);
    expect(engine.doc.state$.get().nodes[0].x).toBe(50);
    engine.dispose();
  });

  it('zoomPanPlugin zooms in/out and fits active page', () => {
    const engine = createPaperEngine([zoomPanPlugin()], {
      document: {
        initialPages: [createDefaultPageSurface({ id: 'p1', width: 1000, height: 1000 })],
      },
    });
    engine.viewport.setViewportSize(500, 500);
    engine.commands.execute('view.fit');
    expect(engine.viewport.zoom).toBeCloseTo((500 - 64) / 1000, 3);

    const beforeZoom = engine.viewport.zoom;
    engine.commands.execute('zoom.in');
    expect(engine.viewport.zoom).toBeGreaterThan(beforeZoom);
    engine.commands.execute('zoom.out');
    expect(engine.viewport.zoom).toBeCloseTo(beforeZoom, 3);
    engine.dispose();
  });

  it('zoomPanPlugin pans & pinch-zooms viewport around live midpoint with 2 touch pointers and supports enableOneFingerPan', () => {
    const makeTouch = (
      pointerId: number,
      x: number,
      y: number,
      buttons = 1,
    ): PointerInputEvent => ({
      pointerId,
      pointerType: 'touch',
      clientX: x,
      clientY: y,
      canvasPt: { x, y },
      button: 0,
      buttons,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
    });

    const engine = createPaperEngine([gesturesPlugin(), zoomPanPlugin()]);
    engine.viewport.setViewportSize(800, 600);
    engine.viewport.setTransform(1, 0, 0);

    // 2 fingers on empty canvas: (100, 100) and (200, 100) -> midpoint (150, 100), dist 100
    const p1Down = makeTouch(1, 100, 100);
    const p2Down = makeTouch(2, 200, 100);
    engine.commands.execute('gestures.pointerDown', p1Down);
    engine.commands.execute('zoomPan.touchPointerDown', p1Down);
    engine.commands.execute('gestures.pointerDown', p2Down);
    engine.commands.execute('zoomPan.touchPointerDown', p2Down);

    // Move apart 2x and translate midpoint to (220, 130): (120, 130) and (320, 130)
    const p1Move = makeTouch(1, 120, 130);
    const p2Move = makeTouch(2, 320, 130);
    engine.commands.execute('gestures.pointerMove', p1Move);
    engine.commands.execute('zoomPan.touchPointerMove', p1Move);
    engine.commands.execute('gestures.pointerMove', p2Move);
    engine.commands.execute('zoomPan.touchPointerMove', p2Move);

    expect(engine.viewport.zoom).toBeCloseTo(2, 4);
    // Canvas point (150, 100) under initial midpoint must map to new screen midpoint (220, 130)
    const mapped = engine.viewport.canvasToScreen({ x: 150, y: 100 });
    expect(mapped.x).toBeCloseTo(220, 3);
    expect(mapped.y).toBeCloseTo(130, 3);
    expect(engine.interaction.marqueeRect$.get()).toBeNull();

    engine.commands.execute('gestures.pointerUp', makeTouch(1, 120, 130, 0));
    engine.commands.execute('zoomPan.touchPointerUp', makeTouch(1, 120, 130, 0));
    engine.commands.execute('gestures.pointerUp', makeTouch(2, 320, 130, 0));
    engine.commands.execute('zoomPan.touchPointerUp', makeTouch(2, 320, 130, 0));
    engine.dispose();

    // enableOneFingerPan: true pans viewport on 1-finger drag
    const panEngine = createPaperEngine([zoomPanPlugin({ enableOneFingerPan: true })]);
    panEngine.viewport.setTransform(1, 0, 0);
    panEngine.commands.execute('zoomPan.touchPointerDown', makeTouch(5, 50, 60));
    panEngine.commands.execute('zoomPan.touchPointerMove', makeTouch(5, 90, 110));
    panEngine.commands.execute('zoomPan.touchPointerUp', makeTouch(5, 90, 110, 0));
    expect(panEngine.viewport.panX).toBe(40);
    expect(panEngine.viewport.panY).toBe(50);
    panEngine.dispose();
  });

  it('snapPlugin snaps dragged bounds to margin and sibling center, emits guides, and clears guides', () => {
    const engine = createPaperEngine([snapPlugin({ thresholdPx: 10 })], {
      document: {
        initialPages: [
          createDefaultPageSurface({ id: 'p1', x: 0, y: 0, width: 1000, height: 1000, margin: 100 }),
        ],
      },
    });
    const sibling = createDefaultShapeNode('rect', {
      id: 'sib',
      x: 400,
      y: 400,
      width: 100,
      height: 100,
    });
    engine.doc.addNodes([sibling]);

    // Near margin left x=100 (at x=104) and sibling centerY=450 (y=403 + h=100 -> cy=453)
    const snap = engine.commands.execute(
      'snap.snapPosition',
      { x: 104, y: 403, width: 100, height: 100 },
      ['moving'],
    );
    expect(snap.dx).toBe(-4);
    expect(snap.dy).toBe(-3);
    expect(snap.guides.length).toBe(2);

    const overlayProvider = engine.overlays$.get()[0];
    expect(overlayProvider(engine.doc.state$.get(), engine.viewport.matrix, 'after-nodes').length).toBe(2);

    engine.commands.execute('snap.clearGuides');
    expect(overlayProvider(engine.doc.state$.get(), engine.viewport.matrix, 'after-nodes')).toEqual([]);

    engine.commands.execute('snap.setEnabled', false);
    expect(engine.commands.execute('snap.getEnabled')).toBe(false);
    expect(
      engine.commands.execute('snap.snapPosition', { x: 104, y: 403, width: 100, height: 100 }),
    ).toEqual({ dx: 0, dy: 0, guides: [] });

    engine.dispose();
  });

  it('selectPlugin selects all, duplicates with CoW refCounts intact, groups/ungroups, and deletes', () => {
    const engine = createPaperEngine([selectPlugin()]);
    const closeSpy = vi.fn();
    const imgId = engine.assets.registerImage({
      bitmap: { width: 10, height: 10, close: closeSpy },
    });
    const n1 = createDefaultImageNode(imgId, { id: 'i1', x: 0, y: 0, width: 50, height: 50 });
    const n2 = createDefaultShapeNode('rect', { id: 'r1', x: 100, y: 0, width: 50, height: 50 });
    engine.doc.addNodes([n1, n2]);
    engine.assets.release(imgId);

    engine.commands.execute('select.all');
    expect(engine.doc.state$.get().selectedIds).toEqual(['i1', 'r1']);

    const dupes = engine.commands.execute('select.duplicate');
    expect(dupes).toHaveLength(2);
    expect(engine.assets.getRefCount(imgId)).toBeGreaterThanOrEqual(2);
    expect(closeSpy).not.toHaveBeenCalled();

    engine.doc.setSelection(['i1', 'r1']);
    const grp = engine.commands.execute('select.group');
    expect(grp).not.toBeNull();
    engine.commands.execute('select.ungroup');
    expect(engine.doc.state$.get().nodes.some((n) => n.kind === 'group')).toBe(false);

    engine.commands.execute('select.all');
    engine.commands.execute('select.delete');
    expect(engine.doc.state$.get().nodes).toHaveLength(0);

    engine.dispose();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('alignPlugin aligns within active page margins and selection bounds in infinite mode, and arrangePlugin packs without overlap', () => {
    const engine = createPaperEngine([alignPlugin(), arrangePlugin()], {
      document: {
        initialPages: [
          createDefaultPageSurface({ id: 'p1', x: 0, y: 0, width: 500, height: 500, margin: 50 }),
        ],
      },
    });
    const r1 = createDefaultShapeNode('rect', { id: 'r1', x: 0, y: 0, width: 100, height: 100 });
    const r2 = createDefaultShapeNode('rect', { id: 'r2', x: 10, y: 10, width: 100, height: 100 });
    engine.doc.addNodes([r1, r2]);

    // Single node align centers within page margins [50..450] -> x=200, y=200
    engine.doc.setSelection(['r1']);
    engine.commands.execute('node.align', 'center');
    const aligned = engine.doc.state$.get().nodes.find((n) => n.id === 'r1')!;
    expect(aligned.x).toBe(200);
    expect(aligned.y).toBe(200);

    // Arrange all nodes into page margin box without overlap
    engine.doc.setSelection(['r1', 'r2']);
    engine.commands.execute('layout.arrange', { alignment: 'left', gap: 20 });
    const [a1, a2] = engine.doc.state$.get().nodes;
    expect(a1.x).toBe(50);
    expect(a1.y).toBe(50);
    expect(a2.x).toBe(170);
    expect(a2.y).toBe(50);

    // Infinite mode multi-node align aligns relative to selection union
    engine.doc.setSurfaceMode('infinite');
    engine.doc.updateNode('r2', (n) => ({ ...n, x: 300, y: 300 }));
    engine.doc.setSelection(['r1', 'r2']);
    engine.commands.execute('node.align', 'left');
    const [i1, i2] = engine.doc.state$.get().nodes;
    expect(i1.x).toBe(i2.x);
    engine.dispose();
  });
});
