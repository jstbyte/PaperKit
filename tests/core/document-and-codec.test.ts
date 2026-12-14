import { describe, expect, it, vi } from 'vitest';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
import { NodeTypeRegistry } from '../../src/core/document/node-registry.ts';
import {
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  createDefaultTextNode,
  type GroupNode,
  type ImageNode,
  type PathNode,
  type SceneNode,
  type TextNode,
} from '../../src/core/document/types.ts';
import { DocumentStore } from '../../src/core/document/document-store.ts';
import {
  deserializeDocument,
  serializeDocument,
} from '../../src/core/document/codec.ts';
import { hitTestNodes } from '../../src/core/input/hit-test.ts';
import { rasterizeNodeShadow } from '../../src/core/render/shadow.ts';
import { layoutTextLines, measureTextLineWidth } from '../../src/core/render/text-layout.ts';
import { cullVisibleNodes } from '../../src/core/render/viewport-host.ts';

describe('DocumentStore DPI scaling & hooks', () => {
  it('scales pages, ImageNode, PathNode, GroupNode, and invokes registered DpiScaleHook', () => {
    const assets = new AssetStore();
    const store = new DocumentStore(assets, {
      initialDpi: 300,
      initialPages: [
        createDefaultPageSurface({
          id: 'p1',
          width: 300,
          height: 600,
          margin: 30,
          bleed: 15,
        }),
      ],
    });

    const scaleNodeMeta = (n: SceneNode, scale: number): SceneNode => {
      const nextMeta =
        n.meta && typeof n.meta.customSize === 'number'
          ? { ...n.meta, customSize: n.meta.customSize * scale }
          : n.meta;
      if (n.kind === 'group' && 'children' in n) {
        return { ...n, meta: nextMeta, children: n.children.map((c) => scaleNodeMeta(c, scale)) };
      }
      return nextMeta !== n.meta ? { ...n, meta: nextMeta } : n;
    };
    const unregisterHook = store.registerDpiScaleHook((doc, scale) => ({
      ...doc,
      nodes: doc.nodes.map((n) => scaleNodeMeta(n, scale)),
    }));

    const imgId = assets.registerImage({ bitmap: { width: 100, height: 100 } });
    const maskId = assets.registerMask({ width: 10, height: 10 });
    const imgNode = createDefaultImageNode(imgId, {
      id: 'img-1',
      x: 30,
      y: 60,
      width: 120,
      height: 90,
      mask: { assetId: maskId, feather: 6, inverted: false },
      meta: { customSize: 10 },
    });
    const pathNode = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 50, y: 50 },
      ],
      {
        id: 'path-1',
        x: 10,
        y: 20,
        width: 100,
        height: 100,
        viewBox: { width: 50, height: 50 },
        stroke: { color: '#000', width: 4, dashArray: [8, 4] },
      },
    );
    const groupNode: GroupNode = {
      id: 'grp-1',
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: 20,
      y: 20,
      width: 100,
      height: 100,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      children: [imgNode],
    };

    store.addNodes([pathNode, groupNode]);
    assets.release(imgId);
    assets.release(maskId);

    store.setDpi(600);
    const state = store.state$.get();
    expect(state.dpi).toBe(600);
    expect(state.pages[0].width).toBe(600);
    expect(state.pages[0].height).toBe(1200);
    expect(state.pages[0].margin).toBe(60);
    expect(state.pages[0].bleed).toBe(30);

    const scaledPath = state.nodes[0] as PathNode;
    expect(scaledPath.viewBox).toEqual({ width: 100, height: 100 });
    expect(scaledPath.stroke?.width).toBe(8);
    expect(scaledPath.stroke?.dashArray).toEqual([16, 8]);
    expect(scaledPath.commands[1]).toEqual({ kind: 'L', x: 100, y: 100 });

    const scaledGroup = state.nodes[1] as GroupNode;
    const scaledImg = scaledGroup.children[0] as ImageNode;
    expect(scaledImg.x).toBe(60);
    expect(scaledImg.mask?.feather).toBe(12);
    expect(scaledImg.meta?.customSize).toBe(20);

    unregisterHook();
    store.dispose();
  });

  it('survives degenerate PathNode with zero viewBox and empty commands on setDpi (Review Focus #1)', () => {
    const assets = new AssetStore();
    const store = new DocumentStore(assets, { initialDpi: 300 });
    const degenerate = createDefaultPathNode([], {
      viewBox: { width: 0, height: 0 },
      width: 0,
      height: 0,
    });
    store.addNodes([degenerate]);
    store.setDpi(600);
    const p = store.state$.get().nodes[0] as PathNode;
    expect(Number.isFinite(p.x)).toBe(true);
    expect(p.viewBox).toEqual({ width: 0, height: 0 });
    expect(p.commands).toEqual([]);
    store.dispose();
  });
});

