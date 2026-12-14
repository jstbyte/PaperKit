import { composeNodeMatrix, transformPoint } from '../../utils/matrix.ts';
import { DEFAULT_DPI, clampDpi } from '../../utils/units.ts';
import type { AssetStore } from '../assets/asset-store.ts';
import { Observable, batch } from '../observable.ts';
import { HistoryManager } from './history.ts';
import { NodeTypeRegistry } from './node-registry.ts';
import {
  computeNodesBounds,
  createDefaultDocumentState,
  createDefaultPageSurface,
  type DocumentState,
  type GroupNode,
  type PageSurface,
  type SceneNode,
} from './types.ts';

/** Hook invoked during `DocumentStore.setDpi` to scale plugin/app metadata or custom fields. */
export type DpiScaleHook = (
  doc: DocumentState,
  scale: number,
  prevDpi: number,
  nextDpi: number,
) => DocumentState;

/** Options for constructing a `DocumentStore`. */
export interface DocumentStoreOptions {
  readonly maxHistory?: number;
  readonly initialDpi?: number;
  readonly surfaceMode?: 'paged' | 'infinite';
  readonly initialPages?: readonly PageSurface[];
  readonly initialNodes?: readonly SceneNode[];
  readonly registry?: NodeTypeRegistry;
}

const DEFAULT_DUPLICATE_OFFSET = { dx: 20, dy: 20 } as const;

let idFallbackCounter = 0;

function createUniqueId(prefix: string, existing: ReadonlySet<string>): string {
  for (;;) {
    let candidate: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      candidate = `${prefix}-${crypto.randomUUID()}`;
    } else {
      idFallbackCounter += 1;
      candidate = `${prefix}-${idFallbackCounter}`;
    }
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
}

function collectNodeIds(nodes: readonly SceneNode[], out: Set<string>): void {
  for (const node of nodes) {
    out.add(node.id);
    if (node.kind === 'group' && 'children' in node && Array.isArray(node.children)) {
      collectNodeIds(node.children, out);
    }
  }
}

