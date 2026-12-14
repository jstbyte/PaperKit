import type { AssetId, AssetStore } from '../assets/asset-store.ts';
import { NodeTypeRegistry } from './node-registry.ts';
import type { DocumentState, SceneNode } from './types.ts';

const DEFAULT_MAX_HISTORY = 50;

/** Collect every asset reference across all nodes (recursing into `GroupNode` children). */
export function collectStateAssetIds(
  state: DocumentState,
  registry: NodeTypeRegistry = new NodeTypeRegistry(),
): AssetId[] {
  const ids: AssetId[] = [];
  const visit = (node: SceneNode): void => {
    if (node.kind === 'group' && 'children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
      return;
    }
    for (const id of registry.collectAssetIds(node)) {
      ids.push(id);
    }
  };
  for (const node of state.nodes) {
    visit(node);
  }
  return ids;
}

/**
 * Snapshot undo/redo manager that retains `AssetStore` references for all
 * historical snapshots and releases them upon eviction or disposal.
 */
export class HistoryManager {
  private readonly assets: AssetStore;
  private readonly registry: NodeTypeRegistry;
  private readonly maxHistory: number;
  private undoStack: DocumentState[] = [];
  private redoStack: DocumentState[] = [];

  constructor(
    assets: AssetStore,
    maxHistory: number = DEFAULT_MAX_HISTORY,
    registry: NodeTypeRegistry = new NodeTypeRegistry(),
  ) {
    this.assets = assets;
    this.registry = registry;
    this.maxHistory = Number.isFinite(maxHistory)
      ? Math.max(0, Math.floor(maxHistory))
      : DEFAULT_MAX_HISTORY;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Acquire `AssetStore` references for all assets referenced by `state`. */
  retainState(state: DocumentState): void {
    for (const id of collectStateAssetIds(state, this.registry)) {
      this.assets.acquire(id);
    }
  }

  /** Release `AssetStore` references for all assets referenced by `state`. */
  releaseState(state: DocumentState): void {
    for (const id of collectStateAssetIds(state, this.registry)) {
      this.assets.release(id);
    }
  }

  /** Push a previously active state onto the undo stack, clearing redo and trimming history. */
  recordTransition(prevState: DocumentState): void {
    this.clearRedoStack();
    if (this.maxHistory === 0) {
      this.releaseState(prevState);
      return;
    }
    this.undoStack.push(prevState);
    this.trimUndoStack();
  }

  /** Acquire references for an independent snapshot and push it onto the undo stack. */
  commitSnapshot(snapshot: DocumentState): void {
    if (this.maxHistory === 0) {
      this.clearRedoStack();
      return;
    }
    this.retainState(snapshot);
    this.clearRedoStack();
    this.undoStack.push(snapshot);
    this.trimUndoStack();
  }

  /** Move `currentState` onto redo and return the popped undo state, or `null`. */
  undo(currentState: DocumentState): DocumentState | null {
    const prev = this.undoStack.pop();
    if (!prev) {
      return null;
    }
    this.redoStack.push(currentState);
    return prev;
  }

  /** Move `currentState` onto undo and return the popped redo state, or `null`. */
  redo(currentState: DocumentState): DocumentState | null {
    const next = this.redoStack.pop();
    if (!next) {
      return null;
    }
    if (this.maxHistory === 0) {
      this.releaseState(currentState);
    } else {
      this.undoStack.push(currentState);
      this.trimUndoStack();
    }
    return next;
  }

  /** Release all retained undo and redo snapshots and empty both stacks. */
  clear(): void {
    for (const state of this.undoStack) {
      this.releaseState(state);
    }
    this.undoStack = [];
    this.clearRedoStack();
  }

  private clearRedoStack(): void {
    for (const state of this.redoStack) {
      this.releaseState(state);
    }
    this.redoStack = [];
  }

  private trimUndoStack(): void {
    while (this.undoStack.length > this.maxHistory) {
      const evicted = this.undoStack.shift();
      if (evicted) {
        this.releaseState(evicted);
      }
    }
  }
}
