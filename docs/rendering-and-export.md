# Rendering & Export

## Choosing a Render Backend

`paperkit/core` has zero dependency on WebGPU or WebGL2. You attach any `RenderBackend` via `engine.attachRenderer(canvas, backend, dprOrOptions?)` (`number` or `AttachRendererOptions`: `{ dpr?, maxDpr? }`):

### Automatic Probe (`createAutoBackend`) & Mobile Profile (`detectMobileProfile`)

```ts
import { createAutoBackend, detectMobileProfile } from 'paperkit';
import { createWebGPUBackend } from 'paperkit/webgpu';
import { createWebGLBackend } from 'paperkit/webgl';

const profile = detectMobileProfile(); // { isMobile, recommendedMaxDpr, recommendedSampleCount }
const backend = await createAutoBackend({
  canvas,
  assets: engine.assets,
  registry: engine.nodes,
  mobileOptimize: true, // default: uses recommendedSampleCount (1 on mobile, 4 on desktop)
  webgl: () => createWebGLBackend({ antialias: true }), // omit for WebGPU-only builds
});

await engine.attachRenderer(canvas, backend, { maxDpr: profile.recommendedMaxDpr });
```

- `createAutoBackend` never imports `paperkit/webgl` statically. If you omit `webgl`, WebGL code is completely excluded from your bundle.
- `detectMobileProfile()` safely inspects `navigator` (working in Node, Workers, and browsers) and recommends `maxDpr: 2` and `sampleCount: 1` on mobile/touch devices (`4` on desktop).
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

- **Vector & gradient parity:** `PathNode`, `ShapeNode`, and overlays use `tessellateFill` / `tessellateStroke` (`WeakMap`-cached in `getCachedNodeMesh`) so WebGPU (4x MSAA) and WebGL2 render identical triangle geometry, including `'solid'`, `'linear-gradient'`, and `'radial-gradient'` `Paint` fills (via cached `256x1` premultiplied RGBA8 gradient ramps), 8 selection resize handles (controlled via `SelectionOverlayState.showHandles`), and `'path'` `fillRule` (`'nonzero' | 'evenodd'`).
- **Drop shadows & rich `TextNode`:** `BaseNode.shadow` (`DropShadowStyle`) renders cached blurred shadow passes in WebGPU/WebGL2, pads `cullVisibleNodes` / PDF page culling by shadow extent, and maps to native Canvas 2D shadows in raster export. `TextNode` renders via cached high-DPI `rasterizeTextNode` bitmaps in GPU backends and crisp vector `fillText` / `strokeText` in raster export.
- **Clear color & overlays:** Both backends accept `clearColor` (`ClearColorInput`, including transparent `[0, 0, 0, 0]` or per-frame `frame.clearColor`) and render declarative `'rect'`, `'line'`, `'polyline'`, `'path'`, `'circle'`, `'image'` (`assetId` or inline `bitmap`), and `'text'` (`OverlayPrimitive`) items across `'canvas'` and `'screen'` spaces.
- **Zero-leak transient staging:** Dynamic overlays (`surfacePlugin`, `snapPlugin`, `penPlugin`, `shapesPlugin`, marquee, selection boxes) stream through reusable transient vertex/index buffers and bounded LRU bitmap/feathered-mask caches without allocating new `GPUBuffer` or `WebGLBuffer` handles per frame.
- **Image pipeline, programmable `'overlay'`, & bounded texture LRU:** Both backends support `selectPreviewBitmap` mipmap selection (`ImageAsset.mipmaps`), `256x1` RGBA8 filter LUTs (`curves` + `color`), saturation grading, normalized `crop` (including out-of-bounds padding), projective `homography`, Gaussian-feathered alpha `mask` (`feather`, `inverted`), `backgroundColor`, and all blend modes (`normal`, `multiply`, `screen`, plus lazy offscreen ping-pong W3C `'overlay'` compositing resized cleanly and destroyed on `dispose()`). Cached image textures enforce an LRU byte budget (`maxImageTextureBytes`, default `128 MB`) with deferred post-`queue.submit` destruction in WebGPU so bound textures are never destroyed mid-frame.

