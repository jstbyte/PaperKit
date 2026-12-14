import type { Rect2D } from '../../utils/geo.ts';
import type { AssetStore } from '../assets/asset-store.ts';
import type { NodeTypeRegistry } from '../document/node-registry.ts';
import {
  computeNodesBounds,
  getInteractiveSelectedNodes,
  type DocumentState,
  type SceneNode,
} from '../document/types.ts';
import { getCachedNodeAabb, rectsIntersect } from '../input/hit-test.ts';
import type { InteractionHost } from '../input/interaction-host.ts';
import type { ViewportController } from '../input/viewport-controller.ts';
import type { Observable, Unsubscribe } from '../observable.ts';
import type {
  OverlayPrimitive,
  OverlayProvider,
  RenderBackend,
  RenderFrame,
  SelectionOverlayState,
} from './types.ts';

/** Compute a node's world-space AABB expanded by stroke half-width and drop-shadow extent. */
export function computeNodePaddedAabb(node: SceneNode): Rect2D {
  const aabb = getCachedNodeAabb(node);
  const strokePad = (node.stroke?.width ?? 0) / 2;
  const sh = node.shadow;
  const blurPad = sh ? Math.max(0, sh.blur) * 1.5 : 0;
  const padLeft = strokePad + (sh ? Math.max(0, blurPad - sh.offsetX) : 0);
  const padRight = strokePad + (sh ? Math.max(0, blurPad + sh.offsetX) : 0);
  const padTop = strokePad + (sh ? Math.max(0, blurPad - sh.offsetY) : 0);
  const padBottom = strokePad + (sh ? Math.max(0, blurPad + sh.offsetY) : 0);
  if (padLeft <= 0 && padRight <= 0 && padTop <= 0 && padBottom <= 0) {
    return aabb;
  }
  return {
    x: aabb.x - padLeft,
    y: aabb.y - padTop,
    width: aabb.width + padLeft + padRight,
    height: aabb.height + padTop + padBottom,
  };
}

/** Cull invisible or off-screen nodes against `visibleRect` using cached AABBs. */
export function cullVisibleNodes(
  nodes: readonly SceneNode[],
  visibleRect: Rect2D,
): readonly SceneNode[] {
  const out: SceneNode[] = [];
  for (const node of nodes) {
    if (!node.visible) continue;
    const paddedAabb = computeNodePaddedAabb(node);
    if (rectsIntersect(paddedAabb, visibleRect)) {
      out.push(node);
    }
  }
  return out;
}

function buildSelectionOverlay(
  doc: DocumentState,
  registry: NodeTypeRegistry,
  interaction: InteractionHost,
): SelectionOverlayState | null {
  const selected = getInteractiveSelectedNodes(doc);
  if (selected.length === 0) return null;
  const showHandles = selected.every(
    (n) => interaction.getNodeCapabilities(n, registry, doc).canResize,
  );
  if (selected.length === 1) {
    const n = selected[0];
    return {
      bounds: { x: n.x, y: n.y, width: n.width, height: n.height },
      rotationDeg: n.rotationDeg,
      nodeIds: [n.id],
      showHandles,
    };
  }
  const union = computeNodesBounds(selected);
  if (!union) return null;
  return {
    bounds: union,
    rotationDeg: 0,
    nodeIds: selected.map((n) => n.id),
    showHandles,
  };
}

/** Options for `ViewportHost.attach` and `PaperEngine.attachRenderer`. */
export interface AttachRendererOptions {
  readonly dpr?: number;
  readonly maxDpr?: number;
}

/**
 * Coordinates render scheduling (`requestAnimationFrame` / microtask fallback),
 * viewport culling, overlay evaluation, and active `RenderBackend` lifecycle.
 */
export class ViewportHost {
  private readonly doc$: Observable<DocumentState>;
  private readonly viewport: ViewportController;
  private readonly interaction: InteractionHost;
  private readonly assets: AssetStore;
  private readonly registry: NodeTypeRegistry;
  private readonly overlays$: Observable<readonly OverlayProvider[]>;

  private backend: RenderBackend | null = null;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private dpr = 1;
  private unsubscribers: Unsubscribe[] = [];
  private rafHandle: number | null = null;
  private microtaskScheduled = false;
  private attachSeq = 0;
  private disposed = false;

