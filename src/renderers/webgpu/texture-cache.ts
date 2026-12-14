import { selectPreviewBitmap, type AssetId, type AssetStore } from '../../core/assets/asset-store.ts';
import type { BitmapLike } from '../../core/assets/types.ts';
import type { FilterEffect, GradientStop, MaskConfig } from '../../core/document/types.ts';
import {
  buildGradientRampRgba,
  serializeGradientStopsKey,
} from '../../core/render/gradient.ts';
import { buildFilterLut } from '../../core/render/lut.ts';
import { featherMaskRgba } from '../../core/render/mask-feather.ts';

const TEX_COPY_DST = typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.COPY_DST : 0x02;
const TEX_BINDING = typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.TEXTURE_BINDING : 0x04;
const TEX_RENDER_ATTACHMENT =
  typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.RENDER_ATTACHMENT : 0x10;

interface CachedImageTexture {
  readonly assetId: AssetId;
  readonly texture: GPUTexture;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
}

/** Options for `WebGPUTextureCache`. */
export interface WebGPUTextureCacheOptions {
  readonly maxImageTextureBytes?: number;
}

const DEFAULT_MAX_IMAGE_TEXTURE_BYTES = 128 * 1024 * 1024;

interface CachedMaskTexture {
  readonly texture: GPUTexture;
  readonly revision: number;
}

interface CachedInlineBitmap {
  readonly texture: GPUTexture;
  readonly bindGroup?: GPUBindGroup;
}

const MAX_INLINE_BITMAP_CACHE = 256;

/**
 * Manages GPU textures for `ImageAsset`s (including preview mipmaps),
 * `MaskAsset`s (including feathered masks), `256x1` filter LUTs,
 * inline overlay bitmaps, and shared default textures.
 */
export class WebGPUTextureCache {
  private readonly device: GPUDevice;
  private readonly maxImageTextureBytes: number;
  private readonly images = new Map<string, CachedImageTexture>();
  private readonly masks = new Map<AssetId, CachedMaskTexture>();
  private readonly featheredMasks = new Map<string, CachedMaskTexture>();
  private readonly luts = new WeakMap<readonly FilterEffect[], GPUTexture>();
  private readonly filterIds = new WeakMap<readonly FilterEffect[], number>();
  private readonly inlineBitmaps = new Map<BitmapLike, CachedInlineBitmap>();
  private readonly gradientRamps = new Map<string, CachedInlineBitmap>();
  private nextFilterSeq = 1;
  private readonly trackedLuts: GPUTexture[] = [];
  private readonly bindGroups = new Map<string, GPUBindGroup>();
  private readonly frameUsedKeys = new Set<string>();
  private readonly pendingDestroy: GPUTexture[] = [];
  private totalImageBytes = 0;

  readonly defaultMaskTex: GPUTexture;
  readonly identityLutTex: GPUTexture;

  constructor(device: GPUDevice, options: WebGPUTextureCacheOptions = {}) {
    this.device = device;
    this.maxImageTextureBytes = Math.max(
      0,
      options.maxImageTextureBytes ?? DEFAULT_MAX_IMAGE_TEXTURE_BYTES,
    );
    this.defaultMaskTex = this.createRgbaTexture(1, 1, new Uint8Array([255, 255, 255, 255]));
    this.identityLutTex = this.createRgbaTexture(256, 1, buildFilterLut([]));
  }

  /** Begin tracking image textures referenced during the active frame. */
  beginFrame(): void {
    this.frameUsedKeys.clear();
  }

