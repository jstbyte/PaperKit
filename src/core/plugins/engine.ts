import { AssetStore } from '../assets/asset-store.ts';
import {
  DocumentStore,
  type DocumentStoreOptions,
} from '../document/document-store.ts';
import { NodeTypeRegistry } from '../document/node-registry.ts';
import {
  InteractionHost,
  type KeyInputEvent,
} from '../input/interaction-host.ts';
import { ViewportController } from '../input/viewport-controller.ts';
import { Observable } from '../observable.ts';
import type { OverlayProvider, RenderBackend } from '../render/types.ts';
import { ViewportHost, type AttachRendererOptions } from '../render/viewport-host.ts';
import {
  FilterRegistry,
  type CommandArgs,
  type CommandBus,
  type CommandReturn,
  type Disposable,
  type PluginContext,
  type PluginDefinition,
  type ShortcutSpec,
} from './types.ts';

/** Options for `createPaperEngine` / `new PaperEngine`. */
export interface PaperEngineOptions {
  readonly document?: Omit<DocumentStoreOptions, 'registry'>;
  readonly assets?: AssetStore;
  readonly registry?: NodeTypeRegistry;
  readonly filters?: FilterRegistry;
}

function normalizeKeyCombo(combo: string): string {
  const parts = combo
    .toLowerCase()
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const key = parts[parts.length - 1] ?? '';
  const mods = new Set(parts.slice(0, -1));
  const ordered: string[] = [];
  if (mods.has('mod') || mods.has('ctrl') || mods.has('cmd') || mods.has('meta')) {
    ordered.push('mod');
  }
  if (mods.has('shift')) ordered.push('shift');
  if (mods.has('alt')) ordered.push('alt');
  ordered.push(key);
  return ordered.join('+');
}

function eventToCombo(e: KeyInputEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('mod');
  if (e.shiftKey) parts.push('shift');
  if (e.altKey) parts.push('alt');
  parts.push(e.key.toLowerCase());
  return parts.join('+');
}

function runDisposersLifo(disposers: readonly Disposable[]): void {
  for (let i = disposers.length - 1; i >= 0; i--) {
    try {
      disposers[i]();
    } catch {
      // Ensure one failing disposer never blocks downstream LIFO cleanup.
    }
  }
}

/**
 * Headless PaperKit engine runtime coordinating `AssetStore`, `DocumentStore`,
 * `NodeTypeRegistry`, `FilterRegistry`, `ViewportController`, `InteractionHost`,
 * `CommandBus`, `ViewportHost`, and LIFO-disposed plugins.
 */
export class PaperEngine {
  readonly assets: AssetStore;
  readonly nodes: NodeTypeRegistry;
  readonly filters: FilterRegistry;
  readonly doc: DocumentStore;
  readonly viewport: ViewportController;
  readonly interaction: InteractionHost;
  readonly overlays$ = new Observable<readonly OverlayProvider[]>([]);
  readonly shortcuts$ = new Observable<readonly ShortcutSpec[]>([]);
  readonly commands: CommandBus;

  private readonly commandHandlers = new Map<string, (...args: unknown[]) => unknown>();
  private readonly pluginDisposers = new Map<string, Disposable[]>();
  private readonly pluginOrder: string[] = [];
  private readonly viewportHost: ViewportHost;
  private disposed = false;

  constructor(options: PaperEngineOptions = {}) {
    this.assets = options.assets ?? new AssetStore();
    this.nodes = options.registry ?? new NodeTypeRegistry();
    this.filters = options.filters ?? new FilterRegistry();
    this.doc = new DocumentStore(this.assets, {
      ...options.document,
      registry: this.nodes,
    });
    this.viewport = new ViewportController();
    this.interaction = new InteractionHost();

    this.viewportHost = new ViewportHost({
      doc$: this.doc.state$,
      viewport: this.viewport,
      interaction: this.interaction,
      assets: this.assets,
      registry: this.nodes,
      overlays$: this.overlays$,
    });

    this.commands = {
      register: <K extends string>(
        id: K,
        handler: (...args: CommandArgs<K>) => CommandReturn<K>,
      ): Disposable => {
        this.commandHandlers.set(id, handler as (...args: unknown[]) => unknown);
        return () => {
          if (this.commandHandlers.get(id) === handler) {
            this.commandHandlers.delete(id);
          }
        };
      },
      execute: <K extends string>(
        id: K,
        ...args: CommandArgs<K>
      ): CommandReturn<K> => {
        const fn = this.commandHandlers.get(id);
        if (!fn) {
          throw new Error(`PaperEngine command not registered: ${id}`);
        }
        return fn(...args) as CommandReturn<K>;
      },
      has: (id: string): boolean => this.commandHandlers.has(id),
      list: (): readonly string[] => Array.from(this.commandHandlers.keys()),
    };
  }

