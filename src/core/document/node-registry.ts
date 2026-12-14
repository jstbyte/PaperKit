import type { HomographyMatrix, Point2D, Rect2D } from '../../utils/geo.ts';
import {
  distanceToPathStroke,
  isPointInPath,
  scalePathCommands,
  type PathCommand,
} from '../../utils/path.ts';
import { getCachedNodeMesh, type TessellatedMesh } from '../../utils/tessellate.ts';
import type { AssetId } from '../assets/types.ts';
import { layoutTextLines } from '../render/text-layout.ts';
import {
  isInteractiveNode,
  shapeNodeToPathCommands,
  type BlendMode,
  type CropRect,
  type DocumentState,
  type FilterEffect,
  type GroupNode,
  type ImageNode,
  type MaskConfig,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type StrokeStyle,
  type TextNode,
} from './types.ts';

/** Backend-agnostic render primitive emitted by `NodeTypeHandler.render`. */
export type RenderPrimitive =
  | {
      readonly kind: 'mesh';
      readonly mesh: TessellatedMesh;
      readonly fill: Paint | null;
      readonly stroke: StrokeStyle | null;
      readonly opacity?: number;
      readonly blendMode?: BlendMode;
    }
  | {
      readonly kind: 'path';
      readonly commands: readonly PathCommand[];
      readonly closed: boolean;
      readonly fillRule: 'nonzero' | 'evenodd';
      readonly fill: Paint | null;
      readonly stroke: StrokeStyle | null;
    }
  | {
      readonly kind: 'quad';
      readonly assetId: AssetId;
      readonly rect: Rect2D;
      readonly crop?: CropRect;
      readonly mask?: MaskConfig | null;
      readonly filters?: readonly FilterEffect[];
      readonly backgroundColor?: string | null;
      readonly homography?: HomographyMatrix | null;
    };

/** Per-node transform capability flags resolved from node state, handler, and policies. */
export interface NodeTransformCapabilities {
  readonly canDrag: boolean;
  readonly canResize: boolean;
  readonly canRotate: boolean;
  readonly canPinch: boolean;
}

/** Policy callback restricting or overriding per-node transform capabilities. */
export type NodeTransformCapabilityPolicy = (
  node: SceneNode,
  doc?: DocumentState,
) => Partial<NodeTransformCapabilities> | null | undefined;

/** Extension contract for built-in and custom `SceneNode` types. */
export interface NodeTypeHandler<T extends SceneNode = SceneNode> {
  readonly kind: string;
  scaleForDpi?: (node: T, scale: number) => T;
  collectAssetIds?: (node: T) => readonly AssetId[];
  hitTest?: (node: T, localPt: Point2D, tolerancePx: number) => boolean;
  render?: (node: T) => readonly RenderPrimitive[];
  computeLocalPath?: (node: T) => readonly PathCommand[] | null;
  getCapabilities?: (node: T) => Partial<NodeTransformCapabilities>;
}

/** Resolve effective transform capabilities for `node` across interactivity, handler, and policy. */
export function resolveNodeCapabilities(
  node: SceneNode,
  registry?: NodeTypeRegistry,
  policy?: NodeTransformCapabilityPolicy,
  doc?: DocumentState,
): NodeTransformCapabilities {
  if (!isInteractiveNode(node)) {
    return { canDrag: false, canResize: false, canRotate: false, canPinch: false };
  }
  const handlerCaps = registry?.get(node.kind)?.getCapabilities?.(node);
  const policyCaps = policy?.(node, doc);
  return {
    canDrag: (handlerCaps?.canDrag ?? true) && (policyCaps?.canDrag ?? true),
    canResize: (handlerCaps?.canResize ?? true) && (policyCaps?.canResize ?? true),
    canRotate: (handlerCaps?.canRotate ?? true) && (policyCaps?.canRotate ?? true),
    canPinch: (handlerCaps?.canPinch ?? true) && (policyCaps?.canPinch ?? true),
  };
}

function scaleStroke(stroke: StrokeStyle | null, scale: number): StrokeStyle | null {
  if (!stroke) return null;
  return {
    ...stroke,
    width: stroke.width * scale,
    dashArray: stroke.dashArray ? stroke.dashArray.map((d) => d * scale) : undefined,
    dashOffset: stroke.dashOffset !== undefined ? stroke.dashOffset * scale : undefined,
  };
}

