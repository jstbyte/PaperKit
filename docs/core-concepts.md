# Core Concepts

## Canonical Pixel Unit & DPI Model

All geometry stored in `DocumentState` (`PageSurface.x/y/width/height/margin/bleed`, node `x/y/width/height`, `stroke.width`, `stroke.dashArray`, `mask.feather`, `PathNode.viewBox`, and `PathNode.commands`) uses **canonical pixels (`px`)** at `document.dpi` (clamped to `[72, 1200]`, default `300`).

Convert physical units (`mm`, `cm`, `in`, `pt`) at API, UI, and export boundaries using `paperkit/utils/units`:

```ts
import { toPx, fromPx, pxToPt } from 'paperkit/utils/units';

const a4WidthPx = toPx(210, 'mm', 300); // 2480.315 px
const a4WidthMm = fromPx(a4WidthPx, 'mm', 300); // 210 mm
const a4WidthPt = pxToPt(a4WidthPx, 300); // 595.276 pt
```

Changing resolution via `engine.doc.setDpi(600)` scales all pages, nodes, strokes, masks, paths, and groups by `nextDpi / prevDpi` so physical output dimensions stay invariant.

### Custom Metadata DPI Hooks

If your application stores pixel measurements inside `node.meta`, register a `DpiScaleHook` so `setDpi` scales them alongside built-in geometry:

```ts
const unregister = engine.doc.registerDpiScaleHook((doc, scale) => ({
  ...doc,
  nodes: doc.nodes.map((node) =>
    typeof node.meta?.badgeRadius === 'number'
      ? { ...node, meta: { ...node.meta, badgeRadius: node.meta.badgeRadius * scale } }
      : node,
  ),
}));
```

---

## `DocumentStore`

`engine.doc` (`DocumentStore`) manages immutable `DocumentState` snapshots and undo/redo history:

- **Surface modes:**
  - `'paged'` (default): One or more `PageSurface` sheets (`addPage`, `updatePage`, `removePage`, `setActivePage`).
  - `'infinite'`: Unbounded canvas (`setSurfaceMode('infinite')`, `pages: []`, `activePageId: null`).
- **Node mutations:** `addNodes`, `updateNode`, `updateNodes`, `duplicateNodes`, `deleteNodes`, `reorderNode`, `groupNodes`, `ungroupNode`, `setSelection`.
- **Interactive mutations:** Pass `recordHistory = false` during high-frequency drags/scrubs and call `commitSnapshot(startSnapshot)` once on pointer up so a drag creates a single undo step.
- **Reactivity:** Subscribe to `doc.state$`, `doc.canUndo$`, and `doc.canRedo$`.

```ts
const unsub = engine.doc.state$.subscribe((doc) => {
  console.log('Nodes:', doc.nodes.length, 'Selected:', doc.selectedIds);
});
```

---

## Copy-on-Write `AssetStore`

`engine.assets` (`AssetStore`) reference-counts raster images (`ImageAsset`) and single-channel alpha masks (`MaskAsset`):

1. `registerImage({ bitmap, mipmaps?, mimeType?, name?, id? })` / `registerMask({ width, height, data?, id? })` starts with `refCount = 1`.
2. When you add a node referencing an asset to `DocumentStore` (`doc.addNodes([node])`), `DocumentStore` acquires its own ref (`refCount = 2`). Release your temporary creation handle (`assets.release(id)`) once added if you want `DocumentStore` + `HistoryManager` to manage the asset's lifetime automatically.
3. Duplicating nodes (`doc.duplicateNodes`) shares the existing `AssetId` without copying pixel buffers.
4. Before mutating pixels in-place, fork an independent copy when `getRefCount(id) > 1`:

```ts
const targetMaskId =
  engine.assets.getRefCount(maskId) > 1
    ? engine.assets.forkMask(maskId)!
    : maskId;

engine.assets.updateMaskPixels(targetMaskId, (data) => {
  data.fill(128);
});
```

5. `HistoryManager` retains assets across every undo/redo snapshot (recursing into `GroupNode`s). When a snapshot is evicted (`maxHistory`, default `50`) and the asset is no longer in live state, `refCount` reaches `0` and `bitmap.close?.()` runs automatically.
6. Use `generateImageMipmaps` / `registerImageWithMipmaps` (`paperkit/core`) to decode `Blob` / `ImageBitmap` / RGBA sources and build descending preview mipmap pyramids off the main thread in `mipmap-worker` (with automatic main-thread fallback when `Worker` or `OffscreenCanvas` is absent):

```ts
import { registerImageWithMipmaps } from 'paperkit/core';

const assetId = await registerImageWithMipmaps(engine.assets, fileBlob, {
  minEdge: 128,
  maxPreviewEdge: 2048,
});
```

---

## `Observable` and `batch()`

`Observable<T>` provides synchronous reactive containers with `Object.is` deduplication. Wrap multi-store updates in `batch()` so subscribers fire once with the final values:

```ts
import { batch } from 'paperkit/core';

batch(() => {
  engine.doc.setSelection(['node-1']);
  engine.viewport.zoomBy(1.25);
});
```

---

## Versioned Serialization (`DocumentCodec`)

Serialize and restore `DocumentState` (`schemaVersion: 1`) cleanly as JSON:

```ts
import { serializeDocument, deserializeDocument } from 'paperkit/core';

const payload = serializeDocument(engine.doc.state$.get());
const json = JSON.stringify(payload);

const restoredState = deserializeDocument(JSON.parse(json), {
  registry: engine.nodes,
});
```

`DocumentCodec` validates `schemaVersion`, clamps `dpi` to `[72, 1200]`, validates base and node-kind-specific fields, skips malformed entries safely, and supports optional `serializeNode` / `hydrateNode` hooks for custom serialization.
