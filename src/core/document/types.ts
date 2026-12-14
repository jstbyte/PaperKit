import {
  computeRotatedRectAabb,
  computeUnionBounds,
  type HomographyMatrix,
  type Rect2D,
  type Size2D,
} from '../../utils/geo.ts';
import type { PathCommand } from '../../utils/path.ts';
import { DEFAULT_DPI } from '../../utils/units.ts';
import type { AssetId } from '../assets/types.ts';

/** Color stop on a normalized `[0..1]` gradient ramp. */
export interface GradientStop {
  readonly offset: number;
  readonly color: string;
  readonly opacity?: number;
}

/** Vector fill paint descriptor (extensible discriminated union). */
export type Paint =
  | {
      readonly kind: 'solid';
      readonly color: string;
      readonly opacity?: number;
    }
  | {
      readonly kind: 'linear-gradient';
      readonly x0: number;
      readonly y0: number;
      readonly x1: number;
      readonly y1: number;
      readonly stops: readonly GradientStop[];
      readonly opacity?: number;
    }
  | {
      readonly kind: 'radial-gradient';
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly stops: readonly GradientStop[];
      readonly opacity?: number;
    };

/** Centered vector stroke style in canonical document pixels. */
export interface StrokeStyle {
  readonly color: string;
  readonly width: number;
  readonly opacity?: number;
  readonly cap?: 'butt' | 'round' | 'square';
  readonly join?: 'miter' | 'round' | 'bevel';
  readonly miterLimit?: number;
  readonly dashArray?: readonly number[];
  readonly dashOffset?: number;
}

/** Drop shadow style in canonical document pixels. */
export interface DropShadowStyle {
  readonly color: string;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly blur: number;
  readonly opacity?: number;
}

/** Supported compositing blend modes. */
export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay';

/** Control point on a `[0..1]` tone curve. */
export interface CurvesPoint {
  readonly x: number;
  readonly y: number;
}

/** Per-channel spline tone curves configuration. */
export interface CurvesConfig {
  readonly rgb?: readonly CurvesPoint[];
  readonly r?: readonly CurvesPoint[];
  readonly g?: readonly CurvesPoint[];
  readonly b?: readonly CurvesPoint[];
}

/** Basic color-grading adjustment parameters. */
export interface ColorConfig {
  readonly exposure?: number;
  readonly contrast?: number;
  readonly saturation?: number;
  readonly temperature?: number;
  readonly tint?: number;
}

/** Extensible non-destructive filter effect descriptor. */
export type FilterEffect =
  | { readonly kind: 'curves'; readonly curves: CurvesConfig }
  | { readonly kind: 'color'; readonly color: ColorConfig }
  | { readonly kind: string; readonly params: Readonly<Record<string, unknown>> };

/** Normalized `[0..1]` UV crop rectangle. */
export type CropRect = Rect2D;

/** Alpha mask attachment on an `ImageNode`. */
export interface MaskConfig {
  readonly assetId: AssetId;
  readonly feather: number;
  readonly inverted: boolean;
}