function scaleBaseFields<T extends SceneNode>(node: T, scale: number): T {
  return {
    ...node,
    x: node.x * scale,
    y: node.y * scale,
    width: node.width * scale,
    height: node.height * scale,
    stroke: scaleStroke(node.stroke, scale),
    ...(node.shadow !== undefined
      ? {
          shadow: node.shadow
            ? {
                ...node.shadow,
                offsetX: node.shadow.offsetX * scale,
                offsetY: node.shadow.offsetY * scale,
                blur: node.shadow.blur * scale,
              }
            : null,
        }
      : {}),
  };
}

const imageHandler: NodeTypeHandler<ImageNode> = {
  kind: 'image',
  collectAssetIds: (node) => (node.mask ? [node.assetId, node.mask.assetId] : [node.assetId]),
  scaleForDpi: (node, scale) => ({
    ...node,
    mask: node.mask ? { ...node.mask, feather: node.mask.feather * scale } : null,
  }),
  hitTest: (node, localPt, tolerancePx) =>
    localPt.x >= -tolerancePx &&
    localPt.y >= -tolerancePx &&
    localPt.x <= node.width + tolerancePx &&
    localPt.y <= node.height + tolerancePx,
  render: (node) => [
    {
      kind: 'quad',
      assetId: node.assetId,
      rect: { x: 0, y: 0, width: node.width, height: node.height },
      crop: node.crop,
      mask: node.mask,
      filters: node.filters,
      backgroundColor: node.backgroundColor,
      homography: node.homography,
    },
  ],
};

const pathHandler: NodeTypeHandler<PathNode> = {
  kind: 'path',
  scaleForDpi: (node, scale) => ({
    ...node,
    viewBox: {
      width: node.viewBox.width * scale,
      height: node.viewBox.height * scale,
    },
    commands: scalePathCommands(node.commands, scale, scale),
  }),
  computeLocalPath: (node) => {
    if (node.viewBox.width <= 0 || node.viewBox.height <= 0 || node.commands.length === 0) {
      return null;
    }
    return scalePathCommands(
      node.commands,
      node.width / node.viewBox.width,
      node.height / node.viewBox.height,
    );
  },
  hitTest: (node, localPt, tolerancePx) => {
    const cmds = pathHandler.computeLocalPath?.(node);
    if (!cmds || cmds.length === 0) return false;
    if (node.fill && isPointInPath(localPt, cmds, node.fillRule)) {
      return true;
    }
    const strokeHalf = (node.stroke?.width ?? 0) / 2;
    return distanceToPathStroke(localPt, cmds, node.closed) <= strokeHalf + tolerancePx;
  },
  render: (node) => {
    const meshes = getCachedNodeMesh(node);
    const out: RenderPrimitive[] = [];
    if (node.fill && meshes.fill.indices.length > 0) {
      out.push({
        kind: 'mesh',
        mesh: meshes.fill,
        fill: node.fill,
        stroke: null,
        opacity: node.opacity,
        blendMode: node.blendMode,
      });
    }
    if (node.stroke && meshes.stroke.indices.length > 0) {
      out.push({
        kind: 'mesh',
        mesh: meshes.stroke,
        fill: null,
        stroke: node.stroke,
        opacity: node.opacity,
        blendMode: node.blendMode,
      });
    }
    return out;
  },
};

