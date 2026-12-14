# PaperKit

Standalone, headless, framework-agnostic 2D layout, photo, vector, and document-printing engine (`paperkit`). WebGPU-first with an isolated, strippable WebGL2 fallback.

## Documentation

- [Getting Started](docs/getting-started.md) — Installation, subpath exports, browser & pure-Node quick starts
- [Core Concepts](docs/core-concepts.md) — Canonical `px`/DPI model, `DocumentStore`, CoW `AssetStore`, `DocumentCodec`
- [Scene Graph & Extensibility](docs/scene-graph-and-extensibility.md) — `SceneNode` types, `NodeTypeRegistry`, `FilterRegistry`, custom plugins
- [Plugins Reference](docs/plugins.md) — All 12 core plugins, commands, modes, and shortcuts
- [Rendering & Export](docs/rendering-and-export.md) — WebGPU, strippable WebGL2, overlays, vector PDF, raster `Blob`, print
- [Utilities Reference](docs/utils-reference.md) — `units`, `geo`, `matrix`, `bezier`, `path`, `tessellate`, `color`, `packer`
- [Contributing](docs/contributing.md) — Layer boundaries, strict TS rules, TDD workflow, verification gates
- `pnpm run docs:api` — Generates browsable TypeDoc HTML API reference into gitignored `docs/api/`

## Repository Layout

```text
src/
  index.ts             # Root barrel + createAutoBackend (NO webgl import)
  utils/               # Pure math, geometry, SVG paths, earcut/stroke tessellation
  core/                # Observable, CoW AssetStore, DocumentStore, Codec, Input, RenderBackend, PaperEngine
  renderers/
    webgpu/            # Primary WGSL renderer (4x MSAA, dynamic uniforms, texture & mesh caches)
    webgl/             # Isolated, strippable WebGL2 fallback (zero inbound imports)
  plugins/             # 12 tree-shakeable headless plugins
  export/              # Multi-page lossless PDF export/import (pdf-lib), OffscreenCanvas raster, @page print
scripts/
  verify-exports.mjs   # Validates all 27 package.json "exports" (JS + .d.ts + ESM + TS consumer)
  verify-strip-webgl.mjs # Verifies deleting src/renderers/webgl/ builds & passes non-WebGL tests
tests/                 # Vitest unit/contract tests + Chromium GPU parity suite (tests/gpu/)
typedoc.json           # TypeDoc configuration outputting generated HTML into docs/api/ (gitignored)
```

## Developer Commands

```bash
pnpm install                 # Install workspace dependencies
pnpm test                    # Pure-Node unit & contract tests (Vitest)
pnpm run test:gpu            # Headless Chromium WebGPU & WebGL2 parity suite
pnpm run typecheck           # tsc --noEmit (strict, erasableSyntaxOnly, verbatimModuleSyntax)
pnpm run lint                # ESLint + WebGL boundary check
pnpm run build               # ESM + .d.ts multi-entry build (tsdown)
pnpm run verify:exports      # Smoke-test every subpath in package.json "exports"
pnpm run verify:strip-webgl  # Automated WebGL strippability gate
pnpm run docs:api            # Generate API reference HTML into docs/api (TypeDoc)
pnpm run verify              # Run full CI verification gate
```

## Stripping WebGL2

1. Delete `src/renderers/webgl/`
2. Remove `"./webgl"` from [package.json](package.json) `"exports"` and `'renderers/webgl/index'` from [tsdown.config.ts](tsdown.config.ts)

## License

[MIT](LICENSE)