/** Fields shared by every `SceneNode`. */
export interface BaseNode {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly visible: boolean;
  readonly locked: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotationDeg: number;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly opacity: number;
  readonly blendMode: BlendMode;
  readonly stroke: StrokeStyle | null;
  readonly shadow?: DropShadowStyle | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** Raster image node backed by CoW `AssetStore` references. */
export interface ImageNode extends BaseNode {
  readonly kind: 'image';
  readonly assetId: AssetId;
  readonly crop: CropRect;
  readonly homography?: HomographyMatrix | null;
  readonly backgroundColor: string | null;
  readonly mask: MaskConfig | null;
  readonly filters: readonly FilterEffect[];
}

/** Vector Bezier/polyline path node with unscaled `viewBox` coordinates. */
export interface PathNode extends BaseNode {
  readonly kind: 'path';
  readonly viewBox: Size2D;
  readonly commands: readonly PathCommand[];
  readonly closed: boolean;
  readonly fillRule: 'nonzero' | 'evenodd';
  readonly fill: Paint | null;
}

/** Built-in geometric shape variants. */
export type ShapeKind = 'rect' | 'ellipse' | 'polygon' | 'line';

/** Parametric geometric shape node. */
export interface ShapeNode extends BaseNode {
  readonly kind: 'shape';
  readonly shape: ShapeKind;
  readonly cornerRadius?: number;
  readonly sides?: number;
  readonly fill: Paint | null;
}

/** First-class wrapped & styled text scene node in canonical document pixels. */
export interface TextNode extends BaseNode {
  readonly kind: 'text';
  readonly text: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly fontWeight: 'normal' | 'bold' | number;
  readonly fontStyle: 'normal' | 'italic';
  readonly lineHeight: number;
  readonly letterSpacing: number;
  readonly align: 'left' | 'center' | 'right';
  readonly fill: Paint | null;
  readonly autoHeight?: boolean;
}

/** Atomic hierarchical group node. */
export interface GroupNode extends BaseNode {
  readonly kind: 'group';
  readonly children: readonly SceneNode[];
}

/** Extension point for consumer-defined custom node types. */
export interface CustomNode extends BaseNode {
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Union of built-in and extensible custom scene nodes. */
export type SceneNode =
  | ImageNode
  | PathNode
  | ShapeNode
  | TextNode
  | GroupNode
  | CustomNode;

/** Physical page / artboard surface in canonical document pixels. */
export interface PageSurface {
  readonly id: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly margin: number;
  readonly bleed?: number;
  readonly backgroundColor?: string | null;
}

/** Canonical document state stored in pixels at `dpi`. */
export interface DocumentState {
  readonly dpi: number;
  readonly surfaceMode: 'paged' | 'infinite';
  readonly pages: readonly PageSurface[];
  readonly activePageId: string | null;
  readonly nodes: readonly SceneNode[];
  readonly selectedIds: readonly string[];
}

let nodeSeq = 1;
function nextId(prefix: string): string {
  return `${prefix}-${nodeSeq++}`;
}

/** Create a default A4-at-300DPI `PageSurface` with optional field overrides. */
export function createDefaultPageSurface(
  overrides: Partial<PageSurface> = {},
): PageSurface {
  return {
    id: overrides.id ?? nextId('page'),
    name: overrides.name ?? 'Page 1',
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width: overrides.width ?? 2480,
    height: overrides.height ?? 3508,
    margin: overrides.margin ?? 120,
    bleed: overrides.bleed,
    backgroundColor: overrides.backgroundColor ?? '#ffffff',
  };
}

/** Create an initial empty `DocumentState` at `DEFAULT_DPI`. */
export function createDefaultDocumentState(
  overrides: Partial<DocumentState> = {},
): DocumentState {
  const pages =
    overrides.pages ??
    (overrides.surfaceMode === 'infinite' ? [] : [createDefaultPageSurface()]);
  return {
    dpi: overrides.dpi ?? DEFAULT_DPI,
    surfaceMode: overrides.surfaceMode ?? 'paged',
    pages,
    activePageId:
      overrides.activePageId !== undefined
        ? overrides.activePageId
        : (pages[0]?.id ?? null),
    nodes: overrides.nodes ?? [],
    selectedIds: overrides.selectedIds ?? [],
  };
}

/** Create an `ImageNode` with sensible defaults. */
export function createDefaultImageNode(
  assetId: AssetId,
  overrides: Partial<Omit<ImageNode, 'kind' | 'assetId'>> = {},
): ImageNode {
  return {
    id: overrides.id ?? nextId('img'),
    kind: 'image',
    name: overrides.name ?? 'Image',
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width: overrides.width ?? 300,
    height: overrides.height ?? 300,
    rotationDeg: overrides.rotationDeg ?? 0,
    flipX: overrides.flipX ?? false,
    flipY: overrides.flipY ?? false,
    opacity: overrides.opacity ?? 1,
    blendMode: overrides.blendMode ?? 'normal',
    stroke: overrides.stroke ?? null,
    ...(overrides.shadow !== undefined ? { shadow: overrides.shadow } : {}),
    meta: overrides.meta,
    assetId,
    crop: overrides.crop ?? { x: 0, y: 0, width: 1, height: 1 },
    homography: overrides.homography ?? null,
    backgroundColor: overrides.backgroundColor ?? null,
    mask: overrides.mask ?? null,
    filters: overrides.filters ?? [],
  };
}

/** Create a `PathNode` with sensible defaults. */
export function createDefaultPathNode(
  commands: readonly PathCommand[],
  overrides: Partial<Omit<PathNode, 'kind' | 'commands'>> = {},
): PathNode {
  const width = overrides.width ?? 100;
  const height = overrides.height ?? 100;
  return {
    id: overrides.id ?? nextId('path'),
    kind: 'path',
    name: overrides.name ?? 'Path',
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width,
    height,
    rotationDeg: overrides.rotationDeg ?? 0,
    flipX: overrides.flipX ?? false,
    flipY: overrides.flipY ?? false,
    opacity: overrides.opacity ?? 1,
    blendMode: overrides.blendMode ?? 'normal',
    stroke: overrides.stroke ?? { color: '#111827', width: 4 },
    ...(overrides.shadow !== undefined ? { shadow: overrides.shadow } : {}),
    meta: overrides.meta,
    viewBox: overrides.viewBox ?? { width, height },
    commands,
    closed: overrides.closed ?? false,
    fillRule: overrides.fillRule ?? 'nonzero',
    fill: overrides.fill ?? null,
  };
}

/** Create a `ShapeNode` with sensible defaults. */
export function createDefaultShapeNode(
  shape: ShapeKind,
  overrides: Partial<Omit<ShapeNode, 'kind' | 'shape'>> = {},
): ShapeNode {
  return {
    id: overrides.id ?? nextId('shape'),
    kind: 'shape',
    name: overrides.name ?? `Shape (${shape})`,
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width: overrides.width ?? 200,
    height: overrides.height ?? 200,
    rotationDeg: overrides.rotationDeg ?? 0,
    flipX: overrides.flipX ?? false,
    flipY: overrides.flipY ?? false,
    opacity: overrides.opacity ?? 1,
    blendMode: overrides.blendMode ?? 'normal',
    stroke:
      overrides.stroke !== undefined
        ? overrides.stroke
        : shape === 'line'
          ? { color: '#111827', width: 4 }
          : null,
    ...(overrides.shadow !== undefined ? { shadow: overrides.shadow } : {}),
    meta: overrides.meta,
    shape,
    cornerRadius: overrides.cornerRadius,
    sides: overrides.sides,
    fill:
      overrides.fill !== undefined
        ? overrides.fill
        : shape === 'line'
          ? null
          : { kind: 'solid', color: '#3b82f6' },
  };
}

/** Create a `TextNode` with sensible defaults in canonical document pixels. */
export function createDefaultTextNode(
  text: string = 'Text',
  overrides: Partial<Omit<TextNode, 'kind'>> = {},
): TextNode {
  const fontSize = Math.max(1, overrides.fontSize ?? 48);
  const lineHeight = Math.max(0.5, overrides.lineHeight ?? 1.25);
  return {
    id: overrides.id ?? nextId('text'),
    kind: 'text',
    name: overrides.name ?? 'Text',
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width: overrides.width ?? 400,
    height: overrides.height ?? Math.ceil(fontSize * lineHeight),
    rotationDeg: overrides.rotationDeg ?? 0,
    flipX: overrides.flipX ?? false,
    flipY: overrides.flipY ?? false,
    opacity: overrides.opacity ?? 1,
    blendMode: overrides.blendMode ?? 'normal',
    stroke: overrides.stroke ?? null,
    ...(overrides.shadow !== undefined ? { shadow: overrides.shadow } : {}),
    meta: overrides.meta,
    text: overrides.text ?? text,
    fontFamily: overrides.fontFamily ?? 'sans-serif',
    fontSize,
    fontWeight: overrides.fontWeight ?? 'normal',
    fontStyle: overrides.fontStyle ?? 'normal',
    lineHeight,
    letterSpacing: overrides.letterSpacing ?? 0,
    align: overrides.align ?? 'left',
    fill:
      overrides.fill !== undefined
        ? overrides.fill
        : { kind: 'solid', color: '#111827' },
    ...(overrides.autoHeight !== undefined ? { autoHeight: overrides.autoHeight } : {}),
  };
}

/** Convert a `ShapeNode` into normalized local `[0..width, 0..height]` `PathCommand`s. */
export function shapeNodeToPathCommands(node: ShapeNode): readonly PathCommand[] {
  const w = Math.max(0, node.width);
  const h = Math.max(0, node.height);

  switch (node.shape) {
    case 'line':
      return [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: w, y: h },
      ];
    case 'rect': {
      const r = Math.min(Math.max(0, node.cornerRadius ?? 0), w / 2, h / 2);
      if (r <= 1e-5) {
        return [
          { kind: 'M', x: 0, y: 0 },
          { kind: 'L', x: w, y: 0 },
          { kind: 'L', x: w, y: h },
          { kind: 'L', x: 0, y: h },
          { kind: 'Z' },
        ];
      }
      const k = 0.5522847498 * r;
      return [
        { kind: 'M', x: r, y: 0 },
        { kind: 'L', x: w - r, y: 0 },
        { kind: 'C', c1x: w - r + k, c1y: 0, c2x: w, c2y: r - k, x: w, y: r },
        { kind: 'L', x: w, y: h - r },
        { kind: 'C', c1x: w, c1y: h - r + k, c2x: w - r + k, c2y: h, x: w - r, y: h },
        { kind: 'L', x: r, y: h },
        { kind: 'C', c1x: r - k, c1y: h, c2x: 0, c2y: h - r + k, x: 0, y: h - r },
        { kind: 'L', x: 0, y: r },
        { kind: 'C', c1x: 0, c1y: r - k, c2x: r - k, c2y: 0, x: r, y: 0 },
        { kind: 'Z' },
      ];
    }
    case 'ellipse': {
      const rx = w / 2;
      const ry = h / 2;
      const kx = 0.5522847498 * rx;
      const ky = 0.5522847498 * ry;
      return [
        { kind: 'M', x: rx, y: 0 },
        { kind: 'C', c1x: rx + kx, c1y: 0, c2x: w, c2y: ry - ky, x: w, y: ry },
        { kind: 'C', c1x: w, c1y: ry + ky, c2x: rx + kx, c2y: h, x: rx, y: h },
        { kind: 'C', c1x: rx - kx, c1y: h, c2x: 0, c2y: ry + ky, x: 0, y: ry },
        { kind: 'C', c1x: 0, c1y: ry - ky, c2x: rx - kx, c2y: 0, x: rx, y: 0 },
        { kind: 'Z' },
      ];
    }
    case 'polygon': {
      const sides = Math.max(3, Math.round(node.sides ?? 5));
      const rx = w / 2;
      const ry = h / 2;
      const cmds: PathCommand[] = [];
      for (let i = 0; i < sides; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI * 2) / sides;
        const px = rx + Math.cos(ang) * rx;
        const py = ry + Math.sin(ang) * ry;
        cmds.push(i === 0 ? { kind: 'M', x: px, y: py } : { kind: 'L', x: px, y: py });
      }
      cmds.push({ kind: 'Z' });
      return cmds;
    }
  }
}

/** Return `true` when `node` is visible and not locked. */
export function isInteractiveNode(node: SceneNode): boolean {
  return node.visible && !node.locked;
}

/** Return all selected nodes that are currently visible and unlocked. */
export function getInteractiveSelectedNodes(doc: DocumentState): readonly SceneNode[] {
  if (doc.selectedIds.length === 0) return [];
  const selectedSet = new Set(doc.selectedIds);
  return doc.nodes.filter((n) => selectedSet.has(n.id) && isInteractiveNode(n));
}

/** Compute the world-space axis-aligned bounding union of `nodes`. */
export function computeNodesBounds(nodes: readonly SceneNode[]): Rect2D | null {
  if (nodes.length === 0) return null;
  const rects = nodes.map((n) =>
    computeRotatedRectAabb({ x: n.x, y: n.y, width: n.width, height: n.height }, n.rotationDeg),
  );
  return computeUnionBounds(rects);
}
