import { clampDpi, DEFAULT_DPI } from '../../utils/units.ts';
import { NodeTypeRegistry } from './node-registry.ts';
import {
  createDefaultPageSurface,
  type CustomNode,
  type DocumentState,
  type GroupNode,
  type PageSurface,
  type SceneNode,
} from './types.ts';

/** Versioned JSON document payload (v1). */
export interface SerializedDocumentV1 {
  readonly schemaVersion: 1;
  readonly dpi: number;
  readonly surfaceMode: 'paged' | 'infinite';
  readonly pages: readonly PageSurface[];
  readonly activePageId: string | null;
  readonly nodes: readonly unknown[];
  readonly selectedIds: readonly string[];
}

/** Extensible serialization and hydration hooks for custom nodes. */
export interface CodecOptions {
  readonly registry?: NodeTypeRegistry;
  readonly serializeNode?: (node: SceneNode) => unknown;
  readonly hydrateNode?: (raw: unknown) => SceneNode | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function hydratePage(raw: unknown, index: number): PageSurface | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  return createDefaultPageSurface({
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : `Page ${index + 1}`,
    x: asFinite(raw.x, 0),
    y: asFinite(raw.y, 0),
    width: Math.max(1, asFinite(raw.width, 2480)),
    height: Math.max(1, asFinite(raw.height, 3508)),
    margin: Math.max(0, asFinite(raw.margin, 0)),
    bleed: typeof raw.bleed === 'number' && Number.isFinite(raw.bleed) ? raw.bleed : undefined,
    backgroundColor:
      typeof raw.backgroundColor === 'string' || raw.backgroundColor === null
        ? raw.backgroundColor
        : '#ffffff',
  });
}

function hasValidBaseFields(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.id === 'string' &&
    typeof raw.kind === 'string' &&
    typeof raw.width === 'number' &&
    typeof raw.height === 'number' &&
    Number.isFinite(raw.width) &&
    Number.isFinite(raw.height)
  );
}

function hydrateNodeRecursive(
  raw: unknown,
  options: CodecOptions,
  registry: NodeTypeRegistry,
): SceneNode | null {
  if (!isRecord(raw)) return null;
  if (options.hydrateNode) {
    const custom = options.hydrateNode(raw);
    if (custom) return custom;
  }
  if (!hasValidBaseFields(raw)) return null;

  const kind = raw.kind as string;
  if (kind === 'group') {
    const rawChildren = Array.isArray(raw.children) ? raw.children : [];
    const children: SceneNode[] = [];
    for (const c of rawChildren) {
      const hydrated = hydrateNodeRecursive(c, options, registry);
      if (hydrated) children.push(hydrated);
    }
    const groupNode: GroupNode = {
      ...(raw as unknown as GroupNode),
      children,
    };
    return groupNode;
  }

  if (kind === 'image' || kind === 'path' || kind === 'shape') {
    return raw as unknown as SceneNode;
  }

  if (registry.has(kind) || isRecord(raw.data)) {
    const customNode: CustomNode = {
      ...(raw as unknown as CustomNode),
      data: isRecord(raw.data) ? raw.data : {},
    };
    return customNode;
  }

  return null;
}

/** Serialize a `DocumentState` into a versioned JSON-compatible `SerializedDocumentV1` object. */
export function serializeDocument(
  doc: DocumentState,
  options: CodecOptions = {},
): SerializedDocumentV1 {
  const serializeNode = options.serializeNode;
  const nodes = serializeNode
    ? doc.nodes.map((n) => serializeNode(n))
    : doc.nodes.map((n) => n);

  return {
    schemaVersion: 1,
    dpi: clampDpi(doc.dpi),
    surfaceMode: doc.surfaceMode,
    pages: doc.pages,
    activePageId: doc.activePageId,
    nodes,
    selectedIds: doc.selectedIds,
  };
}

/** Deserialize and validate a `SerializedDocumentV1` payload into a canonical `DocumentState`. */
export function deserializeDocument(
  raw: unknown,
  options: CodecOptions = {},
): DocumentState {
  if (!isRecord(raw)) {
    throw new Error('Invalid PaperKit document: expected object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported PaperKit document schemaVersion: ${String(raw.schemaVersion)}`);
  }

  const registry = options.registry ?? new NodeTypeRegistry();
  const dpi = clampDpi(typeof raw.dpi === 'number' ? raw.dpi : DEFAULT_DPI);
  const surfaceMode = raw.surfaceMode === 'infinite' ? 'infinite' : 'paged';

  const pages: PageSurface[] = [];
  if (Array.isArray(raw.pages)) {
    for (let i = 0; i < raw.pages.length; i++) {
      const page = hydratePage(raw.pages[i], i);
      if (page) pages.push(page);
    }
  }
  if (surfaceMode === 'paged' && pages.length === 0) {
    pages.push(createDefaultPageSurface());
  }

  const rawActiveId = typeof raw.activePageId === 'string' ? raw.activePageId : null;
  const activePageId =
    surfaceMode === 'infinite'
      ? null
      : pages.some((p) => p.id === rawActiveId)
        ? rawActiveId
        : (pages[0]?.id ?? null);

  const nodes: SceneNode[] = [];
  if (Array.isArray(raw.nodes)) {
    for (const item of raw.nodes) {
      const hydrated = hydrateNodeRecursive(item, options, registry);
      if (hydrated) nodes.push(hydrated);
    }
  }

  const validIds = new Set(nodes.map((n) => n.id));
  const selectedIds = Array.isArray(raw.selectedIds)
    ? raw.selectedIds.filter((id): id is string => typeof id === 'string' && validIds.has(id))
    : [];

  return {
    dpi,
    surfaceMode,
    pages,
    activePageId,
    nodes,
    selectedIds,
  };
}
