import type { AssetId, AssetStore } from './asset-store.ts';
import type { BitmapLike } from './types.ts';

/** Raw RGBA pixel buffer input accepted by `generateImageMipmaps`. */
export interface RgbaBitmapInput {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** Supported image inputs for mipmap generation and asset registration. */
export type MipmapSource = Blob | ImageBitmap | RgbaBitmapInput;

/** Options for `generateImageMipmaps` and `registerImageWithMipmaps`. */
export interface MipmapOptions {
  readonly maxPreviewEdge?: number;
  readonly minEdge?: number;
  readonly useWorker?: boolean;
  readonly workerFactory?: () => Worker;
}

/** Result returned by `generateImageMipmaps`. */
export interface GeneratedMipmaps {
  readonly bitmap: BitmapLike;
  readonly mipmaps: readonly BitmapLike[];
}

export interface MipmapWorkerRequest {
  readonly id: number;
  readonly blob?: Blob;
  readonly bitmap?: ImageBitmap;
  readonly rgba?: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
  readonly options: {
    readonly maxPreviewEdge?: number;
    readonly minEdge?: number;
  };
}

export type MipmapWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly bitmap?: BitmapLike;
      readonly mipmaps: readonly BitmapLike[];
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

let mipmapReqSeq = 1;

function isRgbaInput(source: MipmapSource): source is RgbaBitmapInput {
  return (
    typeof source === 'object' &&
    source !== null &&
    'data' in source &&
    'width' in source &&
    'height' in source
  );
}

function isImageBitmap(source: unknown): source is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap;
}

function isBlob(source: unknown): source is Blob {
  return typeof Blob !== 'undefined' && source instanceof Blob;
}

function downsampleRgbaBox(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const out = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.min(srcH - 1, dy * 2);
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = Math.min(srcW - 1, dx * 2);
      const sx1 = Math.min(srcW - 1, sx0 + 1);
      const i00 = (sy0 * srcW + sx0) * 4;
      const i10 = (sy0 * srcW + sx1) * 4;
      const i01 = (sy1 * srcW + sx0) * 4;
      const i11 = (sy1 * srcW + sx1) * 4;
      const o = (dy * dstW + dx) * 4;
      out[o] = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
      out[o + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
      out[o + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
      out[o + 3] = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
    }
  }
  return out;
}

async function resizeImageBitmapLevel(
  src: ImageBitmap,
  width: number,
  height: number,
): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(src, {
      resizeWidth: width,
      resizeHeight: height,
      resizeQuality: 'medium',
    });
  } catch {
    if (typeof OffscreenCanvas !== 'undefined') {
      const osc = new OffscreenCanvas(width, height);
      const ctx = osc.getContext('2d');
      if (ctx) {
        ctx.drawImage(src, 0, 0, width, height);
        return await createImageBitmap(osc);
      }
    }
    throw new Error('Failed to resize ImageBitmap for mipmap generation');
  }
}

/**
 * Generate a descending power-of-2 mipmap pyramid on the current thread
 * (using `createImageBitmap` for `Blob`/`ImageBitmap` and box-downsampling for raw RGBA).
 */
export async function buildMipmapChainSync(
  source: MipmapSource,
  options: MipmapOptions = {},
): Promise<GeneratedMipmaps> {
  const minEdge = Math.max(1, Math.round(options.minEdge ?? 128));
  const maxPreviewEdge =
    options.maxPreviewEdge !== undefined ? Math.max(1, Math.round(options.maxPreviewEdge)) : undefined;

  if (isRgbaInput(source)) {
    const fullW = Math.max(1, Math.round(source.width));
    const fullH = Math.max(1, Math.round(source.height));
    const fullData =
      source.data instanceof Uint8Array ? source.data : new Uint8Array(source.data);
    const fullBitmap: BitmapLike & { readonly data: Uint8Array } = {
      width: fullW,
      height: fullH,
      data: fullData,
    };
    const mipmaps: Array<BitmapLike & { readonly data: Uint8Array }> = [];
    let curW = fullW;
    let curH = fullH;
    let curData: Uint8Array = fullData;

    while (true) {
      const nextW = Math.floor(curW / 2);
      const nextH = Math.floor(curH / 2);
      if (nextW < 1 || nextH < 1 || Math.max(nextW, nextH) < minEdge) break;
      const nextData = downsampleRgbaBox(curData, curW, curH, nextW, nextH);
      if (maxPreviewEdge === undefined || Math.max(nextW, nextH) <= maxPreviewEdge) {
        mipmaps.push({ width: nextW, height: nextH, data: nextData });
      }
      curW = nextW;
      curH = nextH;
      curData = nextData;
    }

    return { bitmap: fullBitmap, mipmaps };
  }

  if (typeof createImageBitmap !== 'function') {
    throw new Error('createImageBitmap is required to decode Blob or ImageBitmap mipmaps');
  }

  const full = isBlob(source) ? await createImageBitmap(source) : source;
  const mipmaps: ImageBitmap[] = [];
  let curW = Math.max(1, full.width);
  let curH = Math.max(1, full.height);
  let curSrc: ImageBitmap = full;

  while (true) {
    const nextW = Math.floor(curW / 2);
    const nextH = Math.floor(curH / 2);
    if (nextW < 1 || nextH < 1 || Math.max(nextW, nextH) < minEdge) break;
    const nextBmp = await resizeImageBitmapLevel(curSrc, nextW, nextH);
    if (curSrc !== full && !mipmaps.includes(curSrc)) {
      curSrc.close?.();
    }
    if (maxPreviewEdge === undefined || Math.max(nextW, nextH) <= maxPreviewEdge) {
      mipmaps.push(nextBmp);
    }
    curSrc = nextBmp;
    curW = nextW;
    curH = nextH;
  }

  if (curSrc !== full && !mipmaps.includes(curSrc)) {
    curSrc.close?.();
  }

  return { bitmap: full, mipmaps };
}

