import type { Point2D, Rect2D } from '../../utils/geo.ts';
import {
  resolveNodeCapabilities,
  type NodeTransformCapabilities,
  type NodeTransformCapabilityPolicy,
  type NodeTypeRegistry,
} from '../document/node-registry.ts';
import type { DocumentState, SceneNode } from '../document/types.ts';
import { Observable } from '../observable.ts';
import type { OverlayPrimitive } from '../render/types.ts';
import type { CornerKind } from './hit-test.ts';

/** Framework-agnostic cursor intent exposed via `InteractionHost.cursor$`. */
export type CursorHint =
  | 'default'
  | 'move'
  | 'grab'
  | 'grabbing'
  | 'crosshair'
  | 'copy'
  | { readonly kind: 'resize'; readonly angleDeg: number }
  | { readonly kind: 'rotate'; readonly corner: CornerKind };

/** Framework-agnostic pointer event payload delivered to active `InteractionMode`s. */
export interface PointerInputEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly clientX: number;
  readonly clientY: number;
  readonly canvasPt: Point2D;
  readonly button: number;
  readonly buttons: number;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

/** Framework-agnostic keyboard event payload. */
export interface KeyInputEvent {
  readonly key: string;
  readonly code: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly targetIsEditable: boolean;
}

/** Snapping adjustment and alignment guide primitives returned by a `SnapProvider`. */
export interface SnapResult {
  readonly dx: number;
  readonly dy: number;
  readonly guides: readonly OverlayPrimitive[];
}

/** Plugin-registered snapping provider for drag/resize operations. */
export type SnapProvider = (
  movingBounds: Rect2D,
  doc: DocumentState,
  excludeIds: ReadonlySet<string>,
) => SnapResult;

/** Metadata passed to `DropTarget.onDragMove` during canvas node drags. */
export interface DragMoveInfo {
  readonly nodeIds: readonly string[];
  readonly canvasPt: Point2D;
}

/** Drop payload emitted by `gesturesPlugin` when dragging canvas nodes onto a `DropTarget`. */
export interface NodeDropPayload {
  readonly kind: 'nodes';
  readonly nodeIds: readonly string[];
  readonly bounds: Rect2D;
}

/** Plugin-registered drop target for dragged external or canvas payloads. */
export interface DropTarget {
  readonly id: string;
  readonly priority?: number;
  hitTest?(canvasPt: Point2D, bounds?: Rect2D): boolean;
  onDragMove?(bounds: Rect2D, info?: DragMoveInfo): void;
  onDragLeave?(): void;
  handleDrop(payload: unknown, canvasPt: Point2D): boolean;
}

/** Modal tool / interaction handler registered with `InteractionHost`. */
export interface InteractionMode {
  readonly id: string;
  onEnter?(): void;
  onExit?(): void;
  onPointerDown?(e: PointerInputEvent): boolean | void;
  onPointerMove?(e: PointerInputEvent): boolean | void;
  onPointerUp?(e: PointerInputEvent): boolean | void;
  onKeyDown?(e: KeyInputEvent): boolean | void;
}

/**
 * Coordinates modal authoring tools, snapping providers, drop targets,
 * marquee box state, and cursor hints without DOM coupling.
 */
export class InteractionHost {
  readonly activeMode$ = new Observable<string | null>(null);
  readonly marqueeRect$ = new Observable<Rect2D | null>(null);
  readonly cursor$ = new Observable<CursorHint>('default');

  private readonly modes = new Map<string, InteractionMode>();
  private readonly snapProviders = new Set<SnapProvider>();
  private readonly dropTargets = new Map<string, DropTarget>();
  private readonly transformPolicies = new Set<NodeTransformCapabilityPolicy>();
  private activeHoveredDropTargetId: string | null = null;
  private nodePinchActive = false;
  private touchNodeGestureActive = false;
  private touchOneFingerPanActive = false;

  /** Register a modal `InteractionMode` and return an unregister callback. */
  registerMode(mode: InteractionMode): () => void {
    this.modes.set(mode.id, mode);
    return () => {
      if (this.activeMode$.get() === mode.id) {
        this.activateMode(null);
      }
      this.modes.delete(mode.id);
    };
  }

  /** Activate a registered mode by ID (or `null` to return to default selection). */
  activateMode(id: string | null): void {
    const prevId = this.activeMode$.get();
    if (prevId === id) return;
    if (prevId !== null) {
      this.modes.get(prevId)?.onExit?.();
    }
    this.activeMode$.set(id);
    if (id !== null) {
      this.modes.get(id)?.onEnter?.();
    }
  }

  /** Look up a registered `InteractionMode` by ID. */
  getMode(id: string): InteractionMode | undefined {
    return this.modes.get(id);
  }

  /** Register a `SnapProvider` and return an unregister callback. */
  registerSnapProvider(provider: SnapProvider): () => void {
    this.snapProviders.add(provider);
    return () => {
      this.snapProviders.delete(provider);
    };
  }

  /** Run all registered snap providers and combine the smallest non-zero snaps + guides. */
  runSnapProviders(
    movingBounds: Rect2D,
    doc: DocumentState,
    excludeIds: ReadonlySet<string>,
  ): SnapResult {
    let bestDx = 0;
    let bestDy = 0;
    let hasDx = false;
    let hasDy = false;
    const guides: OverlayPrimitive[] = [];

    for (const provider of this.snapProviders) {
      const res = provider(movingBounds, doc, excludeIds);
      if (res.dx !== 0 && (!hasDx || Math.abs(res.dx) < Math.abs(bestDx))) {
        bestDx = res.dx;
        hasDx = true;
      }
      if (res.dy !== 0 && (!hasDy || Math.abs(res.dy) < Math.abs(bestDy))) {
        bestDy = res.dy;
        hasDy = true;
      }
      if (res.guides.length > 0) {
        guides.push(...res.guides);
      }
    }
    return { dx: bestDx, dy: bestDy, guides };
  }

