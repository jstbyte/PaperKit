import type { AssetId, AssetStore } from '../../core/assets/asset-store.ts';
import type { FilterEffect } from '../../core/document/types.ts';
import { buildFilterLut } from '../../core/render/lut.ts';

const TEX_COPY_DST = typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.COPY_DST : 0x02;
const TEX_BINDING = typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.TEXTURE_BINDING : 0x04;
const TEX_RENDER_ATTACHMENT =
  typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.RENDER_ATTACHMENT : 0x10;

interface CachedTexture {
  readonly texture: GPUTexture;
  readonly revision: number;
}

/**
 * Manages GPU textures for `ImageAsset`s, `MaskAsset`s, `256x1` filter LUTs,
 * and shared default textures, disposing stale GPU resources cleanly.
 */
export class WebGPUTextureCache {
  private readonly device: GPUDevice;
  private readonly images = new Map<AssetId, CachedTexture>();
  private readonly masks = new Map<AssetId, CachedTexture>();
  private readonly luts = new WeakMap<readonly FilterEffect[], GPUTexture>();
  private readonly filterIds = new WeakMap<readonly FilterEffect[], number>();
  private nextFilterSeq = 1;
  private readonly trackedLuts: GPUTexture[] = [];
  private readonly bindGroups = new Map<string, GPUBindGroup>();

  readonly defaultMaskTex: GPUTexture;
  readonly identityLutTex: GPUTexture;

  constructor(device: GPUDevice) {
    this.device = device;
    this.defaultMaskTex = this.createRgbaTexture(1, 1, new Uint8Array([255, 255, 255, 255]));
    this.identityLutTex = this.createRgbaTexture(256, 1, buildFilterLut([]));
  }

  private createRgbaTexture(width: number, height: number, data: Uint8Array): GPUTexture {
    const tex = this.device.createTexture({
      size: { width: Math.max(1, width), height: Math.max(1, height) },
      format: 'rgba8unorm',
      usage: TEX_BINDING | TEX_COPY_DST,
    });
    this.device.queue.writeTexture(
      { texture: tex },
      data as Uint8Array<ArrayBuffer>,
      { bytesPerRow: Math.max(1, width) * 4 },
      { width: Math.max(1, width), height: Math.max(1, height) },
    );
    return tex;
  }

  /** Retrieve or upload a `GPUTexture` for an `ImageAsset`. */
  getImageTexture(assets: AssetStore, assetId: AssetId): GPUTexture | null {
    const asset = assets.getImage(assetId);
    if (!asset) return null;

    const cached = this.images.get(assetId);
    if (cached && cached.revision === asset.revision) {
      return cached.texture;
    }
    if (cached) {
      cached.texture.destroy();
      this.invalidateBindGroupsForAsset(assetId);
    }

    const w = Math.max(1, asset.width);
    const h = Math.max(1, asset.height);
    const tex = this.device.createTexture({
      size: { width: w, height: h },
      format: 'rgba8unorm',
      usage: TEX_BINDING | TEX_COPY_DST | TEX_RENDER_ATTACHMENT,
    });

    const bmp = asset.bitmap as unknown as {
      data?: Uint8Array | Uint8ClampedArray;
    };
    if (bmp.data && bmp.data.length >= w * h * 4) {
      this.device.queue.writeTexture(
        { texture: tex },
        bmp.data as Uint8Array<ArrayBuffer>,
        { bytesPerRow: w * 4 },
        { width: w, height: h },
      );
    } else if (
      typeof ImageBitmap !== 'undefined' &&
      asset.bitmap instanceof ImageBitmap
    ) {
      this.device.queue.copyExternalImageToTexture(
        { source: asset.bitmap },
        { texture: tex },
        { width: w, height: h },
      );
    }

    this.images.set(assetId, { texture: tex, revision: asset.revision });
    return tex;
  }

