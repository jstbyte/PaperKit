# PaperKit

Standalone, headless, framework-agnostic 2D layout, photo, vector, and document-printing engine.

## Features

- **Headless & framework-agnostic:** Zero React, JSX, DOM modal, or UI widget dependencies. Runs in Node, Web Workers (`OffscreenCanvas`), and any frontend framework.
- **Canonical physical units:** Stores all `DocumentState` geometry in canonical `px` at `document.dpi` (`[72, 1200]`, default `300`) with exact `mm`/`cm`/`in`/`pt`/`px` conversions at boundaries.
- **WebGPU-primary + strippable WebGL2 fallback:** `paperkit/webgpu` renders via WGSL with 4x MSAA, dynamic uniform pools, and `WeakMap`-cached meshes. `paperkit/webgl` implements the identical `RenderBackend` contract with zero inbound imports from any other layer.
- **Copy-on-Write assets & history:** `AssetStore` and `HistoryManager` share pixel buffers across duplicates and recursive `GroupNode`s, releasing resources deterministically at `refCount === 0`.
- **Extensible core:** Register custom node types via `NodeTypeRegistry`, custom filters via `FilterRegistry`, and headless tools via `PaperEngine` plugins.
- **True vector PDF & raster export:** Multi-page vector PDF (`pdf-lib` optional peer dependency), async `OffscreenCanvas` PNG/JPEG `Blob` export, and dynamic `@page` print support.

## Subpath Exports

```ts
import { createPaperEngine, createAutoBackend } from 'paperkit';
import { AssetStore, DocumentStore, NodeTypeRegistry } from 'paperkit/core';
import { toPx, pxToPt, fitCubicBeziers, tessellateFill } from 'paperkit/utils';
import { createWebGPUBackend } from 'paperkit/webgpu';
import { createWebGLBackend } from 'paperkit/webgl'; // optional strippable fallback
import { surfacePlugin, gesturesPlugin, penPlugin } from 'paperkit/plugins';
import { exportDocumentPdf, exportDocumentRaster, printDocument } from 'paperkit/export';
```

## Stripping WebGL2

To drop WebGL2 support permanently:

1. Delete `src/renderers/webgl/`
2. Remove `"./webgl"` from `package.json` `"exports"` and `tsdown.config.ts`

Zero edits to `src/utils/`, `src/core/`, `src/plugins/`, `src/export/`, or `src/renderers/webgpu/` are required.

## Verification

```bash
pnpm test
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run verify:exports
pnpm run verify:strip-webgl
pnpm run test:gpu
```
