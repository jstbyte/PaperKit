/** Unsubscribe callback returned by `Observable.subscribe`. */
export type Unsubscribe = () => void;

/** Read-only reactive observable interface. */
export interface ReadonlyObservable<T> {
  get(): T;
  subscribe(listener: (value: T) => void, emitCurrent?: boolean): Unsubscribe;
}

interface BatchTarget {
  flush(): void;
}

let batchDepth = 0;
const pendingFlushes = new Set<BatchTarget>();

/**
 * Coalesce all `Observable` notifications triggered inside `fn` until
 * the outermost `batch` completes.
 */
export function batch(fn: () => void): void {
  batchDepth++;
  try {
    fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0 && pendingFlushes.size > 0) {
      const targets = Array.from(pendingFlushes);
      pendingFlushes.clear();
      for (const target of targets) {
        target.flush();
      }
    }
  }
}

/** Lightweight synchronous reactive container with batch coalescing. */
export class Observable<T> implements ReadonlyObservable<T>, BatchTarget {
  private value: T;
  private readonly listeners = new Set<(value: T) => void>();

  constructor(initial: T) {
    this.value = initial;
  }

  /** Return the current value. */
  get(): T {
    return this.value;
  }

  /** Update the value and notify subscribers (or defer until `batch()` ends). */
  set(next: T): void {
    if (Object.is(this.value, next)) {
      return;
    }
    this.value = next;
    if (batchDepth > 0) {
      pendingFlushes.add(this);
      return;
    }
    this.flush();
  }

  /** Compute and set the next value from the previous value. */
  update(fn: (prev: T) => T): void {
    this.set(fn(this.value));
  }

  /** Subscribe to changes; pass `emitCurrent = true` to invoke immediately. */
  subscribe(listener: (value: T) => void, emitCurrent: boolean = false): Unsubscribe {
    this.listeners.add(listener);
    if (emitCurrent) {
      listener(this.value);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Deliver the current value to all registered listeners. */
  flush(): void {
    const current = this.value;
    for (const listener of Array.from(this.listeners)) {
      listener(current);
    }
  }
}
