/** Parsed RGBA color with 8-bit integer channels in `[0, 255]`. */
export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(255, Math.max(0, Math.round(n)));
}

/**
 * Parse CSS hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), `rgb(...)`, `rgba(...)`,
 * or `'transparent'` strings into an 8-bit `RgbaColor`, returning `null` when invalid.
 */
export function parseColor(input: string | null | undefined): RgbaColor | null {
  if (typeof input !== 'string') {
    return null;
  }
  const s = input.trim();
  if (!s) {
    return null;
  }
  if (s.toLowerCase() === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) {
      return null;
    }
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) : 255;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255;
      return { r, g, b, a };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(s);
  if (rgbMatch) {
    const parts = rgbMatch[1].split(',').map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) {
      return null;
    }
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isFinite(n))) {
      return null;
    }
    const r = clampByte(nums[0]);
    const g = clampByte(nums[1]);
    const b = clampByte(nums[2]);
    const a = parts.length === 4 ? clampByte(nums[3] * 255) : 255;
    return { r, g, b, a };
  }

  return null;
}

/** Convert an `RgbaColor` to normalized `[0..1]` float4 `[r, g, b, a]`. */
export function colorToFloat4(
  c: RgbaColor,
  opacityMultiplier: number = 1,
): readonly [number, number, number, number] {
  const alpha = Math.min(1, Math.max(0, (c.a / 255) * opacityMultiplier));
  return [c.r / 255, c.g / 255, c.b / 255, alpha];
}

/** Convert an `RgbaColor` to premultiplied normalized `[0..1]` float4 `[r*a, g*a, b*a, a]`. */
export function colorToPremultipliedFloat4(
  c: RgbaColor,
  opacityMultiplier: number = 1,
): readonly [number, number, number, number] {
  const [r, g, b, a] = colorToFloat4(c, opacityMultiplier);
  return [r * a, g * a, b * a, a];
}