const shapeHandler: NodeTypeHandler<ShapeNode> = {
  kind: 'shape',
  scaleForDpi: (node, scale) => ({
    ...node,
    cornerRadius: node.cornerRadius !== undefined ? node.cornerRadius * scale : undefined,
  }),
  computeLocalPath: (node) => shapeNodeToPathCommands(node),
  hitTest: (node, localPt, tolerancePx) => {
    const cmds = shapeNodeToPathCommands(node);
    if (node.shape !== 'line' && node.fill && isPointInPath(localPt, cmds, 'nonzero')) {
      return true;
    }
    if (node.stroke || node.shape === 'line') {
      const half = (node.stroke?.width ?? 0) / 2;
      return (
        distanceToPathStroke(localPt, cmds, node.shape !== 'line') <= half + tolerancePx
      );
    }
    return isPointInPath(localPt, cmds, 'nonzero');
  },
  render: (node) => {
    const meshes = getCachedNodeMesh(node);
    const out: RenderPrimitive[] = [];
    if (node.fill && meshes.fill.indices.length > 0) {
      out.push({
        kind: 'mesh',
        mesh: meshes.fill,
        fill: node.fill,
        stroke: null,
        opacity: node.opacity,
        blendMode: node.blendMode,
      });
    }
    if (node.stroke && meshes.stroke.indices.length > 0) {
      out.push({
        kind: 'mesh',
        mesh: meshes.stroke,
        fill: null,
        stroke: node.stroke,
        opacity: node.opacity,
        blendMode: node.blendMode,
      });
    }
    return out;
  },
};

const groupHandler: NodeTypeHandler<GroupNode> = {
  kind: 'group',
  hitTest: (node, localPt, tolerancePx) =>
    localPt.x >= -tolerancePx &&
    localPt.y >= -tolerancePx &&
    localPt.x <= node.width + tolerancePx &&
    localPt.y <= node.height + tolerancePx,
};

const textHandler: NodeTypeHandler<TextNode> = {
  kind: 'text',
  scaleForDpi: (node, scale) => ({
    ...node,
    fontSize: node.fontSize * scale,
    letterSpacing: node.letterSpacing * scale,
  }),
  hitTest: (node, localPt, tolerancePx) => {
    const effectiveHeight = node.autoHeight
      ? Math.max(node.height, layoutTextLines(node).contentHeightPx)
      : node.height;
    return (
      localPt.x >= -tolerancePx &&
      localPt.y >= -tolerancePx &&
      localPt.x <= node.width + tolerancePx &&
      localPt.y <= effectiveHeight + tolerancePx
    );
  },
};

/**
 * Registry of built-in and consumer-defined `SceneNode` handlers for asset
 * collection, DPI scaling, hit-testing, and backend-agnostic rendering.
 */
export class NodeTypeRegistry {
  private readonly handlers = new Map<string, NodeTypeHandler<SceneNode>>();

  constructor() {
    this.register(imageHandler);
    this.register(pathHandler);
    this.register(shapeHandler);
    this.register(textHandler);
    this.register(groupHandler);
  }

  /** Register or override a handler for `handler.kind`. */
  register<T extends SceneNode>(handler: NodeTypeHandler<T>): void {
    this.handlers.set(handler.kind, handler as unknown as NodeTypeHandler<SceneNode>);
  }

  /** Look up a handler by node `kind`. */
  get(kind: string): NodeTypeHandler<SceneNode> | undefined {
    return this.handlers.get(kind);
  }

  /** Check whether a handler is registered for `kind`. */
  has(kind: string): boolean {
    return this.handlers.has(kind);
  }

  /**
   * Recursively collect all `AssetId` references across `node` and any nested
   * `GroupNode` children (preserving per-leaf occurrence counts for CoW accounting).
   */
  collectAssetIds(node: SceneNode): AssetId[] {
    const out: AssetId[] = [];

    const visit = (n: SceneNode): void => {
      if (n.kind === 'group' && 'children' in n && Array.isArray(n.children)) {
        for (const child of n.children) {
          visit(child);
        }
        return;
      }
      const handler = this.handlers.get(n.kind);
      const ids = handler?.collectAssetIds?.(n);
      if (ids) {
        for (const id of ids) {
          out.push(id);
        }
      }
    };

    visit(node);
    return out;
  }

  /** Scale `node` (and any `GroupNode` children) for a DPI ratio `scale`. */
  scaleNodeForDpi(node: SceneNode, scale: number): SceneNode {
    if (!Number.isFinite(scale) || scale <= 0 || scale === 1) {
      return node;
    }
    let next = scaleBaseFields(node, scale);
    if (next.kind === 'group' && 'children' in next && Array.isArray(next.children)) {
      next = {
        ...next,
        children: next.children.map((child) => this.scaleNodeForDpi(child, scale)),
      };
    }
    const handler = this.handlers.get(next.kind);
    if (handler?.scaleForDpi) {
      next = handler.scaleForDpi(next, scale);
    }
    return next;
  }
}