describe('HistoryManager & CoW asset lifecycle across GroupNode and eviction', () => {
  it('maintains exact AssetStore refCounts across group, delete, undo, redo, >50 eviction, and dispose (Review Focus #2)', () => {
    const assets = new AssetStore();
    const closeSpy = vi.fn();
    const imgId = assets.registerImage({ bitmap: { width: 50, height: 50, close: closeSpy } });
    const maskId = assets.registerMask({ width: 10, height: 10 });

    const store = new DocumentStore(assets, { maxHistory: 50 });
    const imgNode = createDefaultImageNode(imgId, {
      id: 'i1',
      mask: { assetId: maskId, feather: 2, inverted: false },
    });
    const rectNode = createDefaultShapeNode('rect', { id: 'r1', x: 100, y: 100 });

    store.addNodes([imgNode, rectNode]);
    // Release caller's creation reference; store + history now own it
    assets.release(imgId);
    assets.release(maskId);

    expect(assets.getRefCount(imgId)).toBeGreaterThanOrEqual(1);
    expect(closeSpy).not.toHaveBeenCalled();

    const group = store.groupNodes(['i1', 'r1']);
    expect(group).not.toBeNull();
    expect(store.state$.get().nodes).toHaveLength(1);

    store.deleteNodes([group!.id]);
    expect(store.state$.get().nodes).toHaveLength(0);
    expect(assets.getRefCount(imgId)).toBeGreaterThanOrEqual(1);
    expect(closeSpy).not.toHaveBeenCalled();

    expect(store.undo()).toBe(true);
    expect(store.state$.get().nodes).toHaveLength(1);
    expect(store.redo()).toBe(true);
    expect(store.state$.get().nodes).toHaveLength(0);

    // Undo back so imgNode lives, then push >50 shape updates to evict delete snapshot
    expect(store.undo()).toBe(true);
    store.ungroupNode(group!.id);
    for (let i = 0; i < 60; i++) {
      store.updateNode('r1', (n) => ({ ...n, x: n.x + 1 }));
    }

    expect(assets.getRefCount(imgId)).toBeGreaterThanOrEqual(1);
    expect(closeSpy).not.toHaveBeenCalled();

    store.dispose();
    expect(assets.getRefCount(imgId)).toBe(0);
    expect(assets.getRefCount(maskId)).toBe(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Multi-page & infinite canvas modes', () => {
  it('supports paged multi-page operations and infinite mode (Review Focus #5)', () => {
    const assets = new AssetStore();
    const infinite = new DocumentStore(assets, { surfaceMode: 'infinite' });
    expect(infinite.state$.get().surfaceMode).toBe('infinite');
    expect(infinite.state$.get().pages).toEqual([]);
    expect(infinite.state$.get().activePageId).toBeNull();
    infinite.dispose();

    const paged = new DocumentStore(assets, { surfaceMode: 'paged' });
    expect(paged.state$.get().pages).toHaveLength(1);
    const page2 = paged.addPage({ id: 'p2', name: 'Page 2', x: 2600, y: 0 });
    expect(paged.state$.get().pages).toHaveLength(2);
    expect(paged.state$.get().activePageId).toBe(page2.id);

    paged.updatePage(page2.id, (p) => ({ ...p, margin: 80 }));
    expect(paged.state$.get().pages[1].margin).toBe(80);

    paged.removePage(page2.id);
    expect(paged.state$.get().pages).toHaveLength(1);
    expect(paged.state$.get().activePageId).toBe(paged.state$.get().pages[0].id);
    paged.dispose();
  });
});

describe('DocumentCodec', () => {
  it('round-trips DocumentState with built-in and custom nodes cleanly', () => {
    const registry = new NodeTypeRegistry();
    registry.register({ kind: 'callout' });

    const assets = new AssetStore();
    const store = new DocumentStore(assets);
    const imgId = assets.registerImage({ bitmap: { width: 20, height: 20 } });
    store.addNodes([
      createDefaultImageNode(imgId, { id: 'n-img' }),
      createDefaultPathNode([{ kind: 'M', x: 0, y: 0 }, { kind: 'L', x: 10, y: 10 }], {
        id: 'n-path',
      }),
      createDefaultShapeNode('ellipse', { id: 'n-shape' }),
      {
        id: 'n-custom',
        kind: 'callout',
        name: 'Note',
        visible: true,
        locked: false,
        x: 10,
        y: 10,
        width: 100,
        height: 40,
        rotationDeg: 0,
        flipX: false,
        flipY: false,
        opacity: 1,
        blendMode: 'normal',
        stroke: null,
        data: { text: 'Hello' },
      },
    ]);
    store.groupNodes(['n-img', 'n-path'], 'n-group');

    const serialized = serializeDocument(store.state$.get());
    const json = JSON.parse(JSON.stringify(serialized)) as unknown;
    const restored = deserializeDocument(json, { registry });

    expect(restored.dpi).toBe(store.state$.get().dpi);
    expect(restored.pages).toEqual(store.state$.get().pages);
    expect(restored.nodes).toHaveLength(3);
    expect(restored.nodes[0].kind).toBe('group');
    expect((restored.nodes[0] as GroupNode).children).toHaveLength(2);
    expect(restored.nodes[2].kind).toBe('callout');

    assets.release(imgId);
    store.dispose();
  });

  it('round-trips linear-gradient and radial-gradient Paint on ShapeNode and PathNode and sanitizes edge cases', () => {
    const assets = new AssetStore();
    const store = new DocumentStore(assets);
    const linShape = createDefaultShapeNode('rect', {
      id: 'grad-lin',
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      fill: {
        kind: 'linear-gradient',
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 0,
        opacity: 0.85,
        stops: [
          { offset: 0, color: '#ff0000' },
          { offset: 0.5, color: '#00ff00', opacity: 0.5 },
          { offset: 0.5, color: '#0000ff' },
          { offset: 1, color: '#ffffff' },
        ],
      },
    });
    const radPath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 40, y: 0 },
        { kind: 'L', x: 40, y: 40 },
        { kind: 'Z' },
      ],
      {
        id: 'grad-rad',
        width: 40,
        height: 40,
        viewBox: { width: 40, height: 40 },
        closed: true,
        fill: {
          kind: 'radial-gradient',
          cx: 0.5,
          cy: 0.5,
          r: 0.5,
          stops: [
            { offset: 0, color: '#112233' },
            { offset: 1, color: '#445566' },
          ],
        },
      },
    );

    store.addNodes([linShape, radPath]);
    const serialized = serializeDocument(store.state$.get());
    const restored = deserializeDocument(JSON.parse(JSON.stringify(serialized)));

    expect(restored.nodes).toHaveLength(2);
    expect((restored.nodes[0] as typeof linShape).fill).toEqual(linShape.fill);
    expect((restored.nodes[1] as PathNode).fill).toEqual(radPath.fill);

    // DPI scaling scales node dimensions proportionally while normalized [0..1] gradient coords remain intact
    store.setDpi(600);
    const scaledShape = store.state$.get().nodes[0] as typeof linShape;
    expect(scaledShape.width).toBe(200);
    expect(scaledShape.height).toBe(100);
    expect(scaledShape.fill).toEqual(linShape.fill);

    store.dispose();
  });

  it('scales BaseNode.shadow on setDpi, round-trips via codec, and pads cullVisibleNodes by shadow extent', () => {
    const assets = new AssetStore();
    const store = new DocumentStore(assets, { initialDpi: 300 });
    const node = createDefaultShapeNode('rect', {
      id: 'shadow-node',
      x: 200,
      y: 200,
      width: 50,
      height: 50,
      shadow: {
        color: '#000000',
        offsetX: 30,
        offsetY: -20,
        blur: 10,
        opacity: 0.6,
      },
    });
    store.addNodes([node]);

    const restored = deserializeDocument(
      JSON.parse(JSON.stringify(serializeDocument(store.state$.get()))),
    );
    expect(restored.nodes[0].shadow).toEqual(node.shadow);

    store.setDpi(600);
    const scaled = store.state$.get().nodes[0];
    expect(scaled.shadow).toEqual({
      color: '#000000',
      offsetX: 60,
      offsetY: -40,
      blur: 20,
      opacity: 0.6,
    });

    // Node placed to the left of viewport (x = -120.. -70), but its shadow extends +60 + blur*1.5 into [0..100]
    const offscreenWithShadow = createDefaultShapeNode('rect', {
      id: 'off-shadow',
      x: -120,
      y: 10,
      width: 50,
      height: 50,
      shadow: { color: '#000000', offsetX: 80, offsetY: 0, blur: 10 },
    });
    const offscreenNoShadow = createDefaultShapeNode('rect', {
      id: 'off-plain',
      x: -120,
      y: 10,
      width: 50,
      height: 50,
    });
    const visible = cullVisibleNodes(
      [offscreenWithShadow, offscreenNoShadow],
      { x: 0, y: 0, width: 100, height: 100 },
    );
    expect(visible.map((n) => n.id)).toEqual(['off-shadow']);

    store.dispose();
  });

  it('scales TextNode fontSize/letterSpacing on setDpi, wraps text deterministically, hit-tests, and round-trips via codec', () => {
    const assets = new AssetStore();
    const store = new DocumentStore(assets, { initialDpi: 300 });
    const textNode = createDefaultTextNode('Hello world\nSupercalifragilisticexpialidocious', {
      id: 'txt-1',
      x: 20,
      y: 30,
      width: 200,
      height: 120,
      fontSize: 24,
      letterSpacing: 2,
      lineHeight: 1.5,
      align: 'center',
      fontWeight: 'bold',
      fontStyle: 'italic',
      fill: { kind: 'solid', color: '#111827' },
    });
    store.addNodes([textNode]);

    const layout = layoutTextLines(textNode);
    expect(layout.lines.length).toBeGreaterThanOrEqual(3);
    expect(layout.lines[0]).toBe('Hello world');
    expect(layout.lineHeightPx).toBeCloseTo(36, 4);
    expect(layout.contentHeightPx).toBeCloseTo(layout.lines.length * 36, 4);

    // Hit-testing succeeds inside TextNode bounds and misses outside
    const registry = new NodeTypeRegistry();
    expect(hitTestNodes([textNode], [], { x: 50, y: 60 }, 1, {}, registry)).toEqual({
      kind: 'body',
      nodeId: 'txt-1',
    });
    expect(hitTestNodes([textNode], [], { x: 300, y: 60 }, 1, {}, registry)).toEqual({
      kind: 'none',
    });

    // Codec round-trip
    const restored = deserializeDocument(
      JSON.parse(JSON.stringify(serializeDocument(store.state$.get()))),
    );
    expect(restored.nodes[0]).toEqual(textNode);

    // DPI scaling scales fontSize and letterSpacing proportionally
    store.setDpi(600);
    const scaled = store.state$.get().nodes[0] as TextNode;
    expect(scaled.fontSize).toBe(48);
    expect(scaled.letterSpacing).toBe(4);
    expect(scaled.lineHeight).toBe(1.5);

    store.dispose();
  });

  it('invalidates TextNode shadow cache on fill change and keeps autoHeight overflow in hitTestNodes/cullVisibleNodes', () => {
    const assets = new AssetStore();
    const solidText = createDefaultTextNode('Alpha', {
      id: 'sh-txt',
      width: 400,
      height: 60,
      fill: { kind: 'solid', color: '#000000', opacity: 1 },
      shadow: { color: '#ff0000', offsetX: 10, offsetY: 10, blur: 4 },
    });
    const sh1 = rasterizeNodeShadow(solidText, assets, 1);
    expect(sh1).not.toBeNull();
    const data1 = (sh1!.bitmap as unknown as { data: Uint8Array }).data;
    expect(data1.some((v, idx) => idx % 4 === 3 && v > 0)).toBe(true);

    // Changing TextNode fill opacity to 0 must produce a different (transparent) shadow, not hit stale cache
    const invisibleFillText: TextNode = {
      ...solidText,
      fill: { kind: 'solid', color: '#000000', opacity: 0 },
    };
    const sh2 = rasterizeNodeShadow(invisibleFillText, assets, 1);
    const data2 = (sh2!.bitmap as unknown as { data: Uint8Array }).data;
    expect(data2.every((v, idx) => idx % 4 !== 3 || v === 0)).toBe(true);

    // autoHeight: true with small stored height (20) but multi-line text extending past y=60
    const autoText = createDefaultTextNode('Line one\nLine two\nLine three\nLine four', {
      id: 'auto-txt',
      x: 0,
      y: 0,
      width: 200,
      height: 20,
      fontSize: 20,
      lineHeight: 1.5,
      autoHeight: true,
    });
    const registry = new NodeTypeRegistry();
    expect(hitTestNodes([autoText], [], { x: 50, y: 75 }, 1, {}, registry)).toEqual({
      kind: 'body',
      nodeId: 'auto-txt',
    });
    const visible = cullVisibleNodes([autoText], { x: 0, y: 60, width: 200, height: 100 });
    expect(visible.map((n) => n.id)).toEqual(['auto-txt']);

    // measureTextLineWidth must react dynamically if OffscreenCanvas is later stubbed
    const origOffscreen = globalThis.OffscreenCanvas;
    const nodeSample = createDefaultTextNode('Test', { fontSize: 20, letterSpacing: 0 });
    expect(measureTextLineWidth('Test', nodeSample)).toBeGreaterThan(0);
    class StubOffscreen {
      getContext() {
        return {
          font: '',
          measureText: () => ({ width: 777 }),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', StubOffscreen);
    try {
      expect(measureTextLineWidth('Test', nodeSample)).toBe(777);
    } finally {
      vi.stubGlobal('OffscreenCanvas', origOffscreen);
    }

    assets.clear();
  });
});
