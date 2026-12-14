# PaperKit

A standalone, headless, framework-agnostic 2D layout, photo, vector, and document-printing engine written in strict TypeScript — WebGPU-first with an isolated, strippable WebGL2 fallback.

## Why PaperKit?

- **Headless & framework-agnostic:** Zero React, JSX, DOM modal, or CSS widget dependencies. Runs cleanly in Node >= 22, Web Workers (`OffscreenCanvas`), and any UI framework (React, Vue, Svelte, Vanilla).
- **Physical print precision (`px` at configurable DPI):** All `DocumentState` geometry lives in canonical pixels at `document.dpi` (`[72, 1200]`, default `300`). Physical units (`mm`, `cm`, `in`, `pt`) convert strictly at API, plugin, and PDF/print boundaries, and `DocumentStore.setDpi()` scales geometry proportionally so physical dimensions never drift.
- **WebGPU primary + strippable WebGL2 fallback:** `paperkit/core` defines an abstract `RenderBackend` contract. `paperkit/webgpu` renders via WGSL (4x MSAA, dynamic uniform pool, LUT/mask/crop/homography shaders, `WeakMap`-cached meshes). `paperkit/webgl` implements the identical contract with **zero inbound imports** from any other layer, so it tree-shakes away or deletes cleanly without touching any other file.
- **Copy-on-Write asset & history lifecycle:** `AssetStore` + `HistoryManager` share pixel buffers across duplicates and nested `GroupNode`s, forking pixels only on mutation and closing bitmaps deterministically when `refCount` reaches `0`.
- **Modular & extensible:** Tree-shakeable ESM subpath exports (`sideEffects: false`), custom node types via `NodeTypeRegistry`, custom filters via `FilterRegistry`, and 12 headless authoring/layout plugins.
- **True vector PDF & raster export:** Multi-page vector PDF via optional peer `pdf-lib` (emitting native PDF Bezier/path operators for `PathNode` and `ShapeNode`), full-DPI `OffscreenCanvas` PNG/JPEG `Blob` export, and `@page` print output with zero `toDataURL`.

---

## Installation

```bash
pnpm add paperkit
# Optional peer dependency for vector PDF export (paperkit/export):
pnpm add pdf-lib
```

---

## Quick Start

### 1. Headless Engine + Auto WebGPU/WebGL2 Renderer

```ts
import {
  createAutoBackend,
  createDefaultPageSurface,
  createPaperEngine,
  toPx,
} from 'paperkit';
import { createWebGPUBackend } from 'paperkit/webgpu';
import { createWebGLBackend } from 'paperkit/webgl'; // omit if WebGPU-only
import {
  gesturesPlugin,
  historyPlugin,
  penPlugin,
  selectPlugin,
  shapesPlugin,
  snapPlugin,
  surfacePlugin,
  zoomPanPlugin,
} from 'paperkit/plugins';

const canvas = document.querySelector('canvas')!;

const engine = createPaperEngine(
  [
    surfacePlugin(),
    historyPlugin(),
    snapPlugin(),
    selectPlugin(),
    zoomPanPlugin({ target: canvas }),
    gesturesPlugin({ target: canvas }),
    shapesPlugin(),
    penPlugin(),
  ],
  {
    document: {
      initialDpi: 300,
      initialPages: [
        createDefaultPageSurface({
          id: 'page-1',
          name: 'A4 Sheet',
          width: toPx(210, 'mm', 300),
          height: toPx(297, 'mm', 300),
          margin: toPx(10, 'mm', 300),
        }),
      ],
    },
  },
);

const backend = await createAutoBackend({
  canvas,
  assets: engine.assets,
  registry: engine.nodes,
  webgpu: () => createWebGPUBackend({ sampleCount: 4 }),
  webgl: () => createWebGLBackend({ antialias: true }),
});

await engine.attachRenderer(canvas, backend);
engine.commands.execute('view.fit');

// Create a red rounded rectangle in canonical pixels
engine.commands.execute('shapes.create', {
  shape: 'rect',
  x: toPx(20, 'mm', 300),
  y: toPx(20, 'mm', 300),
  width: toPx(60, 'mm', 300),
  height: toPx(40, 'mm', 300),
  cornerRadius: toPx(4, 'mm', 300),
  fill: { kind: 'solid', color: '#ef4444' },
});
```

### 2. Pure Node / Headless Document + Vector PDF Export

