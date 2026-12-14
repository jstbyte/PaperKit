import {
  computeRotatedRectAabb,
  dist,
  type Point2D,
  type Rect2D,
} from '../../utils/geo.ts';
import {
  composeNodeMatrix,
  invertMat2D,
  transformPoint,
} from '../../utils/matrix.ts';
import {
  NodeTypeRegistry,
  resolveNodeCapabilities,
  type NodeTransformCapabilityPolicy,
} from '../document/node-registry.ts';
import {
  computeNodesBounds,
  isInteractiveNode,
  type SceneNode,
  type TextNode,
} from '../document/types.ts';
import { layoutTextLines } from '../render/text-layout.ts';

/** Resize handle identifier around a node or multi-selection bounding box. */
export type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** Corner identifier for outer-corner rotation handles. */
export type CornerKind = 'nw' | 'ne' | 'se' | 'sw';

/** Result of hit-testing a canvas coordinate against nodes and selection handles. */
export type HitTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'body'; readonly nodeId: string }
  | {
      readonly kind: 'handle';
      readonly nodeId: string | null;
      readonly handle: HandleKind;
    }
  | {
      readonly kind: 'rotate';
      readonly nodeId: string | null;
      readonly corner: CornerKind;
    };

/** Optional tuning parameters for `hitTestNodes`. */
export interface HitTestOptions {
  readonly handleRadiusPx?: number;
  readonly rotateOuterPx?: number;
  readonly tolerancePx?: number;
  readonly allowResize?: boolean;
  readonly allowRotate?: boolean;
  readonly capabilityPolicy?: NodeTransformCapabilityPolicy;
}

const aabbCache = new WeakMap<SceneNode, Rect2D>();

/** Return the `WeakMap`-memoized world AABB for a `SceneNode`. */
export function getCachedNodeAabb(node: SceneNode): Rect2D {
  const cached = aabbCache.get(node);
  if (cached) return cached;
  const effectiveHeight =
    node.kind === 'text' && (node as TextNode).autoHeight
      ? Math.max(node.height, layoutTextLines(node as TextNode).contentHeightPx)
      : node.height;
  const aabb = computeRotatedRectAabb(
    { x: node.x, y: node.y, width: node.width, height: effectiveHeight },
    node.rotationDeg,
  );
  aabbCache.set(node, aabb);
  return aabb;
}

/** Check whether two rectangles overlap. */
export function rectsIntersect(a: Rect2D, b: Rect2D): boolean {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  );
}

/** Return `true` when `marquee` overlaps `node`'s world-space AABB. */
export function doesMarqueeIntersectNode(marquee: Rect2D, node: SceneNode): boolean {
  return rectsIntersect(marquee, getCachedNodeAabb(node));
}

function hitTestBoxHandles(
  localPt: Point2D,
  width: number,
  height: number,
  handleRadius: number,
  rotateOuter: number,
  allowResize: boolean,
  allowRotate: boolean,
):
  | { readonly kind: 'handle'; readonly handle: HandleKind }
  | { readonly kind: 'rotate'; readonly corner: CornerKind }
  | null {
  if (allowResize) {
    const handles: readonly { kind: HandleKind; x: number; y: number }[] = [
      { kind: 'nw', x: 0, y: 0 },
      { kind: 'n', x: width / 2, y: 0 },
      { kind: 'ne', x: width, y: 0 },
      { kind: 'e', x: width, y: height / 2 },
      { kind: 'se', x: width, y: height },
      { kind: 's', x: width / 2, y: height },
      { kind: 'sw', x: 0, y: height },
      { kind: 'w', x: 0, y: height / 2 },
    ];

    for (const h of handles) {
      if (dist(localPt, h) <= handleRadius) {
        return { kind: 'handle', handle: h.kind };
      }
    }
  }

  if (allowRotate) {
    const corners: readonly { kind: CornerKind; x: number; y: number; sx: number; sy: number }[] = [
      { kind: 'nw', x: 0, y: 0, sx: -1, sy: -1 },
      { kind: 'ne', x: width, y: 0, sx: 1, sy: -1 },
      { kind: 'se', x: width, y: height, sx: 1, sy: 1 },
      { kind: 'sw', x: 0, y: height, sx: -1, sy: 1 },
    ];
    for (const c of corners) {
      const dx = localPt.x - c.x;
      const dy = localPt.y - c.y;
      const d = Math.hypot(dx, dy);
      const isOuter = dx * c.sx >= -handleRadius * 0.5 && dy * c.sy >= -handleRadius * 0.5;
      if (isOuter && d > handleRadius && d <= rotateOuter) {
        return { kind: 'rotate', corner: c.kind };
      }
    }
  }

  return null;
}

