# Plugins Reference

All 13 core plugins are headless and tree-shakeable. Import them together from `paperkit/plugins` or individually from `paperkit/plugins/<name>`.

---

## `surfacePlugin(options?)` (`paperkit/plugins/surface`)
Renders page sheets, drop shadows, bleed lines, and margin guides as `'before-nodes'` `OverlayPrimitive`s in `'paged'` mode (renders `[]` in `'infinite'` mode).

- **Options:** `{ shadowColor?, borderColor?, marginColor?, bleedColor?, showMargin?, showBleed? }`
- **Commands:**
  - `'surface.setMode'(mode: 'paged' | 'infinite'): void`
  - `'surface.addPage'(overrides?: Partial<PageSurface>): PageSurface`
  - `'surface.setActivePage'(pageId: string | null): void`

---

## `historyPlugin()` (`paperkit/plugins/history`)
Exposes undo/redo commands and standard keyboard shortcuts (ignoring editable DOM inputs).

- **Commands:**
  - `'history.undo'(): boolean`
  - `'history.redo'(): boolean`
- **Shortcuts:** `Mod+Z` -> undo, `Mod+Shift+Z` / `Mod+Y` -> redo.

---

## `zoomPanPlugin(options?)` (`paperkit/plugins/zoom-pan`)
Provides camera zoom/fit commands, optional wheel zoom + `Space`/middle-mouse pan on `options.target`, and 2-finger touch viewport pan/pinch-zoom (plus opt-in 1-finger touch pan) that arbitrates cleanly with `gesturesPlugin`.

- **Options:** `{ target?: EventTarget; zoomStep?: number; wheelSensitivity?: number; fitPaddingPx?: number; enableTouchPinch?: boolean; enableOneFingerPan?: boolean }`
- **Commands:**
  - `'zoom.in'(): void`
  - `'zoom.out'(): void`
  - `'view.fit'(pageId?: string): void` (fits target page, or union node bounds in `'infinite'` mode)
  - `'zoomPan.touchPointerDown'(e: PointerInputEvent): void`
  - `'zoomPan.touchPointerMove'(e: PointerInputEvent): void`
  - `'zoomPan.touchPointerUp'(e: PointerInputEvent): void`

---

## `snapPlugin(options?)` (`paperkit/plugins/snap`)
Registers a `SnapProvider` snapping dragged bounds to active page edges, margins, centers, and sibling nodes, emitting guide lines on `'after-nodes'`.

- **Options:** `{ enabled?: boolean; thresholdPx?: number; guideColor?: string }`
- **Commands:**
  - `'snap.getEnabled'(): boolean`
  - `'snap.setEnabled'(enabled: boolean): void`
  - `'snap.snapPosition'(bounds: Rect2D, excludeIds?: readonly string[]): SnapResult`
  - `'snap.clearGuides'(): void`

---

## `selectPlugin()` (`paperkit/plugins/select`)
Provides selection, deletion, CoW duplication, grouping, and keyboard shortcuts.

- **Commands:**
  - `'select.all'(): void`
  - `'select.clear'(): void`
  - `'select.delete'(): void`
  - `'select.duplicate'(offset?: { dx: number; dy: number }): readonly SceneNode[]`
  - `'select.group'(): GroupNode | null`
  - `'select.ungroup'(): readonly SceneNode[]`
- **Shortcuts:** `Mod+A`, `Delete` / `Backspace`, `Escape`.

---

## `alignPlugin()` (`paperkit/plugins/align`)
Aligns selected nodes within the active page margin box (single-node in `'paged'` mode) or within the selection union bounds (multi-node or `'infinite'` mode).

- **Commands:**
  - `'node.align'(target: 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom' | 'center', ids?: readonly string[]): void`

---

## `arrangePlugin()` (`paperkit/plugins/arrange`)
Packs selected or page nodes onto shelves via `packRects` without overlap.

- **Commands:**
  - `'layout.arrange'(options?: { alignment?: PackAlignment; gap?: number; padding?: number; ids?: readonly string[] }): void`

---

