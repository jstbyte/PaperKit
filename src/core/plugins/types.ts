import type { AssetStore } from '../assets/asset-store.ts';
import type { DocumentStore } from '../document/document-store.ts';
import type { NodeTypeRegistry } from '../document/node-registry.ts';
import type { FilterEffect } from '../document/types.ts';
import type { InteractionHost } from '../input/interaction-host.ts';
import type { ViewportController } from '../input/viewport-controller.ts';
import type { OverlayProvider } from '../render/types.ts';

/** Cleanup callback returned by registrations and `ctx.track`. */
export type Disposable = () => void;

/**
 * Module-augmentable command signature map (`declare module 'paperkit/core'`).
 * Plugins add typed command entries here via module augmentation.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PaperKitCommandMap {}

/** Extract parameter tuple for a typed command in `PaperKitCommandMap`. */
export type CommandArgs<K extends string> = K extends keyof PaperKitCommandMap
  ? PaperKitCommandMap[K] extends (...args: infer A) => unknown
    ? A
    : readonly unknown[]
  : readonly unknown[];

/** Extract return type for a typed command in `PaperKitCommandMap`. */
export type CommandReturn<K extends string> = K extends keyof PaperKitCommandMap
  ? PaperKitCommandMap[K] extends (...args: never[]) => infer R
    ? R
    : unknown
  : unknown;

/** Typed command bus connecting headless plugins and host consumers. */
export interface CommandBus {
  register<K extends string>(
    id: K,
    handler: (...args: CommandArgs<K>) => CommandReturn<K>,
  ): Disposable;
  execute<K extends string>(id: K, ...args: CommandArgs<K>): CommandReturn<K>;
  has(id: string): boolean;
  list(): readonly string[];
}

/** Keyboard shortcut binding registered by a plugin. */
export interface ShortcutSpec {
  readonly combo: string;
  readonly command: string;
  readonly args?: readonly unknown[];
  readonly when?: () => boolean;
}

/** Descriptor for extensible non-destructive `FilterEffect` handlers. */
export interface FilterDescriptor {
  readonly kind: string;
  readonly label?: string;
}

/** Registry of built-in and custom `FilterEffect` descriptors. */
export class FilterRegistry {
  private readonly handlers = new Map<string, FilterDescriptor>();

  constructor() {
    this.register({ kind: 'curves', label: 'Curves' });
    this.register({ kind: 'color', label: 'Color Adjustments' });
  }

  /** Register a filter descriptor. */
  register(descriptor: FilterDescriptor): void {
    this.handlers.set(descriptor.kind, descriptor);
  }

  /** Check whether a filter kind is registered. */
  has(kind: string): boolean {
    return this.handlers.has(kind);
  }

  /** Look up a registered filter descriptor. */
  get(kind: string): FilterDescriptor | undefined {
    return this.handlers.get(kind);
  }

  /** Validate whether a `FilterEffect` matches a registered kind. */
  isSupported(effect: FilterEffect): boolean {
    return this.handlers.has(effect.kind);
  }
}

/** Headless context provided to each `PluginDefinition.setup(ctx)`. */
export interface PluginContext {
  readonly assets: AssetStore;
  readonly doc: DocumentStore;
  readonly nodes: NodeTypeRegistry;
  readonly filters: FilterRegistry;
  readonly viewport: ViewportController;
  readonly interaction: InteractionHost;
  readonly commands: CommandBus;
  readonly render: {
    registerOverlay(provider: OverlayProvider): Disposable;
    requestRender(): void;
  };
  readonly shortcuts: {
    register(spec: ShortcutSpec): Disposable;
  };
  readonly onDom: (
    target: EventTarget,
    event: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ) => Disposable;
  readonly track: (disposer: Disposable) => Disposable;
}

/** Headless plugin definition registered on `PaperEngine`. */
export interface PluginDefinition {
  readonly id: string;
  setup(ctx: PluginContext): void | Disposable;
}