function createMipmapWorker(customFactory?: () => Worker): Worker {
  if (customFactory) return customFactory();
  const pathname = (() => {
    try {
      return new URL(import.meta.url).pathname;
    } catch {
      return import.meta.url;
    }
  })();
  const isSourceTs = pathname.endsWith('.ts') || pathname.endsWith('.mts');
  const workerUrl = isSourceTs
    ? new URL('./mipmap-worker.ts', import.meta.url)
    : new URL('./mipmap-worker.js', import.meta.url);
  return new Worker(workerUrl, { type: 'module' });
}

async function runMipmapsInWorker(
  source: MipmapSource,
  options: MipmapOptions,
): Promise<GeneratedMipmaps> {
  const reqId = mipmapReqSeq++;
  const transfer: Transferable[] = [];
  let req: MipmapWorkerRequest;
  let clonedBitmap: ImageBitmap | null = null;

  if (isRgbaInput(source)) {
    const copy = new Uint8Array(source.data);
    transfer.push(copy.buffer);
    req = {
      id: reqId,
      rgba: { width: source.width, height: source.height, data: copy },
      options: { maxPreviewEdge: options.maxPreviewEdge, minEdge: options.minEdge },
    };
  } else if (isBlob(source)) {
    req = {
      id: reqId,
      blob: source,
      options: { maxPreviewEdge: options.maxPreviewEdge, minEdge: options.minEdge },
    };
  } else if (isImageBitmap(source) && typeof createImageBitmap === 'function') {
    clonedBitmap = await createImageBitmap(source);
    transfer.push(clonedBitmap);
    req = {
      id: reqId,
      bitmap: clonedBitmap,
      options: { maxPreviewEdge: options.maxPreviewEdge, minEdge: options.minEdge },
    };
  } else {
    throw new Error('Unsupported mipmap source for Worker transfer');
  }

  let worker: Worker;
  try {
    worker = createMipmapWorker(options.workerFactory);
  } catch (err) {
    clonedBitmap?.close?.();
    throw err;
  }

  return new Promise<GeneratedMipmaps>((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onMessage = (ev: MessageEvent<MipmapWorkerResponse>): void => {
      const data = ev.data;
      if (!data || data.id !== reqId) return;
      cleanup();
      if (data.ok) {
        let resolvedBitmap: BitmapLike;
        if (data.bitmap) {
          resolvedBitmap = data.bitmap;
        } else if (isRgbaInput(source)) {
          const raw: BitmapLike & { readonly data: Uint8Array } = {
            width: source.width,
            height: source.height,
            data: source.data instanceof Uint8Array ? source.data : new Uint8Array(source.data),
          };
          resolvedBitmap = raw;
        } else if (!isBlob(source)) {
          resolvedBitmap = source;
        } else {
          reject(new Error('Mipmap worker did not return decoded bitmap'));
          return;
        }
        resolve({ bitmap: resolvedBitmap, mipmaps: data.mipmaps });
      } else {
        reject(new Error(data.error));
      }
    };

    const onError = (ev: ErrorEvent): void => {
      cleanup();
      reject(new Error(ev.message || 'Mipmap worker failed'));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    try {
      worker.postMessage(req, transfer);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Decode an image `Blob` / `ImageBitmap` / RGBA buffer and generate preview mipmaps,
 * offloading to a dedicated Web Worker when available with a clean main-thread fallback.
 */
export async function generateImageMipmaps(
  source: MipmapSource,
  options: MipmapOptions = {},
): Promise<GeneratedMipmaps> {
  const canUseWorker =
    options.useWorker !== false &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined';

  if (canUseWorker) {
    try {
      return await runMipmapsInWorker(source, options);
    } catch (err) {
      if (options.workerFactory) {
        throw err;
      }
    }
  }

  return buildMipmapChainSync(source, options);
}

/**
 * Decode/downsample `source` (using a Web Worker when available) and register the
 * full-resolution bitmap and its preview mipmaps inside `assets`.
 */
export async function registerImageWithMipmaps(
  assets: AssetStore,
  source: MipmapSource,
  options: MipmapOptions & {
    readonly id?: AssetId;
    readonly name?: string;
    readonly mimeType?: string;
  } = {},
): Promise<AssetId> {
  const { bitmap, mipmaps } = await generateImageMipmaps(source, options);
  const mimeType =
    options.mimeType ?? (isBlob(source) && source.type ? source.type : undefined);
  return assets.registerImage({
    id: options.id,
    bitmap,
    mipmaps,
    name: options.name,
    mimeType,
  });
}
