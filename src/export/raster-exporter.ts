import type { AssetStore } from '../core/assets/asset-store.ts';
import type { DocumentState } from '../core/document/types.ts';
import {
  renderDocumentPageToRaster,
  type RasterExportOptions,
  type RasterWorkerRequest,
  type RasterWorkerResponse,
} from './export-worker.ts';
import { packageAssetsForWorker } from './worker-assets.ts';

export type { RasterExportOptions } from './export-worker.ts';

let workerRequestSeq = 1;

function createExportWorker(customFactory?: () => Worker): Worker {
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
    ? new URL('./export-worker.ts', import.meta.url)
    : new URL('./export-worker.js', import.meta.url);
  return new Worker(workerUrl, { type: 'module' });
}

async function runExportInWorker(
  doc: DocumentState,
  assets: AssetStore,
  options: RasterExportOptions,
): Promise<Blob> {
  const packaged = await packageAssetsForWorker(doc, assets);
  const worker = createExportWorker(options.workerFactory);
  const reqId = workerRequestSeq++;

  return new Promise<Blob>((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onMessage = (ev: MessageEvent<RasterWorkerResponse>): void => {
      const data = ev.data;
      if (!data || data.id !== reqId) return;
      cleanup();
      if (data.ok) {
        resolve(new Blob([data.buffer], { type: data.mimeType }));
      } else {
        reject(new Error(data.error));
      }
    };

    const onError = (ev: ErrorEvent): void => {
      cleanup();
      reject(new Error(ev.message || 'Raster export worker failed'));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const req: RasterWorkerRequest = {
      id: reqId,
      doc,
      images: packaged.images,
      masks: packaged.masks,
      options: {
        pageId: options.pageId,
        format: options.format,
        quality: options.quality,
        scale: options.scale,
      },
    };
    worker.postMessage(req, packaged.transfer);
  });
}

/**
 * Export a full-DPI `Blob` (`image/png` or `image/jpeg`) via Web Worker + `OffscreenCanvas`
 * when available (falling back to synchronous offscreen rendering otherwise),
 * with zero `FileReader.readAsDataURL` and zero `canvas.toDataURL`.
 */
export async function exportDocumentRaster(
  doc: DocumentState,
  assets: AssetStore,
  options: RasterExportOptions = {},
): Promise<Blob> {
  const canUseWorker =
    options.useWorker !== false &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined';

  if (canUseWorker) {
    try {
      return await runExportInWorker(doc, assets, options);
    } catch (err) {
      if (options.workerFactory) {
        throw err;
      }
      // Fall back to main-thread OffscreenCanvas if Worker cannot be spawned (e.g. CSP)
    }
  }

  return renderDocumentPageToRaster(doc, assets, options);
}