  /** Retrieve or upload an RGBA `GPUTexture` for a `MaskAsset` (or default 1x1 white). */
  getMaskTexture(assets: AssetStore, maskId: AssetId | null): GPUTexture {
    if (!maskId) return this.defaultMaskTex;
    const asset = assets.getMask(maskId);
    if (!asset || asset.width <= 0 || asset.height <= 0 || asset.data.length === 0) {
      return this.defaultMaskTex;
    }

    const cached = this.masks.get(maskId);
    if (cached && cached.revision === asset.revision) {
      return cached.texture;
    }
    if (cached) {
      cached.texture.destroy();
      this.invalidateBindGroupsForAsset(maskId);
    }

    const rgba = new Uint8Array(asset.width * asset.height * 4);
    for (let i = 0; i < asset.data.length; i++) {
      const v = asset.data[i];
      const o = i * 4;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
    const tex = this.createRgbaTexture(asset.width, asset.height, rgba);
    this.masks.set(maskId, { texture: tex, revision: asset.revision });
    return tex;
  }

  /** Retrieve or upload a `256x1` RGBA8 LUT texture for `filters`. */
  getLutTexture(filters: readonly FilterEffect[]): GPUTexture {
    if (filters.length === 0) return this.identityLutTex;
    const cached = this.luts.get(filters);
    if (cached) return cached;
    const lutData = buildFilterLut(filters);
    const tex = this.createRgbaTexture(256, 1, lutData);
    this.luts.set(filters, tex);
    this.trackedLuts.push(tex);
    return tex;
  }

  private getFilterKey(filters: readonly FilterEffect[]): number {
    if (filters.length === 0) return 0;
    let id = this.filterIds.get(filters);
    if (id === undefined) {
      id = this.nextFilterSeq++;
      this.filterIds.set(filters, id);
    }
    return id;
  }

  /** Get or create the texture `GPUBindGroup` for an `ImageNode` draw. */
  getImageBindGroup(
    layout: GPUBindGroupLayout,
    sampler: GPUSampler,
    assets: AssetStore,
    imageId: AssetId,
    maskId: AssetId | null,
    filters: readonly FilterEffect[],
  ): GPUBindGroup | null {
    const imgTex = this.getImageTexture(assets, imageId);
    if (!imgTex) return null;
    const maskTex = this.getMaskTexture(assets, maskId);
    const imgRev = this.images.get(imageId)?.revision ?? 0;
    const maskRev = maskId ? (this.masks.get(maskId)?.revision ?? 0) : 0;
    const filterKey = this.getFilterKey(filters);
    const key = `${imageId}:${imgRev}:${maskId ?? 'none'}:${maskRev}:${filterKey}`;

    const cached = this.bindGroups.get(key);
    if (cached) return cached;

    const lutTex = this.getLutTexture(filters);
    const bg = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: imgTex.createView() },
        { binding: 2, resource: lutTex.createView() },
        { binding: 3, resource: maskTex.createView() },
      ],
    });
    if (this.bindGroups.size > 512) {
      const oldest = this.bindGroups.keys().next().value;
      if (oldest !== undefined) this.bindGroups.delete(oldest);
    }
    this.bindGroups.set(key, bg);
    return bg;
  }

  /** Invalidate cached image/mask textures matching `assetId`. */
  invalidateAsset(assetId: AssetId): void {
    const img = this.images.get(assetId);
    if (img) {
      img.texture.destroy();
      this.images.delete(assetId);
    }
    const mask = this.masks.get(assetId);
    if (mask) {
      mask.texture.destroy();
      this.masks.delete(assetId);
    }
    this.invalidateBindGroupsForAsset(assetId);
  }

  private invalidateBindGroupsForAsset(assetId: AssetId): void {
    for (const key of Array.from(this.bindGroups.keys())) {
      if (key.includes(assetId)) {
        this.bindGroups.delete(key);
      }
    }
  }

  /** Destroy every cached GPU texture. */
  dispose(): void {
    for (const entry of this.images.values()) entry.texture.destroy();
    for (const entry of this.masks.values()) entry.texture.destroy();
    for (const tex of this.trackedLuts) tex.destroy();
    this.images.clear();
    this.masks.clear();
    this.trackedLuts.length = 0;
    this.bindGroups.clear();
    this.defaultMaskTex.destroy();
    this.identityLutTex.destroy();
  }
}
