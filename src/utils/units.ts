/** Default canonical document resolution in dots per inch. */
export const DEFAULT_DPI = 300;

/** Minimum supported document resolution in dots per inch. */
export const MIN_DPI = 72;

/** Maximum supported document resolution in dots per inch. */
export const MAX_DPI = 1200;

/** Millimeters per inch (exact international standard). */
export const MM_PER_INCH = 25.4;

/** Typographic points per inch (exact PostScript/PDF point). */
export const PT_PER_INCH = 72;

/** Supported physical and pixel unit identifiers. */
export type UnitType = 'mm' | 'cm' | 'in' | 'px' | 'pt';

/** Clamp a DPI value into `[MIN_DPI, MAX_DPI]`, falling back to `DEFAULT_DPI` when non-finite. */
export function clampDpi(dpi: number): number {
  if (!Number.isFinite(dpi)) {
    return DEFAULT_DPI;
  }
  return Math.min(MAX_DPI, Math.max(MIN_DPI, dpi));
}

/** Convert a measurement in `unit` into canonical document pixels at `dpi`. */
export function toPx(value: number, unit: UnitType, dpi: number = DEFAULT_DPI): number {
  const safeDpi = clampDpi(dpi);
  switch (unit) {
    case 'px':
      return value;
    case 'in':
      return value * safeDpi;
    case 'mm':
      return (value / MM_PER_INCH) * safeDpi;
    case 'cm':
      return ((value * 10) / MM_PER_INCH) * safeDpi;
    case 'pt':
      return (value / PT_PER_INCH) * safeDpi;
  }
}

/** Convert canonical document pixels at `dpi` into `unit`. */
export function fromPx(px: number, unit: UnitType, dpi: number = DEFAULT_DPI): number {
  const safeDpi = clampDpi(dpi);
  switch (unit) {
    case 'px':
      return px;
    case 'in':
      return px / safeDpi;
    case 'mm':
      return (px / safeDpi) * MM_PER_INCH;
    case 'cm':
      return ((px / safeDpi) * MM_PER_INCH) / 10;
    case 'pt':
      return (px / safeDpi) * PT_PER_INCH;
  }
}

/** Convert millimeters directly to PDF/typographic points. */
export function mmToPt(mm: number): number {
  return (mm / MM_PER_INCH) * PT_PER_INCH;
}

/** Convert PDF/typographic points directly to millimeters. */
export function ptToMm(pt: number): number {
  return (pt / PT_PER_INCH) * MM_PER_INCH;
}

/** Convert canonical pixels at `dpi` to PDF/typographic points. */
export function pxToPt(px: number, dpi: number = DEFAULT_DPI): number {
  return (px / clampDpi(dpi)) * PT_PER_INCH;
}

/** Convert PDF/typographic points to canonical pixels at `dpi`. */
export function ptToPx(pt: number, dpi: number = DEFAULT_DPI): number {
  return (pt / PT_PER_INCH) * clampDpi(dpi);
}
