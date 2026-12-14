import { AssetStore } from '../core/assets/asset-store.ts';
import type { BitmapLike } from '../core/assets/types.ts';
import { NodeTypeRegistry } from '../core/document/node-registry.ts';
import type { DocumentState } from '../core/document/types.ts';

/** Serialized image asset transferred across a Web Worker boundary. */
export interface SerializedWorkerImageAsset {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly bitmap?: ImageBitmap;
  readonly rgba?: Uint8Array;
  readonly mimeType?: string;
  readonly name?: string;
}

/** Serialized alpha mask asset transferred across a Web Worker boundary. */
export interface SerializedWorkerMaskAsset {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Detect whether code is executing inside a dedicated Web Worker global scope. */
export function isDedicatedWorkerScope(): boolean {
  if (typeof document !== 'undefined') return false;
  if (typeof self === 'undefined') return false;
  const g = self as unknown as {
    postMessage?: unknown;
    importScripts?: unknown;
    DedicatedWorkerGlobalScope?: unknown;
  };
  return (
    typeof g.postMessage === 'function' &&
    (typeof g.DedicatedWorkerGlobalScope === 'function' || typeof g.importScripts === 'function')
  );
}

/**
 * Clone and package all image and mask assets referenced by `doc` for transfer
 * to or from a Web Worker without detaching or closing caller-owned bitmaps/buffers.
 */
export async function packageAssetsForWorker(
  doc: DocumentState,
  assets: AssetStore,
  registry: NodeTypeRegistry = new NodeTypeRegistry(),
): Promise<{
  readonly images: SerializedWorkerImageAsset[];
  readonly masks: SerializedWorkerMaskAsset[];
  readonly transfer: Transferable[];
}> {
  const assetIds = new Set<string>();
  for (const node of doc.nodes) {
    for (const id of registry.collectAssetIds(node)) {
      assetIds.add(id);
    }
  }

  const images: SerializedWorkerImageAsset[] = [];
  const masks: SerializedWorkerMaskAsset[] = [];
  const transfer: Transferable[] = [];

  for (const id of assetIds) {
    const img = assets.getImage(id);
    if (img) {
      const bmpData = (img.bitmap as unknown as { data?: Uint8Array | Uint8ClampedArray }).data;
      if (bmpData && bmpData.length >= img.width * img.height * 4) {
        const copy = new Uint8Array(bmpData.subarray(0, img.width * img.height * 4));
        images.push({
          id: img.id,
          width: img.width,
          height: img.height,
          rgba: copy,
          mimeType: img.mimeType,
          name: img.name,
        });
        transfer.push(copy.buffer);
      } else if (
        typeof createImageBitmap === 'function' &&
        ((typeof ImageBitmap !== 'undefined' && img.bitmap instanceof ImageBitmap) ||
          (typeof OffscreenCanvas !== 'undefined' && img.bitmap instanceof OffscreenCanvas))
      ) {
        // Clone so caller's live bitmap is never detached when transferred.
        const cloned = await createImageBitmap(img.bitmap);
        images.push({
          id: img.id,
          width: img.width,
          height: img.height,
          bitmap: cloned,
          mimeType: img.mimeType,
          name: img.name,
        });
        transfer.push(cloned);
      }
      continue;
    }

    const mask = assets.getMask(id);
    if (mask) {
      const copy = new Uint8Array(mask.data);
      masks.push({
        id: mask.id,
        width: mask.width,
        height: mask.height,
        data: copy,
      });
      transfer.push(copy.buffer);
    }
  }

  return { images, masks, transfer };
}

/**
 * Hydrate serialized Worker image and mask assets into `target` (or a new `AssetStore`).
 */
export function hydrateAssetsFromWorker(
  images: readonly SerializedWorkerImageAsset[],
  masks: readonly SerializedWorkerMaskAsset[],
  target: AssetStore = new AssetStore(),
): AssetStore {
  for (const img of images) {
    if (img.bitmap) {
      target.registerImage({
        id: img.id,
        bitmap: img.bitmap,
        mimeType: img.mimeType,
        name: img.name,
      });
    } else if (img.rgba) {
      const bmp: BitmapLike & { readonly data: Uint8Array } = {
        width: img.width,
        height: img.height,
        data: img.rgba,
      };
      target.registerImage({
        id: img.id,
        bitmap: bmp,
        mimeType: img.mimeType,
        name: img.name,
      });
    }
  }
  for (const mask of masks) {
    target.registerMask({
      id: mask.id,
      width: mask.width,
      height: mask.height,
      data: mask.data,
    });
  }
  return target;
}
