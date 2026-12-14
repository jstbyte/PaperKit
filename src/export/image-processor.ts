import type { AssetStore } from '../core/assets/asset-store.ts';
import type { ImageAsset } from '../core/assets/types.ts';
import type { ImageNode } from '../core/document/types.ts';
import {
  applyLutToRgba,
  buildFilterLut,
  extractColorAdjustParams,
} from '../core/render/lut.ts';
import { featherMaskAlpha } from '../core/render/mask-feather.ts';
import { parseColor } from '../utils/color.ts';
import { applyHomography } from '../utils/geo.ts';

function extractSourceRgba(
  asset: ImageAsset,
): Uint8Array | Uint8ClampedArray | null {
  const bmpData = (
    asset.bitmap as unknown as { data?: Uint8Array | Uint8ClampedArray }
  ).data;
  if (bmpData && bmpData.length >= asset.width * asset.height * 4) {
    return bmpData;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const scratch = new OffscreenCanvas(asset.width, asset.height);
    const sctx = scratch.getContext('2d');
    if (sctx) {
      sctx.drawImage(asset.bitmap as unknown as CanvasImageSource, 0, 0);
      return sctx.getImageData(0, 0, asset.width, asset.height).data;
    }
  }
  return null;
}

function sampleBilinearRgba(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  u: number,
  v: number,
): readonly [number, number, number, number] {
  const fx = Math.min(srcW - 1, Math.max(0, u * srcW - 0.5));
  const fy = Math.min(srcH - 1, Math.max(0, v * srcH - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(srcW - 1, x0 + 1);
  const y1 = Math.min(srcH - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const o00 = (y0 * srcW + x0) * 4;
  const o10 = (y0 * srcW + x1) * 4;
  const o01 = (y1 * srcW + x0) * 4;
  const o11 = (y1 * srcW + x1) * 4;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  return [
    src[o00] * w00 + src[o10] * w10 + src[o01] * w01 + src[o11] * w11,
    src[o00 + 1] * w00 + src[o10 + 1] * w10 + src[o01 + 1] * w01 + src[o11 + 1] * w11,
    src[o00 + 2] * w00 + src[o10 + 2] * w10 + src[o01 + 2] * w01 + src[o11 + 2] * w11,
    src[o00 + 3] * w00 + src[o10 + 3] * w10 + src[o01 + 3] * w01 + src[o11 + 3] * w11,
  ];
}

function sampleBilinearMask(
  alpha: Float32Array,
  maskW: number,
  maskH: number,
  u: number,
  v: number,
): number {
  const cu = Math.min(1, Math.max(0, u));
  const cv = Math.min(1, Math.max(0, v));
  const fx = Math.min(maskW - 1, Math.max(0, cu * (maskW - 1)));
  const fy = Math.min(maskH - 1, Math.max(0, cv * (maskH - 1)));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(maskW - 1, x0 + 1);
  const y1 = Math.min(maskH - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const v00 = alpha[y0 * maskW + x0];
  const v10 = alpha[y0 * maskW + x1];
  const v01 = alpha[y1 * maskW + x0];
  const v11 = alpha[y1 * maskW + x1];
  const top = v00 + (v10 - v00) * tx;
  const bot = v01 + (v11 - v01) * tx;
  return top + (bot - top) * ty;
}

/**
 * Rasterize an `ImageNode` into straight RGBA8 bytes matching GPU shader semantics:
 * inverse homography, out-of-bounds crop padding, LUT + saturation filters,
 * feathered alpha masking, and `backgroundColor` compositing.
 */
export function renderImageNodeToRgba(
  node: ImageNode,
  assets: AssetStore,
  targetW: number,
  targetH: number,
): Uint8Array | null {
  const asset = assets.getImage(node.assetId);
  if (!asset || asset.width <= 0 || asset.height <= 0) return null;
  const src = extractSourceRgba(asset);
  if (!src) return null;

  const outW = Math.max(1, Math.round(targetW));
  const outH = Math.max(1, Math.round(targetH));
  const out = new Uint8Array(outW * outH * 4);

  const hasFilters = node.filters.length > 0;
  const lut = hasFilters ? buildFilterLut(node.filters) : null;
  const { saturation } = hasFilters
    ? extractColorAdjustParams(node.filters)
    : { saturation: 1 };

  const maskAsset = node.mask ? assets.getMask(node.mask.assetId) : undefined;
  const featheredMask =
    maskAsset && maskAsset.width > 0 && maskAsset.height > 0 && maskAsset.data.length > 0
      ? featherMaskAlpha(
          maskAsset,
          node.mask!.feather,
          Math.max(1, node.width),
          Math.max(1, node.height),
        )
      : null;

  const bg = node.backgroundColor ? parseColor(node.backgroundColor) : null;
  const bgValid = Boolean(bg && bg.a > 0);
  const bgA = bgValid ? bg!.a / 255 : 0;

  const invH = node.homography && node.homography.length >= 9 ? node.homography : null;
  const pxScratch = new Uint8Array(4);

  for (let y = 0; y < outH; y++) {
    const baseV = (y + 0.5) / outH;
    for (let x = 0; x < outW; x++) {
      const baseU = (x + 0.5) / outW;
      const uv = invH ? applyHomography(invH, { x: baseU, y: baseV }) : { x: baseU, y: baseV };
      const sampleU = node.crop.x + uv.x * node.crop.width;
      const sampleV = node.crop.y + uv.y * node.crop.height;

      const inBounds =
        uv.x >= 0 &&
        uv.x <= 1 &&
        uv.y >= 0 &&
        uv.y <= 1 &&
        sampleU >= 0 &&
        sampleU <= 1 &&
        sampleV >= 0 &&
        sampleV <= 1;

      const dstOff = (y * outW + x) * 4;
      if (!inBounds) {
        if (bgValid && bg) {
          out[dstOff] = bg.r;
          out[dstOff + 1] = bg.g;
          out[dstOff + 2] = bg.b;
          out[dstOff + 3] = bg.a;
        }
        continue;
      }

      const [sr, sg, sb, sa] = sampleBilinearRgba(
        src,
        asset.width,
        asset.height,
        sampleU,
        sampleV,
      );
      let r = Math.round(sr);
      let g = Math.round(sg);
      let b = Math.round(sb);

      if (lut) {
        pxScratch[0] = r;
        pxScratch[1] = g;
        pxScratch[2] = b;
        pxScratch[3] = 255;
        applyLutToRgba(pxScratch, lut, saturation);
        r = pxScratch[0];
        g = pxScratch[1];
        b = pxScratch[2];
      }

      let maskAlpha = 1;
      if (featheredMask) {
        const rawM = sampleBilinearMask(
          featheredMask.alpha,
          featheredMask.width,
          featheredMask.height,
          uv.x,
          uv.y,
        );
        maskAlpha = node.mask!.inverted ? 1 - rawM : rawM;
      }

      const fgA = (sa / 255) * maskAlpha;
      if (bgValid && bg) {
        const outA = fgA + bgA * (1 - fgA);
        if (outA > 1e-6) {
          out[dstOff] = Math.round((r * fgA + bg.r * bgA * (1 - fgA)) / outA);
          out[dstOff + 1] = Math.round((g * fgA + bg.g * bgA * (1 - fgA)) / outA);
          out[dstOff + 2] = Math.round((b * fgA + bg.b * bgA * (1 - fgA)) / outA);
          out[dstOff + 3] = Math.round(outA * 255);
        }
      } else {
        out[dstOff] = r;
        out[dstOff + 1] = g;
        out[dstOff + 2] = b;
        out[dstOff + 3] = Math.round(fgA * 255);
      }
    }
  }

  return out;
}
