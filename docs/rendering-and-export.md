# Rendering & Export

## Choosing a Render Backend

`paperkit/core` has zero dependency on WebGPU or WebGL2. You attach any `RenderBackend` via `engine.attachRenderer(canvas, backend, dpr?)`:

### Automatic Probe (`createAutoBackend`)

```ts
import { createAutoBackend } from 'paperkit';
import { createWebGPUBackend } from 'paperkit/webgpu';
import { createWebGLBackend } from 'paperkit/webgl';

const backend = await createAutoBackend({
  canvas,
  assets: engine.assets,
  registry: engine.nodes,
  webgpu: () => createWebGPUBackend({ sampleCount: 4 }),
  webgl: () => createWebGLBackend({ antialias: true }), // omit for WebGPU-only builds
});

await engine.attachRenderer(canvas, backend);
```

- `createAutoBackend` never imports `paperkit/webgl` statically. If you omit `webgl`, WebGL code is completely excluded from your bundle.
- Passing `assets: engine.assets` and `registry: engine.nodes` avoids redundant re-initialization when calling `engine.attachRenderer(canvas, backend)`.

### Handling Device / Context Loss

```ts
const stopListening = backend.onDeviceLost?.((reason) => {
  console.warn('GPU lost:', reason);
  // Re-create and re-attach a backend or fall back to WebGL2
});
```

Normal `backend.dispose()` calls do **not** trigger `onDeviceLost`.

### Rendering Architecture Highlights

- **Vector parity:** `PathNode`, `ShapeNode`, and overlays use `tessellateFill` / `tessellateStroke` (`WeakMap`-cached in `getCachedNodeMesh`) so WebGPU (4x MSAA) and WebGL2 render identical triangle geometry.
- **Zero-leak transient staging:** Dynamic overlays (`surfacePlugin`, `snapPlugin`, `penPlugin`, `shapesPlugin`, marquee, selection boxes) stream through reusable transient vertex/index buffers without allocating new `GPUBuffer` or `WebGLBuffer` handles per frame.
- **Image pipeline:** Both backends support `256x1` RGBA8 filter LUTs (`curves` + `color`), saturation grading, normalized `crop`, projective `homography`, alpha `mask` (`inverted`), `backgroundColor`, and hardware blend modes (`normal`, `multiply`, `screen`; `overlay` falls back to `normal` in v1 hardware passes).

---

## Multi-Page Vector PDF Export (`exportDocumentPdf`)

```ts
import { exportDocumentPdf } from 'paperkit/export';

const pdfBytes = await exportDocumentPdf(engine.doc.state$.get(), engine.assets, {
  registry: engine.nodes,
  includeBackground: true,
});
```

Requires optional peer dependency `pdf-lib`:
- Creates one PDF page per `PageSurface` in `'paged'` mode (or one union-bounds page in `'infinite'` mode) sized in exact typographic points via `pxToPt(px, doc.dpi)`.
- Emits native PDF vector operators (`m`, `l`, `c`, `h`, `f`/`S`/`B`) for `PathNode`, `ShapeNode`, and `CustomNode.computeLocalPath` — vectors are never rasterized.
- Embeds filtered/cropped/masked `ImageNode` PNGs with separate fill (`ca`) and stroke (`CA`) alpha graphics states and recursive `GroupNode` transforms.

---

## Full-DPI Raster Export (`exportDocumentRaster` / `renderDocumentPageToRaster`)

```ts
import { exportDocumentRaster } from 'paperkit/export';

const pngBlob = await exportDocumentRaster(engine.doc.state$.get(), engine.assets, {
  pageId: 'page-1',
  format: 'image/png',
  scale: 1,
});
```

Renders onto an `OffscreenCanvas` (compatible with Web Workers via `paperkit/export`'s `renderDocumentPageToRaster`) and encodes directly to a `Blob` (`image/png` or `image/jpeg`) with zero `canvas.toDataURL`.

---

## Browser Print Service (`printDocument`)

```ts
import { printDocument } from 'paperkit/export';

await printDocument(engine.doc.state$.get(), engine.assets);
```

Generates temporary `Blob` image URLs per page, injects dynamic `@page { size: <width>mm <height>mm; margin: 0; }` print rules, triggers `window.print()`, and revokes temporary `Blob` URLs cleanly afterwards.
