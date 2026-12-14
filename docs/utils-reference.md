# Utilities Reference (`paperkit/utils`)

All utilities are pure functions with zero DOM/WebGPU/WebGL dependencies. Import from `paperkit/utils` or individual subpaths (`paperkit/utils/<name>`).

---

## `paperkit/utils/units`
- **Constants:** `DEFAULT_DPI = 300`, `MIN_DPI = 72`, `MAX_DPI = 1200`, `MM_PER_INCH = 25.4`, `PT_PER_INCH = 72`
- **`UnitType`:** `'mm' | 'cm' | 'in' | 'px' | 'pt'`
- **`clampDpi(dpi)`:** Clamps into `[72, 1200]` (falls back to `300` on non-finite input).
- **`toPx(value, unit, dpi?)` / `fromPx(px, unit, dpi?)`:** Converts between physical units and canonical pixels.
- **`mmToPt(mm)` / `ptToMm(pt)` / `pxToPt(px, dpi?)` / `ptToPx(pt, dpi?)`:** Direct typographic point helpers.

## `paperkit/utils/geo`
- **Types:** `Point2D`, `Size2D`, `Rect2D`, `HomographyMatrix` (9-element row-major 3x3).
- **`dot(a, b)` / `dist(a, b)`:** 2D vector dot product and Euclidean distance.
- **`fitContain(src, dst)`:** Proportionally fits `src` inside `dst` centered.
- **`snapAngle(angleDeg, stepDeg?, thresholdDeg?)`:** Snaps angle to nearest step when within threshold.
- **`computeRotatedRectAabb(rect, rotationDeg)` / `computeUnionBounds(rects)`:** Axis-aligned bounding boxes.
- **`computeHomography(src4, dst4)` / `applyHomography(H, pt)`:** 4-point projective warp solver & evaluator.

## `paperkit/utils/matrix`
- **`Mat2D`:** Column-major 6-tuple `[a, b, c, d, tx, ty]`, `IDENTITY_MAT2D`.
- **`multiplyMat2D(m1, m2)` / `invertMat2D(m)` / `transformPoint(m, p)`**
- **`composeNodeMatrix(node)`:** Maps local `[0..width, 0..height]` into world coordinates (applying `flipX`/`flipY` and `rotationDeg` around node center).
- **`decomposeMat2D(m)`:** Extracts `{ tx, ty, scaleX, scaleY, rotationDeg, skewX }`.

## `paperkit/utils/bezier`
- **`evalQuadratic(p0, p1, p2, t)` / `evalCubic(p0, p1, p2, p3, t)`**
- **`splitCubic(p0, p1, p2, p3, t)`:** De Casteljau split into two cubic segments.
- **`cubicBounds(p0, p1, p2, p3)`:** Tight analytical AABB from derivative roots.
- **`flattenCubic(p0, p1, p2, p3, tolerancePx?)`:** Adaptive recursive polyline flattening.
- **`simplifyPolylineRDP(pts, epsilon)`:** Ramer-Douglas-Peucker simplification.
- **`fitCubicBeziers(pts, errorThreshold?)`:** Schneider curve fitting returning smooth `M`/`C` `PathCommand[]`.

## `paperkit/utils/path`
- **`PathCommand`:** Discriminated union of `M`, `L`, `Q`, `C`, `Z`.
- **`parseSvgPath(d)` / `serializeSvgPath(cmds)`:** Parses `M/m`, `L/l`, `H/h`, `V/v`, `Q/q`, `T/t`, `C/c`, `S/s`, `A/a`, `Z/z` into normalized absolute `PathCommand[]`.
- **`scalePathCommands(cmds, sx, sy)` / `flattenPath(cmds, tolerance?)` / `flattenPathContours(cmds, tolerance?)`**
- **`computePathBounds(cmds)` / `isPointInPath(pt, cmds, fillRule?)` / `distanceToPathStroke(pt, cmds, closed?)`**

## `paperkit/utils/tessellate`
- **`tessellateFill(contours, fillRule?)`:** Self-contained earcut polygon & hole triangulation (`'nonzero'` and `'evenodd'`), safely returning empty mesh on degenerate/collinear inputs.
- **`tessellateStroke(contours, closed, style)`:** Triangle-mesh stroke expansion supporting `cap` (`'butt' | 'round' | 'square'`), `join` (`'miter' | 'round' | 'bevel'`), `miterLimit`, `dashArray`, and `dashOffset`.
- **`getCachedNodeMesh(node)`:** `WeakMap`-memoized fill + stroke mesh cache keyed by immutable geometry + stroke identity.

## `paperkit/utils/color`
- **`parseColor(input)`:** Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `rgba(...)`, and `'transparent'` into 8-bit `RgbaColor` (`null` on invalid input).
- **`colorToFloat4(c, opacity?)` / `colorToPremultipliedFloat4(c, opacity?)`**

## `paperkit/utils/packer`
- **`packRects(container, rects, options?)`:** Shelf rectangle packer supporting `gap`, `padding`, and `alignment` (`'left' | 'center' | 'right' | 'all'`).