  /** Destroy any evicted textures whose frame submission has completed. */
  endFrame(): void {
    for (const tex of this.pendingDestroy) {
      tex.destroy();
    }
    this.pendingDestroy.length = 0;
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

  private uploadBitmapToNewTexture(bitmap: BitmapLike): GPUTexture {
    const w = Math.max(1, bitmap.width);
    const h = Math.max(1, bitmap.height);
    const tex = this.device.createTexture({
      size: { width: w, height: h },
      format: 'rgba8unorm',
      usage: TEX_BINDING | TEX_COPY_DST | TEX_RENDER_ATTACHMENT,
    });

    const bmp = bitmap as unknown as {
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
      (typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) ||
      (typeof OffscreenCanvas !== 'undefined' && bitmap instanceof OffscreenCanvas)
    ) {
      this.device.queue.copyExternalImageToTexture(
        { source: bitmap as ImageBitmap | OffscreenCanvas },
        { texture: tex },
        { width: w, height: h },
      );
    }

    return tex;
  }

  /** Retrieve or upload a `GPUTexture` for an `ImageAsset`, choosing a preview mipmap when appropriate. */
  getImageTexture(
    assets: AssetStore,
    assetId: AssetId,
    targetWidthPx?: number,
    targetHeightPx?: number,
  ): CachedImageTexture | null {
    const asset = assets.getImage(assetId);
    if (!asset) return null;

    const chosenBitmap =
      targetWidthPx !== undefined && targetHeightPx !== undefined
        ? selectPreviewBitmap(asset, targetWidthPx, targetHeightPx)
        : asset.bitmap;

    const w = Math.max(1, chosenBitmap.width);
    const h = Math.max(1, chosenBitmap.height);
    const imgKey = `${assetId}:${w}x${h}`;

    const cached = this.images.get(imgKey);
    if (cached && cached.revision === asset.revision) {
      this.images.delete(imgKey);
      this.images.set(imgKey, cached);
      this.frameUsedKeys.add(imgKey);
      return cached;
    }

    // Evict any stale-revision resolution entries for this assetId
    for (const [k, prev] of Array.from(this.images.entries())) {
      if (prev.assetId === assetId && prev.revision !== asset.revision) {
        this.totalImageBytes -= prev.byteSize;
        this.images.delete(k);
        this.pendingDestroy.push(prev.texture);
        this.invalidateBindGroupsForAsset(assetId);
      }
    }

    const tex = this.uploadBitmapToNewTexture(chosenBitmap);
    const byteSize = w * h * 4;
    const entry: CachedImageTexture = {
      assetId,
      texture: tex,
      revision: asset.revision,
      width: w,
      height: h,
      byteSize,
    };
    this.images.set(imgKey, entry);
    this.totalImageBytes += byteSize;
    this.frameUsedKeys.add(imgKey);
    this.evictOverBudget();
    return entry;
  }

  private evictOverBudget(): void {
    if (this.totalImageBytes <= this.maxImageTextureBytes) return;
    for (const [k, entry] of Array.from(this.images.entries())) {
      if (this.totalImageBytes <= this.maxImageTextureBytes) break;
      if (this.frameUsedKeys.has(k)) continue;
      this.images.delete(k);
      this.totalImageBytes -= entry.byteSize;
      this.invalidateBindGroupsForImage(entry.assetId, entry.revision, entry.width, entry.height);
      this.pendingDestroy.push(entry.texture);
    }
  }

  /** Retrieve or upload a `GPUTexture` for an inline `BitmapLike` (used by overlays). */
  getBitmapTexture(bitmap: BitmapLike): GPUTexture {
    const cached = this.inlineBitmaps.get(bitmap);
    if (cached) {
      // Touch for LRU ordering
      this.inlineBitmaps.delete(bitmap);
      this.inlineBitmaps.set(bitmap, cached);
      return cached.texture;
    }
    if (this.inlineBitmaps.size >= MAX_INLINE_BITMAP_CACHE) {
      const oldest = this.inlineBitmaps.keys().next().value;
      if (oldest !== undefined) {
        const old = this.inlineBitmaps.get(oldest);
        if (old) this.pendingDestroy.push(old.texture);
        this.inlineBitmaps.delete(oldest);
      }
    }
    const tex = this.uploadBitmapToNewTexture(bitmap);
    this.inlineBitmaps.set(bitmap, { texture: tex });
    return tex;
  }

  /** Retrieve or upload an RGBA `GPUTexture` for a `MaskConfig` (supporting feathering or default 1x1 white). */
  getMaskTexture(
    assets: AssetStore,
    mask: MaskConfig | null,
    nodeWidthPx: number = 0,
    nodeHeightPx: number = 0,
  ): { readonly texture: GPUTexture; readonly key: string } {
    const maskId = mask?.assetId ?? null;
    if (!maskId) return { texture: this.defaultMaskTex, key: 'none' };
    const asset = assets.getMask(maskId);
    if (!asset || asset.width <= 0 || asset.height <= 0 || asset.data.length === 0) {
      return { texture: this.defaultMaskTex, key: 'none' };
    }

    const feather = mask?.feather ?? 0;
    if (feather > 0 && nodeWidthPx > 0 && nodeHeightPx > 0) {
      const fKey = `${maskId}:${asset.revision}:f${Math.round(feather * 100)}:${Math.round(nodeWidthPx)}x${Math.round(nodeHeightPx)}`;
      const cached = this.featheredMasks.get(fKey);
      if (cached && cached.revision === asset.revision) {
        return { texture: cached.texture, key: fKey };
      }
      if (cached) {
        cached.texture.destroy();
        this.featheredMasks.delete(fKey);
      }
      const { width, height, rgba } = featherMaskRgba(
        asset,
        feather,
        nodeWidthPx,
        nodeHeightPx,
      );
      const tex = this.createRgbaTexture(width, height, rgba);
      if (this.featheredMasks.size >= 128) {
        const oldest = this.featheredMasks.keys().next().value;
        if (oldest !== undefined) {
          this.featheredMasks.get(oldest)?.texture.destroy();
          this.featheredMasks.delete(oldest);
        }
      }
      this.featheredMasks.set(fKey, { texture: tex, revision: asset.revision });
      return { texture: tex, key: fKey };
    }

    const cached = this.masks.get(maskId);
    if (cached && cached.revision === asset.revision) {
      return { texture: cached.texture, key: `${maskId}:${asset.revision}` };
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
    return { texture: tex, key: `${maskId}:${asset.revision}` };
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
    mask: MaskConfig | null,
    filters: readonly FilterEffect[],
    targetWidthPx?: number,
    targetHeightPx?: number,
    nodeWidthPx: number = 0,
    nodeHeightPx: number = 0,
  ): GPUBindGroup | null {
    const imgEntry = this.getImageTexture(assets, imageId, targetWidthPx, targetHeightPx);
    if (!imgEntry) return null;
    const maskEntry = this.getMaskTexture(assets, mask, nodeWidthPx, nodeHeightPx);
    const filterKey = this.getFilterKey(filters);
    const key = `${imageId}:${imgEntry.revision}:${imgEntry.width}x${imgEntry.height}:${maskEntry.key}:${filterKey}`;

    const cached = this.bindGroups.get(key);
    if (cached) return cached;

    const lutTex = this.getLutTexture(filters);
    const bg = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: imgEntry.texture.createView() },
        { binding: 2, resource: lutTex.createView() },
        { binding: 3, resource: maskEntry.texture.createView() },
      ],
    });
    if (this.bindGroups.size > 512) {
      const oldest = this.bindGroups.keys().next().value;
      if (oldest !== undefined) this.bindGroups.delete(oldest);
    }
    this.bindGroups.set(key, bg);
    return bg;
  }

  /** Get or create a `GPUBindGroup` for an inline `BitmapLike` overlay. */
  getBitmapBindGroup(
    layout: GPUBindGroupLayout,
    sampler: GPUSampler,
    bitmap: BitmapLike,
  ): GPUBindGroup {
    const existing = this.inlineBitmaps.get(bitmap);
    if (existing?.bindGroup) {
      this.inlineBitmaps.delete(bitmap);
      this.inlineBitmaps.set(bitmap, existing);
      return existing.bindGroup;
    }
    const tex = this.getBitmapTexture(bitmap);
    const bg = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: tex.createView() },
        { binding: 2, resource: this.identityLutTex.createView() },
        { binding: 3, resource: this.defaultMaskTex.createView() },
      ],
    });
    this.inlineBitmaps.set(bitmap, { texture: tex, bindGroup: bg });
    return bg;
  }

  /** Get or upload a `256x1` premultiplied RGBA8 gradient ramp `GPUBindGroup`. */
  getGradientBindGroup(
    layout: GPUBindGroupLayout,
    sampler: GPUSampler,
    stops: readonly GradientStop[],
  ): GPUBindGroup {
    const key = serializeGradientStopsKey(stops);
    const existing = this.gradientRamps.get(key);
    if (existing?.bindGroup) {
      this.gradientRamps.delete(key);
      this.gradientRamps.set(key, existing);
      return existing.bindGroup;
    }
    if (this.gradientRamps.size >= 256) {
      const oldest = this.gradientRamps.keys().next().value;
      if (oldest !== undefined) {
        const old = this.gradientRamps.get(oldest);
        if (old) this.pendingDestroy.push(old.texture);
        this.gradientRamps.delete(oldest);
      }
    }
    const tex = this.createRgbaTexture(256, 1, buildGradientRampRgba(stops, 1));
    const bg = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: tex.createView() },
      ],
    });
    this.gradientRamps.set(key, { texture: tex, bindGroup: bg });
    return bg;
  }

  /** Invalidate cached image/mask textures matching `assetId`. */
  invalidateAsset(assetId: AssetId): void {
    for (const [k, img] of Array.from(this.images.entries())) {
      if (img.assetId === assetId) {
        this.totalImageBytes -= img.byteSize;
        img.texture.destroy();
        this.images.delete(k);
      }
    }
    const mask = this.masks.get(assetId);
    if (mask) {
      mask.texture.destroy();
      this.masks.delete(assetId);
    }
    for (const [k, entry] of Array.from(this.featheredMasks.entries())) {
      if (k.startsWith(`${assetId}:`)) {
        entry.texture.destroy();
        this.featheredMasks.delete(k);
      }
    }
    this.invalidateBindGroupsForAsset(assetId);
  }

  private invalidateBindGroupsForImage(
    assetId: AssetId,
    revision: number,
    width: number,
    height: number,
  ): void {
    const prefix = `${assetId}:${revision}:${width}x${height}:`;
    for (const key of Array.from(this.bindGroups.keys())) {
      if (key.startsWith(prefix)) {
        this.bindGroups.delete(key);
      }
    }
  }

  private invalidateBindGroupsForAsset(assetId: AssetId): void {
    for (const key of Array.from(this.bindGroups.keys())) {
      if (key.split(':').includes(assetId)) {
        this.bindGroups.delete(key);
      }
    }
  }

  /** Destroy every cached GPU texture. */
  dispose(): void {
    this.endFrame();
    for (const entry of this.images.values()) entry.texture.destroy();
    for (const entry of this.masks.values()) entry.texture.destroy();
    for (const entry of this.featheredMasks.values()) entry.texture.destroy();
    for (const tex of this.trackedLuts) tex.destroy();
    for (const entry of this.inlineBitmaps.values()) entry.texture.destroy();
    for (const entry of this.gradientRamps.values()) entry.texture.destroy();
    this.images.clear();
    this.masks.clear();
    this.featheredMasks.clear();
    this.trackedLuts.length = 0;
    this.inlineBitmaps.clear();
    this.gradientRamps.clear();
    this.bindGroups.clear();
    this.frameUsedKeys.clear();
    this.totalImageBytes = 0;
    this.defaultMaskTex.destroy();
    this.identityLutTex.destroy();
  }
}