```ts
import { createPaperEngine, toPx } from 'paperkit';
import { shapesPlugin } from 'paperkit/plugins/shapes';
import { exportDocumentPdf } from 'paperkit/export';

const engine = createPaperEngine([shapesPlugin()]);

engine.commands.execute('shapes.create', {
  shape: 'ellipse',
  x: toPx(1, 'in', 300),
  y: toPx(1, 'in', 300),
  width: toPx(2, 'in', 300),
  height: toPx(1.5, 'in', 300),
  fill: { kind: 'solid', color: '#2563eb' },
  stroke: { color: '#0f172a', width: 6 },
});

const pdfBytes = await exportDocumentPdf(engine.doc.state$.get(), engine.assets);
engine.dispose();
```

---

## Subpath Exports

| Subpath | Contents |
| --- | --- |
| `paperkit` | `PAPERKIT_VERSION`, `createAutoBackend`, plus `core`, `utils`, and `webgpu` re-exports (no WebGL) |
| `paperkit/core` | `PaperEngine`, `createPaperEngine`, `AssetStore`, `DocumentStore`, `HistoryManager`, `DocumentCodec`, `NodeTypeRegistry`, `FilterRegistry`, `ViewportController`, `hitTestNodes`, `InteractionHost`, `ViewportHost`, `RenderBackend` contract, `Observable`/`batch` |
| `paperkit/utils` | Barrel for all math/geometry helpers |
| `paperkit/utils/units` | `DEFAULT_DPI`, `MIN_DPI`, `MAX_DPI`, `clampDpi`, `toPx`, `fromPx`, `mmToPt`, `ptToMm`, `pxToPt`, `ptToPx` |
| `paperkit/utils/geo` | `Point2D`, `Size2D`, `Rect2D`, `fitContain`, `snapAngle`, `computeRotatedRectAabb`, `computeUnionBounds`, `computeHomography`, `applyHomography` |
| `paperkit/utils/matrix` | `Mat2D`, `IDENTITY_MAT2D`, `multiplyMat2D`, `invertMat2D`, `transformPoint`, `composeNodeMatrix`, `decomposeMat2D` |
| `paperkit/utils/bezier` | `evalQuadratic`, `evalCubic`, `splitCubic`, `cubicBounds`, `flattenCubic`, `simplifyPolylineRDP`, `fitCubicBeziers` |
| `paperkit/utils/path` | `PathCommand`, `parseSvgPath`, `serializeSvgPath`, `scalePathCommands`, `flattenPath`, `computePathBounds`, `isPointInPath`, `distanceToPathStroke` |
| `paperkit/utils/tessellate` | `tessellateFill` (earcut + hole bridging), `tessellateStroke` (caps/joins/dashes), `getCachedNodeMesh` |
| `paperkit/utils/color` | `parseColor`, `colorToFloat4`, `colorToPremultipliedFloat4` |
| `paperkit/utils/packer` | `packRects` shelf rectangle packer (`left` \| `center` \| `right` \| `all`) |
| `paperkit/webgpu` | `WebGPUBackend`, `createWebGPUBackend` |
| `paperkit/webgl` | `WebGLBackend`, `createWebGLBackend` (isolated & strippable) |
| `paperkit/plugins` | Barrel for all 12 core headless plugins |
| `paperkit/plugins/<name>` | Individual tree-shakeable plugins: `surface`, `history`, `zoom-pan`, `snap`, `select`, `align`, `arrange`, `gestures`, `pen`, `shapes`, `transform`, `crop` |
| `paperkit/export` | `exportDocumentPdf`, `exportDocumentRaster`, `renderDocumentPageToRaster`, `printDocument` |

---

## Core Concepts

### Scene Graph & Surfaces
- **Multi-page or infinite canvas:** `DocumentState.surfaceMode` supports `'paged'` (multiple `PageSurface` sheets with `margin`, `bleed`, `backgroundColor`) and `'infinite'` (`pages: []`, `activePageId: null`).
- **Built-in node types:**
  - `ImageNode` (`kind: 'image'`): CoW `assetId`, normalized `crop`, optional perspective `homography`, `mask` (`assetId`, `feather`, `inverted`), `backgroundColor`, and non-destructive `filters` (`curves`, `color`, custom).
  - `PathNode` (`kind: 'path'`): unscaled `viewBox` + `PathCommand[]` (`M`, `L`, `Q`, `C`, `Z`), `closed`, `fillRule` (`'nonzero' | 'evenodd'`), `fill`, `stroke`.
  - `ShapeNode` (`kind: 'shape'`): `'rect'` (with optional `cornerRadius`), `'ellipse'`, `'polygon'` (`sides`), and `'line'`.
  - `GroupNode` (`kind: 'group'`): atomic group container with recursive `children` in group-local coordinates.
  - `CustomNode`: open extension point registered on `NodeTypeRegistry` with custom `scaleForDpi`, `collectAssetIds`, `hitTest`, `render` (`mesh` / `path` / `quad` primitives), and `computeLocalPath` (for vector PDF output).