---

## Multi-Page Vector PDF Export & Lossless Round-Trip (`exportDocumentPdf` / `importDocumentPdf`)

```ts
import { exportDocumentPdf, importDocumentPdf } from 'paperkit/export';

const pdfBytes = await exportDocumentPdf(engine.doc.state$.get(), engine.assets, {
  registry: engine.nodes,
  includeBackground: true,
  imageFormat: 'png',    // default 'png': 100% lossless deflate-compressed RGBA PNG for print fidelity
  embedMetadata: true,   // embeds serialized PaperKit document JSON + original uncropped CoW assets
  useWorker: true,       // default: offloads PDF assembly to pdf-worker when Worker is available
});

const importedDoc = await importDocumentPdf(pdfBytes, freshAssets, {
  useWorker: true,       // default: parses PDF & decodes embedded PNGs inside pdf-worker
});
```

Requires optional peer dependency `pdf-lib`:
- Creates one PDF page per `PageSurface` in `'paged'` mode (or one union-bounds page in `'infinite'` mode) sized in exact typographic points via `pxToPt(px, doc.dpi)`.
- Emits native PDF vector operators (`m`, `l`, `c`, `h`, `f`/`S`/`B`), axial/radial PDF shadings (`ShadingType: 2 | 3` + `sh`, or clipped raster fallback when stop opacities vary) for gradients, and native `BT ... Tj ... ET` text operators (using `StandardFonts`) for `TextNode` — vectors and text are never needlessly rasterized.
- Embeds `ImageNode`s losslessly by default (`imageFormat: 'png'`) using `CompressionStream('deflate')` + PDF `FlateDecode` (`imageFormat: 'jpeg'` is strictly opt-in for non-print previews when `OffscreenCanvas` is present), applies out-of-bounds `crop` padding, projective `homography`, LUT filters, and feathered `mask`s (`renderImageNodeToRgba`), embeds blurred shadow layers when `BaseNode.shadow` is set, and deduplicates identical rendered instances across the PDF.
- When `embedMetadata: true`, attaches `paperkit-document.json`, `paperkit-assets-manifest.json`, and lossless PNG/binary original CoW assets inside the PDF so `importDocumentPdf` can reconstruct all layers, crops, LUT filters, masks, homographies, Bezier paths, groups, pages, and DPI with zero loss (plain external PDFs without metadata fall back to `PageSurface` reconstruction at `options.dpi`, or reject when `{ requireMetadata: true }`).
- Both `exportDocumentPdf` and `importDocumentPdf` offload work to a dedicated Web Worker (`pdf-worker`) when `useWorker !== false` and `Worker` is available (transferring cloned buffers without detaching caller bitmaps and falling back cleanly to the main thread if Worker spawning fails under CSP).

---

## Full-DPI Raster Export (`exportDocumentRaster` / `renderDocumentPageToRaster`)

```ts
import { exportDocumentRaster } from 'paperkit/export';

const pngBlob = await exportDocumentRaster(engine.doc.state$.get(), engine.assets, {
  pageId: 'page-1',
  format: 'image/png',
  scale: 1,
  useWorker: true, // default: dispatches to Web Worker + OffscreenCanvas when available
});
```

Executes in a dedicated Web Worker (`export-worker`) with cloned/copied assets when `Worker` and `OffscreenCanvas` are available (falling back cleanly to synchronous `renderDocumentPageToRaster` otherwise), applying full-DPI vector rendering plus `homography`, out-of-bounds `crop` padding, LUT filters, and feathered `mask`s (`renderImageNodeToRgba`), and encodes directly to a `Blob` (`image/png` or `image/jpeg`) with zero `canvas.toDataURL`.

---

## Browser Print Service (`printDocument`)

```ts
import { printDocument } from 'paperkit/export';

await printDocument(engine.doc.state$.get(), engine.assets);
```

Generates temporary `Blob` image URLs per page, injects dynamic `@page { size: <width>mm <height>mm; margin: 0; }` print rules, triggers `window.print()`, and revokes temporary `Blob` URLs cleanly afterwards.