  constructor(deps: {
    readonly doc$: Observable<DocumentState>;
    readonly viewport: ViewportController;
    readonly interaction: InteractionHost;
    readonly assets: AssetStore;
    readonly registry: NodeTypeRegistry;
    readonly overlays$: Observable<readonly OverlayProvider[]>;
  }) {
    this.doc$ = deps.doc$;
    this.viewport = deps.viewport;
    this.interaction = deps.interaction;
    this.assets = deps.assets;
    this.registry = deps.registry;
    this.overlays$ = deps.overlays$;
  }

  /** Initialize and attach a `RenderBackend` to `canvas`. */
  async attach(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    backend: RenderBackend,
    dprOrOptions?: number | AttachRendererOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error('Cannot attach renderer to disposed ViewportHost');
    }
    const token = ++this.attachSeq;
    this.detach();
    const defaultDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const rawDpr =
      typeof dprOrOptions === 'number' ? dprOrOptions : (dprOrOptions?.dpr ?? defaultDpr);
    const maxDpr = typeof dprOrOptions === 'object' ? dprOrOptions?.maxDpr : undefined;
    const safeRaw = Number.isFinite(rawDpr) ? rawDpr : defaultDpr;
    const clamped = maxDpr !== undefined ? Math.min(safeRaw, Math.max(1, maxDpr)) : safeRaw;
    this.dpr = Math.max(1, clamped);
    this.canvas = canvas;
    await backend.init(canvas, this.assets, this.registry);
    if (this.disposed || token !== this.attachSeq) {
      backend.dispose();
      return;
    }
    this.backend = backend;

    this.unsubscribers = [
      this.doc$.subscribe(() => this.requestRender()),
      this.viewport.state$.subscribe(() => this.requestRender()),
      this.interaction.marqueeRect$.subscribe(() => this.requestRender()),
      this.overlays$.subscribe(() => this.requestRender()),
    ];
    this.requestRender();
  }

  /** Detach and dispose the current `RenderBackend`, if attached. */
  detach(): void {
    this.cancelScheduled();
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    if (this.backend) {
      this.backend.dispose();
      this.backend = null;
    }
    this.canvas = null;
  }

  /** Schedule a coalesced render on the next animation frame (or microtask in Node). */
  requestRender(): void {
    if (this.disposed || !this.backend) return;
    if (typeof requestAnimationFrame === 'function') {
      if (this.rafHandle !== null) return;
      this.rafHandle = requestAnimationFrame(() => {
        this.rafHandle = null;
        this.renderNow();
      });
      return;
    }
    const scheduled = this.microtaskScheduled;
    this.microtaskScheduled = true;
    if (!scheduled) {
      queueMicrotask(() => {
        if (!this.microtaskScheduled) return;
        this.microtaskScheduled = false;
        this.renderNow();
      });
    }
  }

  /** Synchronously build a `RenderFrame` and invoke `backend.renderFrame`. */
  renderNow(): void {
    this.cancelScheduled();
    if (this.disposed || !this.backend) return;
    const doc = this.doc$.get();
    const vpMatrix = this.viewport.matrix;
    const visibleRect = this.viewport.getVisibleCanvasRect();
    const visibleNodes = cullVisibleNodes(doc.nodes, visibleRect);

    const providers = this.overlays$.get();
    const overlaysBefore: OverlayPrimitive[] = [];
    const overlaysAfter: OverlayPrimitive[] = [];
    for (const provider of providers) {
      const before = provider(doc, vpMatrix, 'before-nodes');
      if (before.length > 0) overlaysBefore.push(...before);
      const after = provider(doc, vpMatrix, 'after-nodes');
      if (after.length > 0) overlaysAfter.push(...after);
    }

    const frame: RenderFrame = {
      doc,
      visibleNodes,
      viewport: vpMatrix,
      width: this.viewport.width,
      height: this.viewport.height,
      dpr: this.dpr,
      overlaysBefore,
      overlaysAfter,
      marqueeRect: this.interaction.marqueeRect$.get(),
      selectionOverlay: buildSelectionOverlay(doc, this.registry, this.interaction),
    };

    this.backend.renderFrame(frame);
  }

  /** Notify the active backend to invalidate cached GPU resources for `nodeId`. */
  invalidateNode(nodeId: string): void {
    this.backend?.invalidateNode(nodeId);
    this.requestRender();
  }

  /** Return the currently attached `RenderBackend`, if any. */
  get activeBackend(): RenderBackend | null {
    return this.backend;
  }

  /** Return the currently attached canvas, if any. */
  get activeCanvas(): HTMLCanvasElement | OffscreenCanvas | null {
    return this.canvas;
  }

  /** Permanently dispose the host and any attached backend. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
  }

  private cancelScheduled(): void {
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    this.microtaskScheduled = false;
  }
}
