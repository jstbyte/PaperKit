# Contributing to PaperKit

Thank you for contributing to PaperKit! Please follow these architecture, TypeScript, and verification rules so every change stays modular, strict, and strippable.

## 1. Architecture & Layer Boundaries

PaperKit enforces strict downward dependencies:

| Layer | May Import From | Must Never Import From |
| --- | --- | --- |
| `src/utils/*` | External zero-dep TS only (`src/utils/*`) | `core/*`, `plugins/*`, `renderers/*`, `export/*` |
| `src/core/*` | `src/utils/*` | `plugins/*`, `renderers/*`, `export/*`, `index.ts` |
| `src/plugins/*` | `src/utils/*`, `src/core/*` | `renderers/*`, `export/*`, sibling feature plugins (use `ctx.commands` or `ctx.interaction`) |
| `src/export/*` | `src/utils/*`, `src/core/*`, optional `pdf-lib` | `renderers/*`, `plugins/*` |
| `src/renderers/webgpu/*` | `src/utils/*`, `src/core/*` | `renderers/webgl/*`, `plugins/*`, `export/*` |
| `src/renderers/webgl/*` | `src/utils/*`, `src/core/*` | `renderers/webgpu/*`, `plugins/*`, `export/*` |

### WebGL Strippability Rule (Non-Negotiable)
`src/utils/`, `src/core/`, `src/plugins/`, `src/export/`, `src/renderers/webgpu/`, and `src/index.ts` **must never** import `src/renderers/webgl/`. This is enforced by:
1. ESLint `no-restricted-imports` in [eslint.config.mjs](../eslint.config.mjs)
2. Automated temp-strip CI check (`pnpm run verify:strip-webgl`)

---

## 2. TypeScript & Coding Standards

- **Strict compiler flags ([tsconfig.json](../tsconfig.json)):**
  - `strict: true`, `noUnusedLocals: true`, `noUnusedParameters: true`
  - `erasableSyntaxOnly: true` — **no `enum`**, **no constructor parameter properties** (`constructor(private x: number)` is forbidden)
  - `verbatimModuleSyntax: true` — always use `import type` for type-only imports
  - **Zero `any`**, zero `@ts-ignore`, zero `@ts-expect-error`
- **No UI framework or DOM-widget leakage:** Keep `PaperKit` 100% headless (`React`, JSX, CSS UI modals, `FileReader.readAsDataURL`, and `canvas.toDataURL` are forbidden).
- **Single canonical unit:** Store all `DocumentState` geometry in canonical `px` at `document.dpi`. Convert `mm`/`cm`/`in`/`pt` only at boundaries.
- **CoW & GPU discipline:**
  - Never copy image/mask pixel buffers when duplicating nodes (`AssetStore.acquire` shares them; fork only on pixel edits).
  - Never allocate per-frame `GPUBuffer` or `WebGLBuffer` handles for overlays or transient strokes; reuse transient staging buffers.

---

## 3. Adding a Subpath Export or Plugin

If you add a new public module or plugin:
1. Add its entry to `exports` in [package.json](../package.json) (`types` + `import`).
2. Add the matching entry to [tsdown.config.ts](../tsdown.config.ts).
3. Export commands via `declare module 'paperkit/core'` augmentation on `PaperKitCommandMap`.
4. Register all DOM listeners/overlays/shortcuts/timers via `ctx.onDom`, `ctx.render.registerOverlay`, `ctx.shortcuts.register`, or `ctx.track` so `PaperEngine` tears down cleanly in LIFO order.
5. Update matching documentation in `docs/`.

---

## 4. Development Setup & Testing Workflow

```bash
cd PaperKit
pnpm install
pnpm test
```

For real headless Chromium WebGPU/WebGL2 verification:

```bash
pnpm exec playwright install chromium
pnpm run test:gpu
```

### Mandatory Pre-PR Verification Gate

Every PR must pass **all** checks with `0` errors and `0` warnings:

```bash
pnpm test
pnpm run test:gpu
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run verify:exports
pnpm run verify:strip-webgl
pnpm run docs:api
```

---

## 5. Pull Request Guidelines

- Follow TDD: write a failing test reproducing the bug or specifying the new behavior before writing implementation code.
- Keep commits scoped (e.g., `feat(plugins): ...`, `fix(webgpu): ...`, `docs: ...`).
- Confirm `git status` is clean and all verification commands above pass after your final edit.