function cloneNodeWithNewIds(node: SceneNode, usedIds: Set<string>): SceneNode {
  const nextId = createUniqueId(node.kind, usedIds);
  usedIds.add(nextId);
  if (node.kind === 'group' && 'children' in node && Array.isArray(node.children)) {
    return {
      ...node,
      id: nextId,
      children: node.children.map((child) => cloneNodeWithNewIds(child, usedIds)),
    };
  }
  return {
    ...node,
    id: nextId,
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scalePageForDpi(page: PageSurface, scale: number): PageSurface {
  return {
    ...page,
    x: page.x * scale,
    y: page.y * scale,
    width: page.width * scale,
    height: page.height * scale,
    margin: page.margin * scale,
    bleed: page.bleed !== undefined ? page.bleed * scale : undefined,
  };
}

/**
 * Pixel-canonical document state store supporting multi-page & infinite surfaces,
 * hierarchical `GroupNode`s, CoW `AssetStore` ref-counting, undo/redo history, and
 * extensible DPI scaling hooks.
 */
export class DocumentStore {
  readonly state$: Observable<DocumentState>;
  readonly canUndo$: Observable<boolean>;
  readonly canRedo$: Observable<boolean>;

  private readonly registry: NodeTypeRegistry;
  private readonly history: HistoryManager;
  private readonly dpiHooks = new Set<DpiScaleHook>();
  private disposed = false;

  constructor(assets: AssetStore, options: DocumentStoreOptions = {}) {
    this.registry = options.registry ?? new NodeTypeRegistry();
    this.history = new HistoryManager(assets, options.maxHistory, this.registry);

    const initialDpi = clampDpi(options.initialDpi ?? DEFAULT_DPI);
    const initialState = createDefaultDocumentState({
      dpi: initialDpi,
      surfaceMode: options.surfaceMode ?? 'paged',
      pages: options.initialPages,
      nodes: options.initialNodes,
    });
    if (initialState.nodes.length > 0) {
      this.history.retainState(initialState);
    }

    this.state$ = new Observable<DocumentState>(initialState);
    this.canUndo$ = new Observable<boolean>(false);
    this.canRedo$ = new Observable<boolean>(false);
  }

  /** Register a plugin hook called during `setDpi` to scale custom node/page metadata. */
  registerDpiScaleHook(hook: DpiScaleHook): () => void {
    this.dpiHooks.add(hook);
    return () => {
      this.dpiHooks.delete(hook);
    };
  }

  /** Change document DPI and scale canonical pixel geometry so physical sizes remain constant. */
  setDpi(dpi: number, recordHistory: boolean = true): void {
    if (this.disposed) return;
    const nextDpi = clampDpi(dpi);
    const prev = this.state$.get();
    if (nextDpi === prev.dpi) return;

    const scale = nextDpi / prev.dpi;
    let nextState: DocumentState = {
      ...prev,
      dpi: nextDpi,
      pages: prev.pages.map((p) => scalePageForDpi(p, scale)),
      nodes: prev.nodes.map((n) => this.registry.scaleNodeForDpi(n, scale)),
    };
    for (const hook of this.dpiHooks) {
      nextState = hook(nextState, scale, prev.dpi, nextDpi);
    }
    this.applyState(nextState, recordHistory);
  }

  /** Switch between `'paged'` and `'infinite'` canvas surface modes. */
  setSurfaceMode(mode: 'paged' | 'infinite', recordHistory: boolean = true): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    if (prev.surfaceMode === mode) return;
    const pages =
      mode === 'paged' && prev.pages.length === 0
        ? [createDefaultPageSurface()]
        : prev.pages;
    const activePageId =
      mode === 'infinite'
        ? null
        : (prev.activePageId ?? pages[0]?.id ?? null);
    this.applyState(
      { ...prev, surfaceMode: mode, pages, activePageId },
      recordHistory,
    );
  }

  /** Add a new `PageSurface` and optionally make it active. */
  addPage(
    overrides: Partial<PageSurface> = {},
    activate: boolean = true,
    recordHistory: boolean = true,
  ): PageSurface {
    const prev = this.state$.get();
    const used = new Set(prev.pages.map((p) => p.id));
    const id = overrides.id ?? createUniqueId('page', used);
    const page = createDefaultPageSurface({
      ...overrides,
      id,
      name: overrides.name ?? `Page ${prev.pages.length + 1}`,
    });
    if (this.disposed) return page;
    this.applyState(
      {
        ...prev,
        pages: [...prev.pages, page],
        activePageId: activate ? page.id : prev.activePageId,
      },
      recordHistory,
    );
    return page;
  }

  /** Update a page by ID. */
  updatePage(
    pageId: string,
    updater: (page: PageSurface) => PageSurface,
    recordHistory: boolean = true,
  ): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    const idx = prev.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const target = prev.pages[idx];
    const updated = updater(target);
    if (updated === target) return;
    const nextPages = prev.pages.slice();
    nextPages[idx] = updated;
    this.applyState({ ...prev, pages: nextPages }, recordHistory);
  }

  /** Remove a page by ID and adjust `activePageId` cleanly. */
  removePage(pageId: string, recordHistory: boolean = true): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    const nextPages = prev.pages.filter((p) => p.id !== pageId);
    if (nextPages.length === prev.pages.length) return;
    const activePageId =
      prev.activePageId === pageId ? (nextPages[0]?.id ?? null) : prev.activePageId;
    this.applyState({ ...prev, pages: nextPages, activePageId }, recordHistory);
  }

  /** Set the active page ID without creating an undo history entry. */
  setActivePage(pageId: string | null): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    if (pageId !== null && !prev.pages.some((p) => p.id === pageId)) {
      return;
    }
    if (prev.activePageId === pageId) return;
    this.state$.set({ ...prev, activePageId: pageId });
  }

  /** Append nodes to the document (skipping duplicate IDs) and optionally select them. */
  addNodes(
    nodes: readonly SceneNode[],
    select: boolean = true,
    recordHistory: boolean = true,
  ): void {
    if (this.disposed || nodes.length === 0) return;
    const prev = this.state$.get();
    const seen = new Set(prev.nodes.map((n) => n.id));
    const unique: SceneNode[] = [];
    for (const node of nodes) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        unique.push(node);
      }
    }
    if (unique.length === 0) return;
    const selectedIds = select ? unique.map((n) => n.id) : prev.selectedIds;
    this.applyState(
      {
        ...prev,
        nodes: [...prev.nodes, ...unique],
        selectedIds,
      },
      recordHistory,
    );
  }

  /** Update a single top-level node by ID. */
  updateNode(
    id: string,
    updater: (node: SceneNode) => SceneNode,
    recordHistory: boolean = true,
  ): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    const idx = prev.nodes.findIndex((n) => n.id === id);
    if (idx === -1) return;
    const target = prev.nodes[idx];
    const updated = updater(target);
    if (updated === target) return;
    const nextNodes = prev.nodes.slice();
    nextNodes[idx] = updated;
    this.applyState({ ...prev, nodes: nextNodes }, recordHistory);
  }

  /** Update all matching top-level nodes in a single history step. */
  updateNodes(
    ids: readonly string[],
    updater: (node: SceneNode) => SceneNode,
    recordHistory: boolean = true,
  ): void {
    if (this.disposed || ids.length === 0) return;
    const idSet = new Set(ids);
    const prev = this.state$.get();
    let changed = false;
    const nextNodes = prev.nodes.map((node) => {
      if (!idSet.has(node.id)) return node;
      const updated = updater(node);
      if (updated !== node) changed = true;
      return updated;
    });
    if (!changed) return;
    this.applyState({ ...prev, nodes: nextNodes }, recordHistory);
  }

  /** Duplicate matching nodes (preserving CoW asset references) with an offset. */
  duplicateNodes(
    ids: readonly string[],
    offset?: { readonly dx: number; readonly dy: number },
    recordHistory: boolean = true,
  ): readonly SceneNode[] {
    if (this.disposed || ids.length === 0) return [];
    const idSet = new Set(ids);
    const prev = this.state$.get();
    const dx = offset?.dx ?? DEFAULT_DUPLICATE_OFFSET.dx;
    const dy = offset?.dy ?? DEFAULT_DUPLICATE_OFFSET.dy;
    const usedIds = new Set<string>();
    collectNodeIds(prev.nodes, usedIds);

    const duplicates: SceneNode[] = [];
    for (const node of prev.nodes) {
      if (!idSet.has(node.id)) continue;
      const cloned = cloneNodeWithNewIds(node, usedIds);
      duplicates.push({
        ...cloned,
        x: cloned.x + dx,
        y: cloned.y + dy,
      });
    }
    if (duplicates.length === 0) return [];

    this.applyState(
      {
        ...prev,
        nodes: [...prev.nodes, ...duplicates],
        selectedIds: duplicates.map((n) => n.id),
      },
      recordHistory,
    );
    return duplicates;
  }

  /** Delete matching top-level nodes and prune them from selection. */
  deleteNodes(ids: readonly string[], recordHistory: boolean = true): void {
    if (this.disposed || ids.length === 0) return;
    const idSet = new Set(ids);
    const prev = this.state$.get();
    const nextNodes = prev.nodes.filter((n) => !idSet.has(n.id));
    if (nextNodes.length === prev.nodes.length) return;
    const selectedIds = prev.selectedIds.filter((id) => !idSet.has(id));
    this.applyState({ ...prev, nodes: nextNodes, selectedIds }, recordHistory);
  }

  /** Move a node to `toIndex` within the top-level z-order stack. */
  reorderNode(
    id: string,
    toIndex: number,
    recordHistory: boolean = true,
  ): void {
    if (this.disposed || !Number.isFinite(toIndex)) return;
    const prev = this.state$.get();
    const fromIndex = prev.nodes.findIndex((n) => n.id === id);
    if (fromIndex === -1) return;
    const clamped = Math.max(0, Math.min(prev.nodes.length - 1, Math.trunc(toIndex)));
    if (clamped === fromIndex) return;
    const nextNodes = prev.nodes.slice();
    const [moved] = nextNodes.splice(fromIndex, 1);
    nextNodes.splice(clamped, 0, moved);
    this.applyState({ ...prev, nodes: nextNodes }, recordHistory);
  }

  /** Group matching top-level nodes into an atomic `GroupNode` in group-local coordinates. */
  groupNodes(
    ids: readonly string[],
    groupId?: string,
    recordHistory: boolean = true,
  ): GroupNode | null {
    if (this.disposed || ids.length === 0) return null;
    const idSet = new Set(ids);
    const prev = this.state$.get();
    const matched = prev.nodes.filter((n) => idSet.has(n.id));
    if (matched.length < 2) return null;

    const bounds = computeNodesBounds(matched);
    if (!bounds) return null;

    const usedIds = new Set<string>();
    collectNodeIds(prev.nodes, usedIds);
    const id = groupId ?? createUniqueId('group', usedIds);

    const children: SceneNode[] = matched.map((n) => ({
      ...n,
      x: n.x - bounds.x,
      y: n.y - bounds.y,
    }));

    const group: GroupNode = {
      id,
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      blendMode: 'normal',
      stroke: null,
      children,
    };

    const insertIdx = prev.nodes.findIndex((n) => idSet.has(n.id));
    const remaining = prev.nodes.filter((n) => !idSet.has(n.id));
    remaining.splice(Math.max(0, insertIdx), 0, group);

    this.applyState(
      { ...prev, nodes: remaining, selectedIds: [group.id] },
      recordHistory,
    );
    return group;
  }

  /** Flatten a `GroupNode` back into top-level nodes preserving world transforms. */
  ungroupNode(groupId: string, recordHistory: boolean = true): readonly SceneNode[] {
    if (this.disposed) return [];
    const prev = this.state$.get();
    const idx = prev.nodes.findIndex((n) => n.id === groupId);
    if (idx === -1) return [];
    const target = prev.nodes[idx];
    if (target.kind !== 'group' || !('children' in target)) return [];

    const group = target as GroupNode;
    const groupMat = composeNodeMatrix(group);
    const ungrouped: SceneNode[] = group.children.map((child) => {
      const childCenterLocal = {
        x: child.x + child.width / 2,
        y: child.y + child.height / 2,
      };
      const worldCenter = transformPoint(groupMat, childCenterLocal);
      const flipParity = group.flipX !== group.flipY;
      const worldRot = (flipParity ? -child.rotationDeg : child.rotationDeg) + group.rotationDeg;
      return {
        ...child,
        x: worldCenter.x - child.width / 2,
        y: worldCenter.y - child.height / 2,
        rotationDeg: worldRot,
        flipX: child.flipX !== group.flipX,
        flipY: child.flipY !== group.flipY,
        opacity: child.opacity * group.opacity,
      };
    });

    const nextNodes = prev.nodes.slice();
    nextNodes.splice(idx, 1, ...ungrouped);

    this.applyState(
      {
        ...prev,
        nodes: nextNodes,
        selectedIds: ungrouped.map((n) => n.id),
      },
      recordHistory,
    );
    return ungrouped;
  }

  /** Replace selection without creating an undo history entry. */
  setSelection(ids: readonly string[]): void {
    if (this.disposed) return;
    const prev = this.state$.get();
    const validIds = new Set(prev.nodes.map((n) => n.id));
    const seen = new Set<string>();
    const nextSelected: string[] = [];
    for (const id of ids) {
      if (validIds.has(id) && !seen.has(id)) {
        seen.add(id);
        nextSelected.push(id);
      }
    }
    if (arraysEqual(prev.selectedIds, nextSelected)) return;
    this.state$.set({ ...prev, selectedIds: nextSelected });
  }

  /** Commit an explicit prior state (or current state) onto the undo stack. */
  commitSnapshot(prevState?: DocumentState): void {
    if (this.disposed) return;
    const snapshot = prevState ?? this.state$.get();
    this.history.commitSnapshot(snapshot);
    this.syncHistoryFlags();
  }

  /** Undo the last recorded transition. */
  undo(): boolean {
    if (this.disposed) return false;
    const prev = this.history.undo(this.state$.get());
    if (!prev) return false;
    batch(() => {
      this.state$.set(prev);
      this.syncHistoryFlags();
    });
    return true;
  }

  /** Redo the last undone transition. */
  redo(): boolean {
    if (this.disposed) return false;
    const next = this.history.redo(this.state$.get());
    if (!next) return false;
    batch(() => {
      this.state$.set(next);
      this.syncHistoryFlags();
    });
    return true;
  }

  /** Release all asset references held by live state and history stacks. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.history.releaseState(this.state$.get());
    this.history.clear();
    this.dpiHooks.clear();
    this.syncHistoryFlags();
  }

  private applyState(nextState: DocumentState, recordHistory: boolean): void {
    const prevState = this.state$.get();
    // Retain new state's assets before releasing previous state so shared assets stay >= 1.
    this.history.retainState(nextState);
    if (recordHistory) {
      this.history.recordTransition(prevState);
    } else {
      this.history.releaseState(prevState);
    }
    batch(() => {
      this.state$.set(nextState);
      this.syncHistoryFlags();
    });
  }

  private syncHistoryFlags(): void {
    this.canUndo$.set(this.history.canUndo);
    this.canRedo$.set(this.history.canRedo);
  }
}
