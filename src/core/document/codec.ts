import type { HomographyMatrix } from '../../utils/geo.ts';
import { clampDpi, DEFAULT_DPI } from '../../utils/units.ts';
import { NodeTypeRegistry } from './node-registry.ts';
import {
  createDefaultPageSurface,
  type CustomNode,
  type DocumentState,
  type GradientStop,
  type GroupNode,
  type PageSurface,
  type Paint,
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

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function sanitizeGradientStops(raw: unknown): GradientStop[] {
  if (!Array.isArray(raw)) return [];
  const stops: GradientStop[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.color !== 'string') continue;
    const opacity =
      typeof item.opacity === 'number' && Number.isFinite(item.opacity)
        ? clamp01(item.opacity)
        : undefined;
    stops.push({
      offset: clamp01(asFinite(item.offset, 0)),
      color: item.color,
      ...(opacity !== undefined ? { opacity } : {}),
    });
  }
  return stops;
}

function sanitizePaint(raw: unknown): Paint | null {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null;
  const opacity =
    typeof raw.opacity === 'number' && Number.isFinite(raw.opacity)
      ? clamp01(raw.opacity)
      : undefined;

  if (raw.kind === 'solid' && typeof raw.color === 'string') {
    return {
      kind: 'solid',
      color: raw.color,
      ...(opacity !== undefined ? { opacity } : {}),
    };
  }
  if (raw.kind === 'linear-gradient') {
    return {
      kind: 'linear-gradient',
      x0: asFinite(raw.x0, 0),
      y0: asFinite(raw.y0, 0),
      x1: asFinite(raw.x1, 1),
      y1: asFinite(raw.y1, 0),
      stops: sanitizeGradientStops(raw.stops),
      ...(opacity !== undefined ? { opacity } : {}),
    };
  }
  if (raw.kind === 'radial-gradient') {
    return {
      kind: 'radial-gradient',
      cx: asFinite(raw.cx, 0.5),
      cy: asFinite(raw.cy, 0.5),
      r: Math.max(0, asFinite(raw.r, 0.5)),
      stops: sanitizeGradientStops(raw.stops),
      ...(opacity !== undefined ? { opacity } : {}),
    };
  }
  return null;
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

function sanitizeBaseFields(raw: Record<string, unknown>) {
  const blend =
    raw.blendMode === 'multiply' ||
    raw.blendMode === 'screen' ||
    raw.blendMode === 'overlay'
      ? raw.blendMode
      : 'normal';
  const shadow = isRecord(raw.shadow) && typeof raw.shadow.color === 'string'
    ? {
        color: raw.shadow.color,
        offsetX: asFinite(raw.shadow.offsetX, 0),
        offsetY: asFinite(raw.shadow.offsetY, 0),
        blur: Math.max(0, asFinite(raw.shadow.blur, 0)),
        ...(typeof raw.shadow.opacity === 'number' && Number.isFinite(raw.shadow.opacity)
          ? { opacity: clamp01(raw.shadow.opacity) }
          : {}),
      }
    : raw.shadow === null
      ? null
      : undefined;
  return {
    id: raw.id as string,
    kind: raw.kind as string,
    name: typeof raw.name === 'string' ? raw.name : String(raw.kind),
    visible: typeof raw.visible === 'boolean' ? raw.visible : true,
    locked: typeof raw.locked === 'boolean' ? raw.locked : false,
    x: asFinite(raw.x, 0),
    y: asFinite(raw.y, 0),
    width: Math.max(0, asFinite(raw.width, 0)),
    height: Math.max(0, asFinite(raw.height, 0)),
    rotationDeg: asFinite(raw.rotationDeg, 0),
    flipX: typeof raw.flipX === 'boolean' ? raw.flipX : false,
    flipY: typeof raw.flipY === 'boolean' ? raw.flipY : false,
    opacity: Math.min(1, Math.max(0, asFinite(raw.opacity, 1))),
    blendMode: blend,
    stroke: isRecord(raw.stroke) && typeof raw.stroke.color === 'string' && typeof raw.stroke.width === 'number'
      ? (raw.stroke as unknown as SceneNode['stroke'])
      : null,
    ...(shadow !== undefined ? { shadow } : {}),
    meta: isRecord(raw.meta) ? raw.meta : undefined,
  } as const;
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

  const base = sanitizeBaseFields(raw);
  const kind = base.kind;
  if (kind === 'group') {
    const rawChildren = Array.isArray(raw.children) ? raw.children : [];
    const children: SceneNode[] = [];
    for (const c of rawChildren) {
      const hydrated = hydrateNodeRecursive(c, options, registry);
      if (hydrated) children.push(hydrated);
    }
    const groupNode: GroupNode = {
      ...base,
      kind: 'group',
      children,
    };
    return groupNode;
  }

  if (kind === 'image') {
    if (typeof raw.assetId !== 'string' || !raw.assetId) return null;
    const cropRaw = isRecord(raw.crop) ? raw.crop : {};
    const crop = {
      x: Math.min(1, Math.max(0, asFinite(cropRaw.x, 0))),
      y: Math.min(1, Math.max(0, asFinite(cropRaw.y, 0))),
      width: Math.min(1, Math.max(0.001, asFinite(cropRaw.width, 1))),
      height: Math.min(1, Math.max(0.001, asFinite(cropRaw.height, 1))),
    };
    return {
      ...base,
      kind: 'image',
      assetId: raw.assetId,
      crop,
      homography: Array.isArray(raw.homography) && raw.homography.length === 9
        ? (raw.homography as unknown as HomographyMatrix)
        : null,
      backgroundColor:
        typeof raw.backgroundColor === 'string' || raw.backgroundColor === null
          ? raw.backgroundColor
          : null,
      mask:
        isRecord(raw.mask) && typeof raw.mask.assetId === 'string'
          ? {
              assetId: raw.mask.assetId,
              feather: Math.max(0, asFinite(raw.mask.feather, 0)),
              inverted: Boolean(raw.mask.inverted),
            }
          : null,
      filters: Array.isArray(raw.filters) ? raw.filters : [],
    };
  }

  if (kind === 'path') {
    if (!Array.isArray(raw.commands) || !isRecord(raw.viewBox)) return null;
    const vbW = asFinite(raw.viewBox.width, -1);
    const vbH = asFinite(raw.viewBox.height, -1);
    if (vbW < 0 || vbH < 0) return null;
    return {
      ...base,
      kind: 'path',
      viewBox: { width: vbW, height: vbH },
      commands: raw.commands,
      closed: Boolean(raw.closed),
      fillRule: raw.fillRule === 'evenodd' ? 'evenodd' : 'nonzero',
      fill: sanitizePaint(raw.fill),
    };
  }

  if (kind === 'shape') {
    const shape =
      raw.shape === 'ellipse' || raw.shape === 'polygon' || raw.shape === 'line'
        ? raw.shape
        : 'rect';
    return {
      ...base,
      kind: 'shape',
      shape,
      cornerRadius:
        typeof raw.cornerRadius === 'number' && Number.isFinite(raw.cornerRadius)
          ? raw.cornerRadius
          : undefined,
      sides:
        typeof raw.sides === 'number' && Number.isFinite(raw.sides)
          ? raw.sides
          : undefined,
      fill: sanitizePaint(raw.fill),
    };
  }

  if (kind === 'text') {
    const fontWeight =
      raw.fontWeight === 'bold' ||
      (typeof raw.fontWeight === 'number' && Number.isFinite(raw.fontWeight))
        ? raw.fontWeight
        : 'normal';
    const fontStyle = raw.fontStyle === 'italic' ? 'italic' : 'normal';
    const align =
      raw.align === 'center' || raw.align === 'right' ? raw.align : 'left';
    return {
      ...base,
      kind: 'text',
      text: typeof raw.text === 'string' ? raw.text : '',
      fontFamily: typeof raw.fontFamily === 'string' && raw.fontFamily ? raw.fontFamily : 'sans-serif',
      fontSize: Math.max(1, asFinite(raw.fontSize, 48)),
      fontWeight,
      fontStyle,
      lineHeight: Math.max(0.5, asFinite(raw.lineHeight, 1.25)),
      letterSpacing: asFinite(raw.letterSpacing, 0),
      align,
      fill: sanitizePaint(raw.fill),
      ...(typeof raw.autoHeight === 'boolean' ? { autoHeight: raw.autoHeight } : {}),
    };
  }

  if (registry.has(kind) || isRecord(raw.data)) {
    const customNode: CustomNode = {
      ...base,
      kind,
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
