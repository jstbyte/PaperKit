import type { MaskAsset } from '../assets/types.ts';

function buildGaussianKernel(radius: number): Float32Array {
  const r = Math.max(1, Math.ceil(radius));
  const sigma = Math.max(0.5, radius / 2);
  const twoSigmaSq = 2 * sigma * sigma;
  const kernel = new Float32Array(r * 2 + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const w = Math.exp(-(i * i) / twoSigmaSq);
    kernel[i + r] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) {
    kernel[i] /= sum;
  }
  return kernel;
}

function resampleMaskAlphaBilinear(
  data: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const out = new Float32Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const fy = dstH > 1 ? (y / (dstH - 1)) * (srcH - 1) : 0;
    const y0 = Math.floor(fy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < dstW; x++) {
      const fx = dstW > 1 ? (x / (dstW - 1)) * (srcW - 1) : 0;
      const x0 = Math.floor(fx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const tx = fx - x0;

      const v00 = (data[y0 * srcW + x0] ?? 0) / 255;
      const v10 = (data[y0 * srcW + x1] ?? 0) / 255;
      const v01 = (data[y1 * srcW + x0] ?? 0) / 255;
      const v11 = (data[y1 * srcW + x1] ?? 0) / 255;

      const top = v00 + (v10 - v00) * tx;
      const bot = v01 + (v11 - v01) * tx;
      out[y * dstW + x] = top + (bot - top) * ty;
    }
  }
  return out;
}

/**
 * Compute normalized `[0..1]` feathered alpha buffer for a `MaskAsset`,
 * scaling small masks up modestly when `featherPx` exceeds native mask resolution.
 */
export function featherMaskAlpha(
  mask: MaskAsset,
  featherPx: number,
  nodeWidthPx: number,
  nodeHeightPx: number,
): { readonly width: number; readonly height: number; readonly alpha: Float32Array } {
  const w = Math.max(1, mask.width);
  const h = Math.max(1, mask.height);
  if (!Number.isFinite(featherPx) || featherPx <= 0 || nodeWidthPx <= 0 || nodeHeightPx <= 0) {
    const alpha = new Float32Array(w * h);
    for (let i = 0; i < alpha.length; i++) {
      alpha[i] = (mask.data[i] ?? 0) / 255;
    }
    return { width: w, height: h, alpha };
  }

  let workW = w;
  let workH = h;
  if (w < 64 && nodeWidthPx > w) {
    workW = Math.min(128, Math.max(w, Math.round(nodeWidthPx)));
  }
  if (h < 64 && nodeHeightPx > h) {
    workH = Math.min(128, Math.max(h, Math.round(nodeHeightPx)));
  }

  // Bound working resolution when blur radius is large so Gaussian blur remains sub-millisecond
  const MAX_BLUR_RADIUS = 10;
  const rawRx = (featherPx * workW) / Math.max(1, nodeWidthPx);
  const rawRy = (featherPx * workH) / Math.max(1, nodeHeightPx);
  if (rawRx > MAX_BLUR_RADIUS) {
    workW = Math.max(8, Math.round((MAX_BLUR_RADIUS * nodeWidthPx) / featherPx));
  }
  if (rawRy > MAX_BLUR_RADIUS) {
    workH = Math.max(8, Math.round((MAX_BLUR_RADIUS * nodeHeightPx) / featherPx));
  }
  workW = Math.min(workW, 512);
  workH = Math.min(workH, 512);

  const base =
    workW === w && workH === h
      ? (() => {
          const buf = new Float32Array(w * h);
          for (let i = 0; i < buf.length; i++) buf[i] = (mask.data[i] ?? 0) / 255;
          return buf;
        })()
      : resampleMaskAlphaBilinear(mask.data, w, h, workW, workH);

  const radiusX = (featherPx * workW) / Math.max(1, nodeWidthPx);
  const radiusY = (featherPx * workH) / Math.max(1, nodeHeightPx);

  const horiz = new Float32Array(workW * workH);
  if (radiusX > 0.25) {
    const kx = buildGaussianKernel(radiusX);
    const rx = (kx.length - 1) >> 1;
    for (let y = 0; y < workH; y++) {
      const rowOff = y * workW;
      for (let x = 0; x < workW; x++) {
        let acc = 0;
        for (let k = -rx; k <= rx; k++) {
          const sx = Math.min(workW - 1, Math.max(0, x + k));
          acc += base[rowOff + sx] * kx[k + rx];
        }
        horiz[rowOff + x] = acc;
      }
    }
  } else {
    horiz.set(base);
  }

  const out = new Float32Array(workW * workH);
  if (radiusY > 0.25) {
    const ky = buildGaussianKernel(radiusY);
    const ry = (ky.length - 1) >> 1;
    for (let y = 0; y < workH; y++) {
      for (let x = 0; x < workW; x++) {
        let acc = 0;
        for (let k = -ry; k <= ry; k++) {
          const sy = Math.min(workH - 1, Math.max(0, y + k));
          acc += horiz[sy * workW + x] * ky[k + ry];
        }
        out[y * workW + x] = Math.min(1, Math.max(0, acc));
      }
    }
  } else {
    out.set(horiz);
  }

  return { width: workW, height: workH, alpha: out };
}

/** Build an RGBA8 texture payload from a `MaskAsset` with optional `featherPx` blur. */
export function featherMaskRgba(
  mask: MaskAsset,
  featherPx: number,
  nodeWidthPx: number,
  nodeHeightPx: number,
): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } {
  const { width, height, alpha } = featherMaskAlpha(
    mask,
    featherPx,
    nodeWidthPx,
    nodeHeightPx,
  );
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < alpha.length; i++) {
    const v = Math.round(Math.min(1, Math.max(0, alpha[i])) * 255);
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
  return { width, height, rgba };
}