## `gesturesPlugin(options?)` (`paperkit/plugins/gestures`)
Generalized pointer & touch gesture engine supporting marquee selection, drag (`Shift` axis lock, `Alt` duplicate-drag, `SnapProvider`, priority-ordered `DropTarget` move/leave/`dropNodeAt` dispatch), edge/corner resize (preserving `flipX`/`flipY` and group child scaling), mouse outer-corner rotation, 2-finger node pinch/rotate with `500ms` stagger protection (yielding cleanly to `zoomPanPlugin` viewport pan/pinch when no pinchable node is targeted, without leaving an active marquee or triggering single-finger drag during stagger), per-node capability enforcement (`canDrag`/`canResize`/`canRotate`/`canPinch`), and live `interaction.cursor$` hints.

- **Options:** `{ target?: EventTarget; staggerMs?: number }`
- **Commands (for headless / custom event piping):**
  - `'gestures.pointerDown'(e: PointerInputEvent): void`
  - `'gestures.pointerMove'(e: PointerInputEvent): void`
  - `'gestures.pointerUp'(e: PointerInputEvent): void`

---

## `penPlugin(options?)` (`paperkit/plugins/pen`)
Dual-mode vector authoring registering `'pen.bezier'` (click corner anchors, drag symmetric cubic handles, snap-close on first anchor, `Enter`/`Backspace`/`Escape`) and `'pen.freehand'` (incremental polyline preview -> RDP + Schneider cubic Bezier fit on `pointerup`).

- **Options:** `{ defaultStroke?, defaultFill?, closeSnapPx?, freehandSimplifyPx?, freehandFitErrorPx? }`
- **Commands:**
  - `'pen.setMode'(mode: 'pen.bezier' | 'pen.freehand' | null): void`
  - `'pen.setStyle'(style: { stroke?: StrokeStyle | null; fill?: Paint | null }): void`
  - `'pen.commit'(): PathNode | null`
  - `'pen.cancel'(): void`

---

## `shapesPlugin()` (`paperkit/plugins/shapes`)
Creates geometric shapes via command or interactive drag (`'shapes.draw'` mode with `Shift` 1:1 aspect constrain).

- **Commands:**
  - `'shapes.create'(options: { shape: ShapeKind; x?: number; y?: number; width?: number; height?: number; fill?: Paint | null; stroke?: StrokeStyle | null; cornerRadius?: number; sides?: number }): ShapeNode`
  - `'shapes.setDrawShape'(shape: ShapeKind): void`

---

## `transformPlugin()` (`paperkit/plugins/transform`)
Property mutation and page/DPI commands.

- **Commands:**
  - `'node.resize'(id: string, width: number, height: number): void`
  - `'node.setStroke'(id: string, stroke: StrokeStyle | null): void`
  - `'node.setFill'(id: string, fill: Paint | null): void`
  - `'node.setOpacity'(id: string, opacity: number): void`
  - `'node.setBlendMode'(id: string, blendMode: BlendMode): void`
  - `'node.reorder'(id: string, toIndex: number): void`
  - `'page.setDpi'(dpi: number): void`
  - `'page.add'(overrides?: Partial<PageSurface>): PageSurface`
  - `'page.resize'(pageId: string, width: number, height: number): void`
  - `'page.setMargin'(pageId: string, margin: number): void`

---

## `cropPlugin()` (`paperkit/plugins/crop`)
Non-destructive image cropping (preserving out-of-bounds `CropRect` offsets) and perspective homography warping.

- **Commands:**
  - `'edit.setCrop'(nodeId: string, crop: CropRect): void`
  - `'edit.warpPerspective'(nodeId: string, dstCorners: readonly [Point2D, Point2D, Point2D, Point2D]): void`

---

## `textPlugin()` (`paperkit/plugins/text`)
Creates and edits wrapped, styled `TextNode` layers in canonical document pixels.

- **Commands:**
  - `'text.create'(options?: CreateTextOptions): TextNode`
  - `'text.setText'(id: string, text: string): void`
  - `'text.setStyle'(id: string, style: UpdateTextStyleOptions): void`
