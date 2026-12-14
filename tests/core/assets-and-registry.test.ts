import { describe, expect, it, vi } from 'vitest';
import { Observable, batch } from '../../src/core/observable.ts';
import { AssetStore, selectPreviewBitmap } from '../../src/core/assets/asset-store.ts';
import {
  generateImageMipmaps,
  registerImageWithMipmaps,
} from '../../src/core/assets/mipmap-generator.ts';
import { featherMaskAlpha, featherMaskRgba } from '../../src/core/render/mask-feather.ts';
import {
  createDefaultImageNode,
  createDefaultPathNode,
  createDefaultShapeNode,
  shapeNodeToPathCommands,
  type CustomNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import { NodeTypeRegistry } from '../../src/core/document/node-registry.ts';
import { computePathBounds } from '../../src/utils/path.ts';

describe('Observable & batch', () => {
  it('coalesces nested batch notifications and emits latest value once', () => {
    const a$ = new Observable(1);
    const b$ = new Observable('x');
    const seenA: number[] = [];
    const seenB: string[] = [];

    a$.subscribe((v) => seenA.push(v));
    b$.subscribe((v) => seenB.push(v));

    batch(() => {
      a$.set(2);
      batch(() => {
        a$.set(3);
        b$.set('y');
      });
      a$.set(4);
      expect(seenA).toEqual([]);
      expect(seenB).toEqual([]);
    });

    expect(seenA).toEqual([4]);
    expect(seenB).toEqual(['y']);
  });
});

describe('AssetStore CoW ref-counting', () => {
  it('registers, acquires, forks masks independently, and closes bitmaps at refCount 0', () => {
    const store = new AssetStore();
    const closeSpy = vi.fn();
    const imgId = store.registerImage({
      bitmap: { width: 100, height: 80, close: closeSpy },
      name: 'photo.png',
    });
    expect(store.getRefCount(imgId)).toBe(1);
    store.acquire(imgId);
    expect(store.getRefCount(imgId)).toBe(2);
    store.release(imgId);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(store.getRefCount(imgId)).toBe(1);
    store.release(imgId);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(store.getImage(imgId)).toBeUndefined();

    const maskId = store.registerMask({
      width: 2,
      height: 2,
      data: new Uint8Array([255, 255, 255, 255]),
    });
    const forkedId = store.forkMask(maskId)!;
    expect(forkedId).not.toBeNull();
    expect(store.getRefCount(forkedId)).toBe(1);
    store.updateMaskPixels(forkedId, (buf) => {
      buf[0] = 0;
    });
    expect(store.getMask(maskId)!.data[0]).toBe(255);
    expect(store.getMask(forkedId)!.data[0]).toBe(0);
  });
});

describe('SceneNode helpers & NodeTypeRegistry', () => {
  it('converts ShapeNode variants to exact PathCommand sequences', () => {
    const rect = createDefaultShapeNode('rect', { width: 100, height: 50, cornerRadius: 10 });
    const rectCmds = shapeNodeToPathCommands(rect);
    expect(computePathBounds(rectCmds)).toEqual({ x: 0, y: 0, width: 100, height: 50 });
    expect(rectCmds.some((c) => c.kind === 'C')).toBe(true);

    const ellipse = createDefaultShapeNode('ellipse', { width: 80, height: 40 });
    const ellipseCmds = shapeNodeToPathCommands(ellipse);
    expect(computePathBounds(ellipseCmds)).toEqual({ x: 0, y: 0, width: 80, height: 40 });
    expect(ellipseCmds.filter((c) => c.kind === 'C')).toHaveLength(4);

    const poly = createDefaultShapeNode('polygon', { width: 100, height: 100, sides: 6 });
    const polyCmds = shapeNodeToPathCommands(poly);
    expect(polyCmds.filter((c) => c.kind === 'L')).toHaveLength(5);

    const line = createDefaultShapeNode('line', { width: 120, height: 60 });
    expect(shapeNodeToPathCommands(line)).toEqual([
      { kind: 'M', x: 0, y: 0 },
      { kind: 'L', x: 120, y: 60 },
    ]);
  });

  it('recursively collects assets inside nested GroupNodes and supports custom node handlers (Review Focus #2)', () => {
    const registry = new NodeTypeRegistry();

    interface BadgeNode extends CustomNode {
      readonly kind: 'badge';
      readonly data: { readonly iconAssetId?: string; readonly radiusPx: number };
    }

    registry.register<BadgeNode>({
      kind: 'badge',
      collectAssetIds: (n) => (n.data.iconAssetId ? [n.data.iconAssetId] : []),
      scaleForDpi: (n, scale) => ({
        ...n,
        data: { ...n.data, radiusPx: n.data.radiusPx * scale },
      }),
      render: (n) => [
        {
          kind: 'path',
          commands: shapeNodeToPathCommands(
            createDefaultShapeNode('ellipse', { width: n.width, height: n.height }),
          ),
          closed: true,
          fillRule: 'nonzero',
          fill: { kind: 'solid', color: '#2563eb' },
          stroke: n.stroke,
        },
      ],
    });

    const img = createDefaultImageNode('img-1', {
      mask: { assetId: 'mask-1', feather: 4, inverted: false },
    });
    const path = createDefaultPathNode([{ kind: 'M', x: 0, y: 0 }, { kind: 'L', x: 10, y: 10 }]);
    const badge: BadgeNode = {
      id: 'badge-1',
      kind: 'badge',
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
      data: { iconAssetId: 'icon-1', radiusPx: 10 },
    };
    const innerGroup: GroupNode = {
      id: 'grp-inner',
      kind: 'group',
      name: 'Inner',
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
      children: [img, badge],
    };
    const outerGroup: GroupNode = {
      ...innerGroup,
      id: 'grp-outer',
      children: [innerGroup, path],
    };

    expect(registry.collectAssetIds(outerGroup).sort()).toEqual(['icon-1', 'img-1', 'mask-1']);
    const scaled = registry.scaleNodeForDpi(badge, 2) as BadgeNode;
    expect(scaled.data.radiusPx).toBe(20);
    expect(registry.get('badge')?.render?.(badge)).toHaveLength(1);
  });

  it('selects smallest sufficient mipmap for preview and feathers masks smoothly', () => {
    const store = new AssetStore();
    const imgId = store.registerImage({
      bitmap: { width: 1000, height: 1000 },
      mipmaps: [
        { width: 500, height: 500 },
        { width: 128, height: 128 },
        { width: 64, height: 64 },
      ],
    });
    const asset = store.getImage(imgId)!;
    expect(selectPreviewBitmap(asset, 40, 40)).toMatchObject({ width: 64, height: 64 });
    expect(selectPreviewBitmap(asset, 100, 100)).toMatchObject({ width: 128, height: 128 });
    expect(selectPreviewBitmap(asset, 700, 700)).toMatchObject({ width: 1000, height: 1000 });

    const maskId = store.registerMask({
      width: 8,
      height: 8,
      data: new Uint8Array([
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
        255, 255, 255, 255, 0, 0, 0, 0,
      ]),
    });
    const mask = store.getMask(maskId)!;
    const sharp = featherMaskAlpha(mask, 0, 8, 8);
    expect(sharp.alpha[3]).toBe(1);
    expect(sharp.alpha[4]).toBe(0);

    const feathered = featherMaskAlpha(mask, 2, 8, 8);
    expect(feathered.alpha[3]).toBeLessThan(1);
    expect(feathered.alpha[3]).toBeGreaterThan(0.5);
    expect(feathered.alpha[4]).toBeGreaterThan(0);
    expect(feathered.alpha[4]).toBeLessThan(0.5);

    const rgba = featherMaskRgba(mask, 2, 8, 8);
    expect(rgba.rgba).toHaveLength(rgba.width * rgba.height * 4);
    expect(rgba.rgba[4 * 4]).toBeGreaterThan(0);
    expect(rgba.rgba[4 * 4]).toBeLessThan(128);

    // Bounded performance and NaN-free output on large mask with large feather
    const big = store.registerMask({
      width: 512,
      height: 512,
      data: new Uint8Array(512 * 512).map((_, idx) => ((idx % 512) < 256 ? 255 : 0)),
    });
    const t0 = performance.now();
    const bigFeathered = featherMaskAlpha(store.getMask(big)!, 40, 100, 100);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(bigFeathered.alpha.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);

    store.clear();
  });

  it('generateImageMipmaps builds descending mipmaps above minEdge from RGBA buffer with useWorker: false', async () => {
    const rgba = new Uint8Array(800 * 600 * 4).fill(200);
    const result = await generateImageMipmaps(
      { width: 800, height: 600, data: rgba },
      { minEdge: 128, useWorker: false },
    );

    expect(result.bitmap.width).toBe(800);
    expect(result.bitmap.height).toBe(600);
    expect(result.mipmaps.map((m) => [m.width, m.height])).toEqual([
      [400, 300],
      [200, 150],
    ]);
  });

  it('registerImageWithMipmaps dispatches to Worker when available and falls back cleanly when Worker is absent', async () => {
    const store = new AssetStore();
    const origWorker = globalThis.Worker;
    const origOffscreen = globalThis.OffscreenCanvas;
    let terminated = false;
    let posted: unknown = null;

    class MockWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (type === 'message') this.onmessage = cb;
      }
      removeEventListener() {}
      postMessage(msg: { id: number }) {
        posted = msg;
        const fullBmp = { width: 512, height: 512, close: vi.fn() };
        const mip1 = { width: 256, height: 256, close: vi.fn() };
        const mip2 = { width: 128, height: 128, close: vi.fn() };
        queueMicrotask(() => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, bitmap: fullBmp, mipmaps: [mip1, mip2] },
          } as MessageEvent);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    globalThis.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

    try {
      const id = await registerImageWithMipmaps(
        store,
        { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4).fill(128) },
        {
          name: 'worker-img.png',
          mimeType: 'image/png',
          workerFactory: () => new MockWorker() as unknown as Worker,
        },
      );
      expect(posted).not.toBeNull();
      expect(terminated).toBe(true);
      const asset = store.getImage(id)!;
      expect(asset.width).toBe(512);
      expect(asset.mipmaps?.length).toBe(2);
      expect(asset.name).toBe('worker-img.png');
      expect(asset.mimeType).toBe('image/png');
    } finally {
      globalThis.Worker = origWorker;
      globalThis.OffscreenCanvas = origOffscreen;
    }

    // Fallback when Worker is absent
    const fallbackId = await registerImageWithMipmaps(
      store,
      { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4).fill(64) },
      { minEdge: 128 },
    );
    const fallbackAsset = store.getImage(fallbackId)!;
    expect(fallbackAsset.width).toBe(512);
    expect(fallbackAsset.mipmaps?.map((m) => [m.width, m.height])).toEqual([
      [256, 256],
      [128, 128],
    ]);

    store.clear();
  });
});
