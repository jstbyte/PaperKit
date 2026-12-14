import { describe, expect, it, vi } from 'vitest';
import { Observable, batch } from '../../src/core/observable.ts';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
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
});
