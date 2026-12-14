# Getting Started with PaperKit

PaperKit is a standalone, headless, framework-agnostic 2D layout, photo, vector, and document-printing engine. It has zero React, JSX, or UI widget dependencies and runs in browsers, Web Workers (`OffscreenCanvas`), and Node >= 22.

## Installation

```bash
pnpm add paperkit
```

If you use vector PDF export (`paperkit/export`), also install the optional peer dependency `pdf-lib`:

```bash
pnpm add pdf-lib
```

## Subpath Imports

PaperKit uses `"type": "module"`, `"sideEffects": false`, and explicit ESM subpath exports so bundlers tree-shake unused modules cleanly:

| Subpath | Purpose |
| --- | --- |
| `paperkit` | Convenience entry (`createPaperEngine`, `createAutoBackend`, `PAPERKIT_VERSION`, plus `core`, `utils`, and `webgpu` — **no WebGL**) |
| `paperkit/core` | Headless runtime, `DocumentStore`, `AssetStore`, `NodeTypeRegistry`, `ViewportController`, `InteractionHost`, `RenderBackend` contract |
| `paperkit/utils` | Barrel for pure math/geometry (`paperkit/utils/{units,geo,matrix,bezier,path,tessellate,color,packer}`) |
| `paperkit/webgpu` | Primary WGSL WebGPU `RenderBackend` |
| `paperkit/webgl` | Isolated, strippable WebGL2 `RenderBackend` fallback |
| `paperkit/plugins` | Barrel for all 12 headless plugins (`paperkit/plugins/<name>`) |
| `paperkit/export` | Multi-page lossless vector PDF export/import, `OffscreenCanvas` raster `Blob`, and `@page` print service |

---

## Quick Start (Browser Canvas with Auto WebGPU / WebGL2)

```ts
import {
  createAutoBackend,
  createDefaultPageSurface,
  createPaperEngine,
  toPx,
} from 'paperkit';
import { createWebGPUBackend } from 'paperkit/webgpu';
import { createWebGLBackend } from 'paperkit/webgl'; // omit to exclude WebGL from your bundle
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
          bleed: toPx(3, 'mm', 300),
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
engine.viewport.setViewportSize(canvas.clientWidth, canvas.clientHeight);
engine.commands.execute('view.fit');

// Keep host cursor synchronized with PaperKit's hit-testing
const stopCursor = engine.interaction.cursor$.subscribe((hint) => {
  if (typeof hint === 'string') {
    canvas.style.cursor = hint;
  } else if (hint.kind === 'resize') {
    canvas.style.cursor = 'nwse-resize';
  } else {
    canvas.style.cursor = 'grab';
  }
}, true);

// Clean up on unmount
// stopCursor();
// engine.dispose();
```

---

## Quick Start (Headless Node / Server-Side PDF Generation)

PaperKit runs without a browser DOM when generating documents or vector PDFs in Node:

```ts
import { writeFile } from 'node:fs/promises';
import { createPaperEngine, toPx } from 'paperkit';
import { shapesPlugin } from 'paperkit/plugins/shapes';
import { alignPlugin } from 'paperkit/plugins/align';
import { exportDocumentPdf } from 'paperkit/export';

const engine = createPaperEngine([shapesPlugin(), alignPlugin()]);

const shape = engine.commands.execute('shapes.create', {
  shape: 'rect',
  x: 0,
  y: 0,
  width: toPx(80, 'mm', 300),
  height: toPx(50, 'mm', 300),
  cornerRadius: toPx(5, 'mm', 300),
  fill: { kind: 'solid', color: '#2563eb' },
  stroke: { color: '#0f172a', width: toPx(1, 'mm', 300) },
});

engine.doc.setSelection([shape.id]);
engine.commands.execute('node.align', 'center');

const pdfBytes = await exportDocumentPdf(engine.doc.state$.get(), engine.assets);
await writeFile('output.pdf', pdfBytes);

engine.dispose();
```

## Next Guides

- [Core Concepts](core-concepts.md) — Canonical pixels, DPI hooks, `DocumentStore`, `AssetStore`, `DocumentCodec`, and `Observable`
- [Scene Graph & Extensibility](scene-graph-and-extensibility.md) — Built-in nodes, `NodeTypeRegistry`, `FilterRegistry`, and custom plugins
- [Plugins Reference](plugins.md) — Options, commands, modes, and shortcuts for all 12 core plugins
- [Rendering & Export](rendering-and-export.md) — WebGPU, strippable WebGL2, overlays, PDF, raster, and print
- [Utils Reference](utils-reference.md) — Math, Bezier curve fitting, SVG paths, earcut tessellation, and packing
