# Scene Graph & Extensibility

## Built-in `SceneNode` Types

Every node extends `BaseNode` (`id`, `kind`, `name`, `visible`, `locked`, `x`, `y`, `width`, `height`, `rotationDeg`, `flipX`, `flipY`, `opacity`, `blendMode`, `stroke`, `shadow`, `meta`):

- **`ImageNode` (`kind: 'image'`):** References `assetId` in `AssetStore`, normalized `crop` (supporting out-of-bounds padding), optional `homography` (`HomographyMatrix`), `backgroundColor`, `mask` (`{ assetId, feather, inverted }`), and `filters: readonly FilterEffect[]`.
- **`PathNode` (`kind: 'path'`):** Unscaled `viewBox` + `commands: readonly PathCommand[]` (`M`, `L`, `Q`, `C`, `Z`), `closed`, `fillRule` (`'nonzero' | 'evenodd'`), `fill` (`Paint`: `'solid'`, `'linear-gradient'`, `'radial-gradient'`), `stroke`. Resizing updates `width`/`height` non-destructively while keeping `stroke.width` in canonical pixels.
- **`ShapeNode` (`kind: 'shape'`):** `shape: 'rect' | 'ellipse' | 'polygon' | 'line'`, optional `cornerRadius` (for `'rect'`) and `sides` (for `'polygon'`), `fill` (`Paint`), `stroke`.
- **`TextNode` (`kind: 'text'`):** Wrapped, styled text box in canonical document pixels (`text`, `fontFamily`, `fontSize`, `fontWeight`, `fontStyle`, `lineHeight`, `letterSpacing`, `align`, `fill`, `autoHeight?`). `DocumentStore.setDpi` scales `fontSize` and `letterSpacing` proportionally alongside `BaseNode.shadow` (`offsetX`, `offsetY`, `blur`).
- **`GroupNode` (`kind: 'group'`):** Atomic group containing `children: readonly SceneNode[]` in group-local `[0..width, 0..height]` coordinates.
- **`CustomNode`:** Extensible node descriptor `{ kind: string; data: Readonly<Record<string, unknown>> }`.

Helper factories in `paperkit/core`:
`createDefaultPageSurface`, `createDefaultDocumentState`, `createDefaultImageNode`, `createDefaultPathNode`, `createDefaultShapeNode`, `createDefaultTextNode`, `shapeNodeToPathCommands`, `layoutTextLines`, `isInteractiveNode`, `getInteractiveSelectedNodes`, `computeNodesBounds`.

---

## Registering Custom Node Types (`NodeTypeRegistry`)

Register custom node behaviors once on `engine.nodes` (or pass a shared `NodeTypeRegistry` to `PaperEngine` and `DocumentCodec`). Custom nodes automatically participate in asset ref-counting, DPI scaling, hit-testing, WebGPU/WebGL2 rendering, and vector PDF export:

```ts
import {
  createDefaultShapeNode,
  shapeNodeToPathCommands,
  type CustomNode,
} from 'paperkit/core';

interface BadgeNode extends CustomNode {
  readonly kind: 'badge';
  readonly data: {
    readonly iconAssetId?: string;
    readonly paddingPx: number;
    readonly color: string;
  };
}

engine.nodes.register<BadgeNode>({
  kind: 'badge',
  collectAssetIds: (node) =>
    node.data.iconAssetId ? [node.data.iconAssetId] : [],
  scaleForDpi: (node, scale) => ({
    ...node,
    data: { ...node.data, paddingPx: node.data.paddingPx * scale },
  }),
  computeLocalPath: (node) =>
    shapeNodeToPathCommands(
      createDefaultShapeNode('rect', {
        width: node.width,
        height: node.height,
        cornerRadius: 12,
      }),
    ),
  hitTest: (node, localPt, tolerancePx) =>
    localPt.x >= -tolerancePx &&
    localPt.y >= -tolerancePx &&
    localPt.x <= node.width + tolerancePx &&
    localPt.y <= node.height + tolerancePx,
  render: (node) => {
    const primitives = [
      {
        kind: 'path' as const,
        commands: shapeNodeToPathCommands(
          createDefaultShapeNode('rect', {
            width: node.width,
            height: node.height,
            cornerRadius: 12,
          }),
        ),
        closed: true,
        fillRule: 'nonzero' as const,
        fill: { kind: 'solid' as const, color: node.data.color },
        stroke: node.stroke,
      },
    ];
    return primitives;
  },
});
```

`RenderPrimitive` supports:
- `{ kind: 'mesh', mesh, fill, stroke, opacity?, blendMode? }`
- `{ kind: 'path', commands, closed, fillRule, fill, stroke }`
- `{ kind: 'quad', assetId, rect, crop?, mask?, filters?, backgroundColor?, homography? }`

Per-node transform capabilities (`canDrag`, `canResize`, `canRotate`, `canPinch`) can be restricted via `NodeTypeHandler.getCapabilities` or `engine.interaction.registerTransformPolicy(policy)` (which also controls `hitTestNodes`, `gesturesPlugin`, and `selectionOverlay.showHandles`).

---

## Extending `FilterRegistry`

Built-in non-destructive `FilterEffect` descriptors are `'curves'` (Fritsch-Carlson monotonic cubic spline LUT for `rgb`, `r`, `g`, `b`) and `'color'` (`exposure`, `contrast`, `saturation`, `temperature`, `tint`). Register additional descriptors on `engine.filters`:

```ts
engine.filters.register({ kind: 'duotone', label: 'Duotone' });
```

---

## Writing Headless Plugins

Plugins implement `PluginDefinition` (`{ id, setup(ctx) }`) and register cleanup callbacks via `ctx.track`, `ctx.onDom`, or returning a `Disposable` function. `PaperEngine` executes all disposers in strict LIFO order on `unuse(id)` or `dispose()`.

```ts
import type { PluginDefinition } from 'paperkit/core';

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'watermark.stamp': (color: string) => void;
  }
}

export function watermarkPlugin(): PluginDefinition {
  return {
    id: 'app.watermark',
    setup(ctx) {
      ctx.commands.register('watermark.stamp', (color) => {
        ctx.render.requestRender();
        console.log('Watermark color:', color);
      });

      ctx.render.registerOverlay((doc, _vp, phase) => {
        if (phase !== 'after-nodes' || doc.pages.length === 0) return [];
        const p = doc.pages[0];
        return [
          {
            kind: 'line',
            space: 'canvas',
            x1: p.x,
            y1: p.y,
            x2: p.x + p.width,
            y2: p.y + p.height,
            stroke: 'rgba(100, 116, 139, 0.2)',
            strokeWidth: 2,
          },
        ];
      });
    },
  };
}
```
