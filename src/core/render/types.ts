import type { Point2D, Rect2D } from '../../utils/geo.ts';
import type { PathCommand } from '../../utils/path.ts';
import type { AssetId, AssetStore } from '../assets/asset-store.ts';
import type { BitmapLike } from '../assets/types.ts';
import type { NodeTypeRegistry } from '../document/node-registry.ts';
import type { DocumentState, SceneNode } from '../document/types.ts';
import type { ViewportMatrix } from '../input/viewport-controller.ts';

/** Coordinate space of an `OverlayPrimitive`. */
export type OverlaySpace = 'canvas' | 'screen';

/** Clear color input accepted by render backends and `RenderFrame`. */
export type ClearColorInput = string | readonly [number, number, number, number] | null;

/** Backend-agnostic declarative overlay primitive rendered before or after nodes. */
export type OverlayPrimitive =
  | {
      readonly kind: 'rect';
      readonly space: OverlaySpace;
      readonly rect: Rect2D;
      readonly fill?: string | null;
      readonly stroke?: string | null;
      readonly strokeWidth?: number;
      readonly dash?: readonly number[];
      readonly rotationDeg?: number;
      readonly cornerRadius?: number;
    }
  | {
      readonly kind: 'line';
      readonly space: OverlaySpace;
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly stroke: string;
      readonly strokeWidth?: number;
      readonly dash?: readonly number[];
    }
  | {
      readonly kind: 'polyline';
      readonly space: OverlaySpace;
      readonly points: readonly Point2D[];
      readonly closed?: boolean;
      readonly stroke: string;
      readonly strokeWidth?: number;
      readonly dash?: readonly number[];
    }
  | {
      readonly kind: 'path';
      readonly space: OverlaySpace;
      readonly commands: readonly PathCommand[];
      readonly closed?: boolean;
      readonly fillRule?: 'nonzero' | 'evenodd';
      readonly fill?: string | null;
      readonly stroke?: string | null;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: 'circle';
      readonly space: OverlaySpace;
      readonly cx: number;
      readonly cy: number;
      readonly radius: number;
      readonly fill?: string | null;
      readonly stroke?: string | null;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: 'image';
      readonly space: OverlaySpace;
      readonly rect: Rect2D;
      readonly assetId?: AssetId;
      readonly bitmap?: BitmapLike;
      readonly opacity?: number;
      readonly rotationDeg?: number;
    }
  | {
      readonly kind: 'text';
      readonly space: OverlaySpace;
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly fontSize?: number;
      readonly fontFamily?: string;
      readonly fontWeight?: string;
      readonly color?: string;
      readonly backgroundColor?: string | null;
      readonly padding?: number;
      readonly borderRadius?: number;
      readonly align?: 'left' | 'center' | 'right';
      readonly baseline?: 'top' | 'middle' | 'alphabetic' | 'bottom';
      readonly opacity?: number;
    };

/** Provider callback returning overlay primitives for a render frame phase. */
export type OverlayProvider = (
  doc: DocumentState,
  viewport: ViewportMatrix,
  phase: 'before-nodes' | 'after-nodes',
) => readonly OverlayPrimitive[];

/** Selection bounding-box overlay metadata passed to `RenderBackend`. */
export interface SelectionOverlayState {
  readonly bounds: Rect2D;
  readonly rotationDeg: number;
  readonly nodeIds: readonly string[];
  readonly showHandles?: boolean;
}

/** Complete immutable render snapshot passed to `RenderBackend.renderFrame`. */
export interface RenderFrame {
  readonly doc: DocumentState;
  readonly visibleNodes: readonly SceneNode[];
  readonly viewport: ViewportMatrix;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly overlaysBefore: readonly OverlayPrimitive[];
  readonly overlaysAfter: readonly OverlayPrimitive[];
  readonly marqueeRect: Rect2D | null;
  readonly selectionOverlay: SelectionOverlayState | null;
  readonly clearColor?: ClearColorInput;
}

/** Abstract renderer contract implemented by `WebGPUBackend` and strippable `WebGLBackend`. */
export interface RenderBackend {
  readonly kind: 'webgpu' | 'webgl' | string;
  init(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    assets: AssetStore,
    registry: NodeTypeRegistry,
  ): Promise<void>;
  renderFrame(frame: RenderFrame): void;
  invalidateNode(nodeId: string): void;
  dispose(): void;
  onDeviceLost?(cb: (reason: string) => void): () => void;
}