/**
 * Hit-test selection handles, outer-corner rotate zones, and interactive scene nodes
 * from top-most z-order downward.
 */
export function hitTestNodes(
  nodes: readonly SceneNode[],
  selectedIds: readonly string[],
  canvasPt: Point2D,
  zoom: number,
  options: HitTestOptions = {},
  registry: NodeTypeRegistry = new NodeTypeRegistry(),
): HitTarget {
  const safeZoom = Math.max(0.01, zoom);
  const handleRadius = (options.handleRadiusPx ?? 10) / safeZoom;
  const rotateOuter = (options.rotateOuterPx ?? 24) / safeZoom;
  const tolerance = (options.tolerancePx ?? 6) / safeZoom;
  const allowResize = options.allowResize ?? true;
  const allowRotate = options.allowRotate ?? true;

  if (selectedIds.length > 0) {
    const selectedSet = new Set(selectedIds);
    const selectedNodes = nodes.filter((n) => selectedSet.has(n.id) && isInteractiveNode(n));

    if (selectedNodes.length === 1) {
      const node = selectedNodes[0];
      const caps = resolveNodeCapabilities(node, registry, options.capabilityPolicy);
      const canResize = allowResize && caps.canResize;
      const canRotate = allowRotate && caps.canRotate;
      if (canResize || canRotate) {
        const inv = invertMat2D(composeNodeMatrix(node));
        if (inv) {
          const localPt = transformPoint(inv, canvasPt);
          const boxHit = hitTestBoxHandles(
            localPt,
            node.width,
            node.height,
            handleRadius,
            rotateOuter,
            canResize,
            canRotate,
          );
          if (boxHit) {
            return boxHit.kind === 'handle'
              ? { kind: 'handle', nodeId: node.id, handle: boxHit.handle }
              : { kind: 'rotate', nodeId: node.id, corner: boxHit.corner };
          }
        }
      }
    } else if (selectedNodes.length > 1) {
      const allCaps = selectedNodes.map((n) =>
        resolveNodeCapabilities(n, registry, options.capabilityPolicy),
      );
      const canResize = allowResize && allCaps.every((c) => c.canResize);
      const canRotate = allowRotate && allCaps.every((c) => c.canRotate);
      const union = canResize || canRotate ? computeNodesBounds(selectedNodes) : null;
      if (union) {
        const localPt = { x: canvasPt.x - union.x, y: canvasPt.y - union.y };
        const boxHit = hitTestBoxHandles(
          localPt,
          union.width,
          union.height,
          handleRadius,
          rotateOuter,
          canResize,
          canRotate,
        );
        if (boxHit) {
          return boxHit.kind === 'handle'
            ? { kind: 'handle', nodeId: null, handle: boxHit.handle }
            : { kind: 'rotate', nodeId: null, corner: boxHit.corner };
        }
      }
    }
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!isInteractiveNode(node)) continue;

    const aabb = getCachedNodeAabb(node);
    const pad = tolerance + (node.stroke?.width ?? 0) / 2;
    if (
      canvasPt.x < aabb.x - pad ||
      canvasPt.y < aabb.y - pad ||
      canvasPt.x > aabb.x + aabb.width + pad ||
      canvasPt.y > aabb.y + aabb.height + pad
    ) {
      continue;
    }

    const inv = invertMat2D(composeNodeMatrix(node));
    if (!inv) continue;
    const localPt = transformPoint(inv, canvasPt);
    const handler = registry.get(node.kind);
    if (handler?.hitTest) {
      if (handler.hitTest(node, localPt, tolerance)) {
        return { kind: 'body', nodeId: node.id };
      }
    } else if (
      localPt.x >= -tolerance &&
      localPt.y >= -tolerance &&
      localPt.x <= node.width + tolerance &&
      localPt.y <= node.height + tolerance
    ) {
      return { kind: 'body', nodeId: node.id };
    }
  }

  return { kind: 'none' };
}
