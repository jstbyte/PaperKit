import type {
  AssetId,
  BitmapLike,
  ImageAsset,
  MaskAsset,
  RegisterImageInput,
  RegisterMaskInput,
} from './types.ts';

export type {
  AssetId,
  BitmapLike,
  ImageAsset,
  MaskAsset,
  RegisterImageInput,
  RegisterMaskInput,
} from './types.ts';

/**
 * Select the smallest mipmap (or full-resolution `asset.bitmap`) whose dimensions
 * satisfy `targetWidthPx` x `targetHeightPx` for memory-bounded preview rendering.
 */
export function selectPreviewBitmap(
  asset: ImageAsset,
  targetWidthPx: number,
  targetHeightPx: number,
): BitmapLike {
  if (!asset.mipmaps || asset.mipmaps.length === 0) {
    return asset.bitmap;
  }
  const reqW = Math.max(1, Math.ceil(targetWidthPx));
  const reqH = Math.max(1, Math.ceil(targetHeightPx));

  const candidates: BitmapLike[] = [asset.bitmap, ...asset.mipmaps];
  let bestSufficient: BitmapLike | null = null;
  let bestSufficientArea = Number.POSITIVE_INFINITY;
  let largestFallback = asset.bitmap;
  let largestArea = asset.bitmap.width * asset.bitmap.height;

  for (const bmp of candidates) {
    if (bmp.width <= 0 || bmp.height <= 0) continue;
    const area = bmp.width * bmp.height;
    if (area > largestArea) {
      largestArea = area;
      largestFallback = bmp;
    }
    if (bmp.width >= reqW && bmp.height >= reqH && area < bestSufficientArea) {
      bestSufficientArea = area;
      bestSufficient = bmp;
    }
  }

  return bestSufficient ?? largestFallback;
}

interface StoredAsset {
  asset: ImageAsset | MaskAsset;
  refCount: number;
}

/**
 * Copy-on-Write reference-counted asset store for raster images and alpha masks.
 * Duplicating nodes increments ref-counts without copying pixel buffers; pixel edits
 * fork an independent copy, and resources close deterministically at `refCount === 0`.
 */
export class AssetStore {
  private readonly entries = new Map<AssetId, StoredAsset>();
  private nextSeq = 1;

  private generateId(prefix: string): AssetId {
    let candidate = `${prefix}-${this.nextSeq++}`;
    while (this.entries.has(candidate)) {
      candidate = `${prefix}-${this.nextSeq++}`;
    }
    return candidate;
  }

  private isBitmapSharedElsewhere(bitmap: BitmapLike, excludingId: AssetId): boolean {
    for (const [id, entry] of this.entries) {
      if (id === excludingId || entry.asset.kind !== 'image') continue;
      if (entry.asset.bitmap === bitmap) return true;
      if (entry.asset.mipmaps?.includes(bitmap)) return true;
    }
    return false;
  }

  private closeImageBitmaps(asset: ImageAsset): void {
    if (!this.isBitmapSharedElsewhere(asset.bitmap, asset.id)) {
      asset.bitmap.close?.();
    }
    if (asset.mipmaps) {
      for (const mip of asset.mipmaps) {
        if (!this.isBitmapSharedElsewhere(mip, asset.id)) {
          mip.close?.();
        }
      }
    }
  }