  /** Register and initialize a headless `PluginDefinition`. */
  use(plugin: PluginDefinition): this {
    if (this.disposed) {
      throw new Error('Cannot register plugin on a disposed PaperEngine');
    }
    if (this.pluginDisposers.has(plugin.id)) {
      this.unuse(plugin.id);
    }

    const disposers: Disposable[] = [];
    const track = (fn: Disposable): Disposable => {
      disposers.push(fn);
      return fn;
    };

    const ctx: PluginContext = {
      assets: this.assets,
      doc: this.doc,
      nodes: this.nodes,
      filters: this.filters,
      viewport: this.viewport,
      interaction: this.interaction,
      commands: {
        register: (id, handler) => track(this.commands.register(id, handler)),
        execute: (id, ...args) => this.commands.execute(id, ...args),
        has: (id) => this.commands.has(id),
        list: () => this.commands.list(),
      },
      render: {
        registerOverlay: (provider) => {
          this.overlays$.set([...this.overlays$.get(), provider]);
          return track(() => {
            this.overlays$.set(this.overlays$.get().filter((p) => p !== provider));
          });
        },
        requestRender: () => this.requestRender(),
      },
      shortcuts: {
        register: (spec) => {
          this.shortcuts$.set([...this.shortcuts$.get(), spec]);
          return track(() => {
            this.shortcuts$.set(this.shortcuts$.get().filter((s) => s !== spec));
          });
        },
      },
      onDom: (target, event, listener, options) => {
        target.addEventListener(event, listener, options);
        return track(() => {
          target.removeEventListener(event, listener, options);
        });
      },
      track,
    };

    try {
      const cleanup = plugin.setup(ctx);
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
      this.pluginDisposers.set(plugin.id, disposers);
      this.pluginOrder.push(plugin.id);
    } catch (err) {
      runDisposersLifo(disposers);
      throw err;
    }

    return this;
  }

  /** Register an ordered list of plugins. */
  useAll(plugins: readonly PluginDefinition[]): this {
    for (const p of plugins) {
      this.use(p);
    }
    return this;
  }

  /** Teardown and unregister a plugin by ID in LIFO order. */
  unuse(pluginId: string): boolean {
    const disposers = this.pluginDisposers.get(pluginId);
    if (!disposers) return false;
    this.pluginDisposers.delete(pluginId);
    const idx = this.pluginOrder.indexOf(pluginId);
    if (idx !== -1) this.pluginOrder.splice(idx, 1);
    runDisposersLifo(disposers);
    return true;
  }

  /** Check whether a plugin ID is currently active. */
  hasPlugin(pluginId: string): boolean {
    return this.pluginDisposers.has(pluginId);
  }

  /** Attach and initialize a `RenderBackend` onto `canvas`. */
  async attachRenderer(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    backend: RenderBackend,
    dprOrOptions?: number | AttachRendererOptions,
  ): Promise<void> {
    await this.viewportHost.attach(canvas, backend, dprOrOptions);
  }

  /** Detach and dispose the active `RenderBackend`. */
  detachRenderer(): void {
    this.viewportHost.detach();
  }

  /** Schedule a coalesced render pass. */
  requestRender(): void {
    this.viewportHost.requestRender();
  }

  /** Execute a synchronous render pass immediately. */
  renderNow(): void {
    this.viewportHost.renderNow();
  }

  /** Invalidate cached GPU resources for `nodeId`. */
  invalidateNode(nodeId: string): void {
    this.viewportHost.invalidateNode(nodeId);
  }

  /** Match and execute registered shortcuts for a keyboard event. */
  dispatchKeyDown(e: KeyInputEvent): boolean {
    if (e.targetIsEditable) return false;
    const activeModeId = this.interaction.activeMode$.get();
    if (activeModeId !== null) {
      const mode = this.interaction.getMode(activeModeId);
      if (mode?.onKeyDown?.(e)) {
        return true;
      }
    }
    const combo = eventToCombo(e);
    const list = this.shortcuts$.get();
    for (let i = list.length - 1; i >= 0; i--) {
      const spec = list[i];
      if (normalizeKeyCombo(spec.combo) !== combo) continue;
      if (spec.when && !spec.when()) continue;
      if (this.commands.has(spec.command)) {
        this.commands.execute(spec.command, ...(spec.args ?? []));
        return true;
      }
    }
    return false;
  }

  /** Tear down plugins in reverse registration order, detach renderer, and release assets. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      for (let i = this.pluginOrder.length - 1; i >= 0; i--) {
        const id = this.pluginOrder[i];
        const disposers = this.pluginDisposers.get(id);
        if (disposers) {
          runDisposersLifo(disposers);
        }
      }
    } finally {
      this.pluginDisposers.clear();
      this.pluginOrder.length = 0;
      this.commandHandlers.clear();
      this.viewportHost.dispose();
      this.doc.dispose();
    }
  }
}

/** Convenience factory creating a `PaperEngine` and registering `plugins`. */
export function createPaperEngine(
  plugins: readonly PluginDefinition[] = [],
  options: PaperEngineOptions = {},
): PaperEngine {
  const engine = new PaperEngine(options);
  engine.useAll(plugins);
  return engine;
}
