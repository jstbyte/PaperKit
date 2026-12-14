import type { Point2D, Rect2D } from '../../utils/geo.ts';
import type { DocumentState } from '../document/types.ts';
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

/** Plugin-registered drop target for dragged external or canvas payloads. */
export interface DropTarget {
  readonly id: string;
  onDragMove?(bounds: Rect2D): void;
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

  /** Register a `DropTarget` and return an unregister callback. */
  registerDropTarget(target: DropTarget): () => void {
    this.dropTargets.set(target.id, target);
    return () => {
      this.dropTargets.delete(target.id);
    };
  }

  /** Notify drop targets of a moving drag bounds rectangle. */
  dragNodeMove(bounds: Rect2D): void {
    for (const target of this.dropTargets.values()) {
      target.onDragMove?.(bounds);
    }
  }

  /** Dispatch a drop payload at `canvasPt`; returns `true` if handled. */
  dropNodeAt(payload: unknown, canvasPt: Point2D): boolean {
    for (const target of this.dropTargets.values()) {
      if (target.handleDrop(payload, canvasPt)) {
        return true;
      }
    }
    return false;
  }

  /** Clear any active drag-hover state across drop targets. */
  clearDragHover(): void {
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
}
