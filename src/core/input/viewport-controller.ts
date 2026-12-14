import type { Point2D, Rect2D } from '../../utils/geo.ts';
import { invertMat2D, type Mat2D } from '../../utils/matrix.ts';
import type { PageSurface } from '../document/types.ts';
import { Observable } from '../observable.ts';

/** Immutable viewport camera state. */
export interface ViewportState {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly width: number;
  readonly height: number;
}

/** Derived viewport transform matrices. */
export interface ViewportMatrix {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly matrix: Mat2D;
  readonly inverse: Mat2D;
}

const MIN_ZOOM = 0.02;
const MAX_ZOOM = 32;

function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/**
 * Headless viewport camera controller mapping between canvas coordinates
 * and CSS pixel screen coordinates.
 */
export class ViewportController {
  readonly state$: Observable<ViewportState>;

  constructor(initial: Partial<ViewportState> = {}) {
    this.state$ = new Observable<ViewportState>({
      zoom: clampZoom(initial.zoom ?? 1),
      panX: initial.panX ?? 0,
      panY: initial.panY ?? 0,
      width: Math.max(1, initial.width ?? 800),
      height: Math.max(1, initial.height ?? 600),
    });
  }

  get zoom(): number {
    return this.state$.get().zoom;
  }

  get panX(): number {
    return this.state$.get().panX;
  }

  get panY(): number {
    return this.state$.get().panY;
  }

  get width(): number {
    return this.state$.get().width;
  }

  get height(): number {
    return this.state$.get().height;
  }

  /** Return the current affine canvas-to-screen matrix and its inverse. */
  get matrix(): ViewportMatrix {
    const s = this.state$.get();
    const matrix: Mat2D = [s.zoom, 0, 0, s.zoom, s.panX, s.panY];
    const inverse = invertMat2D(matrix) ?? [1, 0, 0, 1, 0, 0];
    return {
      zoom: s.zoom,
      panX: s.panX,
      panY: s.panY,
      matrix,
      inverse,
    };
  }

  /** Update the viewport CSS dimensions. */
  setViewportSize(width: number, height: number): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const prev = this.state$.get();
    if (prev.width === w && prev.height === h) return;
    this.state$.set({ ...prev, width: w, height: h });
  }

  /** Directly set zoom and pan values. */
  setTransform(zoom: number, panX: number, panY: number): void {
    const prev = this.state$.get();
    const nextZoom = clampZoom(zoom);
    if (
      prev.zoom === nextZoom &&
      prev.panX === panX &&
      prev.panY === panY
    ) {
      return;
    }
    this.state$.set({ ...prev, zoom: nextZoom, panX, panY });
  }

  /** Multiply zoom by `factor`, optionally keeping `screenPivot` fixed. */
  zoomBy(factor: number, screenPivot?: Point2D): void {
    const prev = this.state$.get();
    const nextZoom = clampZoom(prev.zoom * factor);
    const pivot = screenPivot ?? { x: prev.width / 2, y: prev.height / 2 };
    const canvasPivot = {
      x: (pivot.x - prev.panX) / prev.zoom,
      y: (pivot.y - prev.panY) / prev.zoom,
    };
    const nextPanX = pivot.x - canvasPivot.x * nextZoom;
    const nextPanY = pivot.y - canvasPivot.y * nextZoom;
    this.state$.set({
      ...prev,
      zoom: nextZoom,
      panX: nextPanX,
      panY: nextPanY,
    });
  }

  /** Translate the viewport by `(dxScreen, dyScreen)`. */
  panBy(dxScreen: number, dyScreen: number): void {
    const prev = this.state$.get();
    this.state$.set({
      ...prev,
      panX: prev.panX + dxScreen,
      panY: prev.panY + dyScreen,
    });
  }

  /** Fit a world-space rectangle inside the viewport with optional screen padding. */
  fitToRect(rect: Rect2D, paddingPx: number = 32): void {
    const prev = this.state$.get();
    const pad = Math.max(0, paddingPx);
    const availW = Math.max(1, prev.width - pad * 2);
    const availH = Math.max(1, prev.height - pad * 2);
    if (rect.width <= 0 || rect.height <= 0) return;

    const zoom = clampZoom(Math.min(availW / rect.width, availH / rect.height));
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const panX = prev.width / 2 - cx * zoom;
    const panY = prev.height / 2 - cy * zoom;
    this.state$.set({ ...prev, zoom, panX, panY });
  }

  /** Fit a `PageSurface` into the viewport. */
  fitToPage(page: PageSurface, paddingPx: number = 32): void {
    this.fitToRect(
      { x: page.x, y: page.y, width: page.width, height: page.height },
      paddingPx,
    );
  }

  /** Convert a point from screen CSS pixels to canonical canvas pixels. */
  screenToCanvas(pt: Point2D): Point2D {
    const s = this.state$.get();
    return {
      x: (pt.x - s.panX) / s.zoom,
      y: (pt.y - s.panY) / s.zoom,
    };
  }

  /** Convert a point from canonical canvas pixels to screen CSS pixels. */
  canvasToScreen(pt: Point2D): Point2D {
    const s = this.state$.get();
    return {
      x: pt.x * s.zoom + s.panX,
      y: pt.y * s.zoom + s.panY,
    };
  }

  /** Compute the currently visible rectangle in canvas coordinates. */
  getVisibleCanvasRect(): Rect2D {
    const s = this.state$.get();
    return {
      x: -s.panX / s.zoom,
      y: -s.panY / s.zoom,
      width: s.width / s.zoom,
      height: s.height / s.zoom,
    };
  }
}
