import type { Rect2D } from './geo.ts';

/** Horizontal alignment options for packed shelf rows. */
export type PackAlignment = 'left' | 'center' | 'right' | 'all';

/** Options controlling shelf rectangle packing. */
export interface PackOptions {
  readonly gap?: number;
  readonly padding?: number;
  readonly alignment?: PackAlignment;
}

/**
 * Pack rectangles onto horizontal shelves inside `container` with configurable
 * `gap`, `padding`, and row `alignment`. Preserves input order and original sizes.
 */
export function packRects(
  container: Rect2D,
  rects: readonly Rect2D[],
  options: PackOptions = {},
): Rect2D[] {
  if (rects.length === 0) {
    return [];
  }

  const gap = Math.max(0, options.gap ?? 0);
  const padding = Math.max(0, options.padding ?? 0);
  const alignment: PackAlignment = options.alignment ?? 'left';

  const innerX = container.x + padding;
  const innerY = container.y + padding;
  const innerWidth = Math.max(0, container.width - padding * 2);

  interface Row {
    readonly indices: number[];
    width: number;
    height: number;
    y: number;
  }

  const rows: Row[] = [];
  let cursorY = innerY;
  let currentRow: Row | null = null;

  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const w = Math.max(0, r.width);
    const h = Math.max(0, r.height);

    if (currentRow === null) {
      currentRow = { indices: [i], width: w, height: h, y: cursorY };
      continue;
    }

    const nextWidth = currentRow.width + gap + w;
    if (nextWidth <= innerWidth) {
      currentRow.indices.push(i);
      currentRow.width = nextWidth;
      if (h > currentRow.height) {
        currentRow.height = h;
      }
    } else {
      rows.push(currentRow);
      cursorY += currentRow.height + gap;
      currentRow = { indices: [i], width: w, height: h, y: cursorY };
    }
  }

  if (currentRow !== null) {
    rows.push(currentRow);
  }

  const out: Rect2D[] = new Array<Rect2D>(rects.length);
  for (const row of rows) {
    const extraSpace = Math.max(0, innerWidth - row.width);
    let cursorX = innerX;
    let itemGap = gap;

    if (alignment === 'center') {
      cursorX = innerX + extraSpace / 2;
    } else if (alignment === 'right') {
      cursorX = innerX + extraSpace;
    } else if (alignment === 'all') {
      if (row.indices.length > 1) {
        itemGap = gap + extraSpace / (row.indices.length - 1);
      } else {
        cursorX = innerX + extraSpace / 2;
      }
    }

    for (const idx of row.indices) {
      const r = rects[idx];
      out[idx] = {
        x: cursorX,
        y: row.y,
        width: r.width,
        height: r.height,
      };
      cursorX += Math.max(0, r.width) + itemGap;
    }
  }

  return out;
}