  /** Register a new image asset with initial `refCount = 1`. */
  registerImage(input: RegisterImageInput): AssetId {
    const id = input.id ?? this.generateId('img');
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.asset.kind !== 'image') {
        throw new Error(`Asset ID "${id}" is already registered as ${existing.asset.kind}`);
      }
      if (existing.asset.bitmap !== input.bitmap) {
        input.bitmap.close?.();
      }
      existing.refCount++;
      return id;
    }
    const asset: ImageAsset = {
      id,
      kind: 'image',
      width: input.bitmap.width,
      height: input.bitmap.height,
      bitmap: input.bitmap,
      mipmaps: input.mipmaps,
      mimeType: input.mimeType,
      name: input.name,
      revision: 1,
    };
    this.entries.set(id, { asset, refCount: 1 });
    return id;
  }

  /** Register a new alpha mask asset with initial `refCount = 1`. */
  registerMask(input: RegisterMaskInput): AssetId {
    const id = input.id ?? this.generateId('mask');
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.asset.kind !== 'mask') {
        throw new Error(`Asset ID "${id}" is already registered as ${existing.asset.kind}`);
      }
      existing.refCount++;
      return id;
    }
    const width = Math.max(0, Math.round(input.width));
    const height = Math.max(0, Math.round(input.height));
    const data = input.data ? new Uint8Array(input.data) : new Uint8Array(width * height);
    const asset: MaskAsset = {
      id,
      kind: 'mask',
      width,
      height,
      data,
      revision: 1,
    };
    this.entries.set(id, { asset, refCount: 1 });
    return id;
  }

  /** Increment the reference count of `id` if present. */
  acquire(id: AssetId): void {
    const entry = this.entries.get(id);
    if (entry) {
      entry.refCount++;
    }
  }

  /** Decrement the reference count of `id` and dispose underlying buffers when it hits 0. */
  release(id: AssetId): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.refCount--;
    if (entry.refCount <= 0) {
      this.entries.delete(id);
      if (entry.asset.kind === 'image') {
        this.closeImageBitmaps(entry.asset);
      }
    }
  }

  /** Create an independent CoW fork of an image asset with `refCount = 1`. */
  forkImage(id: AssetId, nextBitmap?: BitmapLike): AssetId | null {
    const existing = this.getImage(id);
    if (!existing) return null;
    return this.registerImage({
      bitmap: nextBitmap ?? existing.bitmap,
      mimeType: existing.mimeType,
      name: existing.name,
    });
  }

  /** Create an independent CoW fork of a mask asset with cloned pixel buffer and `refCount = 1`. */
  forkMask(id: AssetId): AssetId | null {
    const existing = this.getMask(id);
    if (!existing) return null;
    return this.registerMask({
      width: existing.width,
      height: existing.height,
      data: new Uint8Array(existing.data),
    });
  }

  /** Mutate a mask's pixel data in place and bump its `revision` counter. */
  updateMaskPixels(
    id: AssetId,
    updater: (data: Uint8Array, width: number, height: number) => void,
  ): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.asset.kind !== 'mask') {
      return false;
    }
    updater(entry.asset.data, entry.asset.width, entry.asset.height);
    entry.asset = {
      ...entry.asset,
      revision: entry.asset.revision + 1,
    };
    return true;
  }

  /** Retrieve an image asset by ID. */
  getImage(id: AssetId): ImageAsset | undefined {
    const entry = this.entries.get(id);
    return entry?.asset.kind === 'image' ? entry.asset : undefined;
  }

  /** Retrieve a mask asset by ID. */
  getMask(id: AssetId): MaskAsset | undefined {
    const entry = this.entries.get(id);
    return entry?.asset.kind === 'mask' ? entry.asset : undefined;
  }

  /** Return the current reference count for `id` (or `0` if absent). */
  getRefCount(id: AssetId): number {
    return this.entries.get(id)?.refCount ?? 0;
  }

  /** Check whether `id` is currently registered. */
  has(id: AssetId): boolean {
    return this.entries.has(id);
  }

  /** Total number of live assets currently held. */
  get size(): number {
    return this.entries.size;
  }

  /** Dispose all assets and clear the store. */
  clear(): void {
    const items = Array.from(this.entries.values());
    this.entries.clear();
    const closed = new Set<BitmapLike>();
    for (const item of items) {
      if (item.asset.kind === 'image') {
        if (!closed.has(item.asset.bitmap)) {
          closed.add(item.asset.bitmap);
          item.asset.bitmap.close?.();
        }
        if (item.asset.mipmaps) {
          for (const m of item.asset.mipmaps) {
            if (!closed.has(m)) {
              closed.add(m);
              m.close?.();
            }
          }
        }
      }
    }
  }
}