### Headless Plugins & Commands
Every built-in plugin registers typed commands on `engine.commands`, `InteractionMode`s on `engine.interaction`, overlays on `engine.overlays$`, or shortcuts on `engine.shortcuts$`:

- **`surfacePlugin`:** Renders page sheet/shadow/margin/bleed overlays (`surface.setMode`, `surface.addPage`, `surface.setActivePage`).
- **`historyPlugin`:** `history.undo`, `history.redo`, plus `Mod+Z`, `Mod+Shift+Z`, `Mod+Y`.
- **`zoomPanPlugin`:** `zoom.in`, `zoom.out`, `view.fit`, optional wheel zoom & `Space`+drag pan.
- **`snapPlugin`:** Page/margin/sibling snapping & alignment guide lines (`snap.getEnabled`, `snap.setEnabled`, `snap.snapPosition`, `snap.clearGuides`).
- **`selectPlugin`:** `select.all`, `select.clear`, `select.delete`, `select.duplicate`, `select.group`, `select.ungroup`.
- **`alignPlugin`:** `node.align` (`left` | `centerX` | `right` | `top` | `centerY` | `bottom` | `center`).
- **`arrangePlugin`:** `layout.arrange` shelf layout using `packRects`.
- **`gesturesPlugin`:** Pointer & touch state machine (marquee, drag + `Shift` lock + `Alt` duplicate, edge/corner resize, mouse outer-corner rotation, group resize, 2-finger pinch with 500ms stagger protection).
- **`penPlugin`:** Dual-mode `pen.bezier` (click corners, drag cubic handles, snap-close on first anchor) and `pen.freehand` (incremental polyline + RDP + Schneider cubic curve fit) (`pen.setMode`, `pen.setStyle`, `pen.commit`, `pen.cancel`).
- **`shapesPlugin`:** `shapes.create` + interactive `shapes.draw` mode with `Shift` 1:1 constraint (`shapes.setDrawShape`).
- **`transformPlugin`:** `node.resize`, `node.setStroke`, `node.setFill`, `node.setOpacity`, `node.setBlendMode`, `node.reorder`, `page.setDpi`, `page.add`, `page.resize`, `page.setMargin`.
- **`cropPlugin`:** `edit.setCrop` and `edit.warpPerspective`.

### Serialization & DPI Hooks
- Save/restore documents with `serializeDocument(doc)` and `deserializeDocument(raw, { registry })` (`schemaVersion: 1`).
- Plugins or apps storing custom pixel metadata in `node.meta` can register `doc.registerDpiScaleHook((doc, scale) => ...)` so `doc.setDpi(nextDpi)` scales custom fields automatically.

---

## Stripping WebGL2 Permanently

`src/renderers/webgl/` is 100% isolated (enforced by ESLint `no-restricted-imports` and an automated CI gate):

1. Delete `src/renderers/webgl/`
2. Remove `"./webgl"` from `package.json` `"exports"` and `'renderers/webgl/index'` from `tsdown.config.ts`

Zero edits to `src/utils/`, `src/core/`, `src/plugins/`, `src/export/`, or `src/renderers/webgpu/` are required.

---

## Development & Verification Scripts

```bash
pnpm test                # Pure-Node unit & contract tests (Vitest)
pnpm run test:gpu        # Headless Chromium real WebGPU + WebGL2 parity suite
pnpm run typecheck       # Strict TypeScript check (erasableSyntaxOnly, verbatimModuleSyntax)
pnpm run lint            # ESLint + WebGL boundary enforcement
pnpm run build           # Multi-entry ESM + .d.ts build via tsdown
pnpm run verify:exports  # Runtime + .d.ts smoke check for all 27 package exports
pnpm run verify:strip-webgl # Copies repo, deletes WebGL, builds & runs non-WebGL suite
pnpm run verify          # Runs test, typecheck, lint, build, verify:exports, verify:strip-webgl
```

---

## License

[MIT](LICENSE)