  /** Register a per-node transform capability policy and return an unregister callback. */
  registerTransformPolicy(policy: NodeTransformCapabilityPolicy): () => void {
    this.transformPolicies.add(policy);
    return () => {
      this.transformPolicies.delete(policy);
    };
  }

  /** Resolve effective transform capabilities for `node` across handler and registered policies. */
  getNodeCapabilities(
    node: SceneNode,
    registry?: NodeTypeRegistry,
    doc?: DocumentState,
  ): NodeTransformCapabilities {
    const combinedPolicy: NodeTransformCapabilityPolicy | undefined =
      this.transformPolicies.size > 0
        ? (target, state) => {
            let canDrag = true;
            let canResize = true;
            let canRotate = true;
            let canPinch = true;
            for (const policy of this.transformPolicies) {
              const res = policy(target, state);
              if (!res) continue;
              if (res.canDrag === false) canDrag = false;
              if (res.canResize === false) canResize = false;
              if (res.canRotate === false) canRotate = false;
              if (res.canPinch === false) canPinch = false;
            }
            return { canDrag, canResize, canRotate, canPinch };
          }
        : undefined;
    return resolveNodeCapabilities(node, registry, combinedPolicy, doc);
  }

  private orderedDropTargets(): readonly DropTarget[] {
    const list = Array.from(this.dropTargets.values());
    // Sort highest priority first; later-registered wins ties
    return list
      .map((target, idx) => ({ target, idx }))
      .sort((a, b) => {
        const dp = (b.target.priority ?? 0) - (a.target.priority ?? 0);
        return dp !== 0 ? dp : b.idx - a.idx;
      })
      .map((entry) => entry.target);
  }

  /** Register a `DropTarget` and return an unregister callback. */
  registerDropTarget(target: DropTarget): () => void {
    this.dropTargets.set(target.id, target);
    return () => {
      if (this.activeHoveredDropTargetId === target.id) {
        this.activeHoveredDropTargetId = null;
      }
      this.dropTargets.delete(target.id);
    };
  }

  /** Notify drop targets of a moving drag bounds rectangle and optional node/pointer metadata. */
  dragNodeMove(bounds: Rect2D, info?: DragMoveInfo): void {
    const pt = info?.canvasPt ?? {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    };
    const ordered = this.orderedDropTargets();
    let topMatchedId: string | null = null;

    for (const target of ordered) {
      if (target.hitTest) {
        const matched = topMatchedId === null && target.hitTest(pt, bounds);
        if (matched) {
          topMatchedId = target.id;
          target.onDragMove?.(bounds, info);
        } else if (this.activeHoveredDropTargetId === target.id) {
          target.onDragLeave?.();
        }
      } else {
        target.onDragMove?.(bounds, info);
      }
    }
    this.activeHoveredDropTargetId = topMatchedId;
  }

  /** Dispatch a drop payload at `canvasPt` in priority order; returns `true` if handled. */
  dropNodeAt(payload: unknown, canvasPt: Point2D): boolean {
    const bounds =
      typeof payload === 'object' &&
      payload !== null &&
      'bounds' in payload &&
      typeof (payload as { bounds?: unknown }).bounds === 'object'
        ? ((payload as { bounds?: Rect2D }).bounds ?? undefined)
        : undefined;
    for (const target of this.orderedDropTargets()) {
      if (target.hitTest && !target.hitTest(canvasPt, bounds)) {
        continue;
      }
      if (target.handleDrop(payload, canvasPt)) {
        return true;
      }
    }
    return false;
  }

  /** Clear any active drag-hover state across drop targets. */
  clearDragHover(): void {
    this.activeHoveredDropTargetId = null;
    for (const target of this.dropTargets.values()) {
      target.onDragLeave?.();
    }
  }

  /** Set the active cursor hint. */
  setCursor(cursor: CursorHint): void {
    this.cursor$.set(cursor);
  }

  /** Set or clear the marquee selection rectangle in canvas coordinates. */
  setMarqueeRect(rect: Rect2D | null): void {
    this.marqueeRect$.set(rect);
  }

  /** Whether `gesturesPlugin` currently owns an active 2-finger node pinch. */
  get isNodePinchActive(): boolean {
    return this.nodePinchActive;
  }

  /** Track whether `gesturesPlugin` currently owns an active 2-finger node pinch. */
  setNodePinchActive(active: boolean): void {
    this.nodePinchActive = active;
  }

  /** Whether `gesturesPlugin` currently owns an active touch node transform gesture. */
  get isTouchNodeGestureActive(): boolean {
    return this.touchNodeGestureActive;
  }

  /** Track whether `gesturesPlugin` currently owns an active touch node transform gesture. */
  setTouchNodeGestureActive(active: boolean): void {
    this.touchNodeGestureActive = active;
  }

  /** Whether `zoomPanPlugin` has 1-finger touch viewport panning enabled. */
  get isTouchOneFingerPanActive(): boolean {
    return this.touchOneFingerPanActive;
  }

  /** Track whether `zoomPanPlugin` has 1-finger touch viewport panning enabled. */
  setTouchOneFingerPanActive(active: boolean): void {
    this.touchOneFingerPanActive = active;
  }
}
