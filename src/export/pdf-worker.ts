import { AssetStore } from '../core/assets/asset-store.ts';
import type { DocumentState } from '../core/document/types.ts';
import { exportDocumentPdf, type PdfExportOptions } from './pdf-exporter.ts';
import { importDocumentPdf, type PdfImportOptions } from './pdf-importer.ts';
import {
  hydrateAssetsFromWorker,
  isDedicatedWorkerScope,
  packageAssetsForWorker,
  type SerializedWorkerImageAsset,
  type SerializedWorkerMaskAsset,
} from './worker-assets.ts';

export type PdfWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'export-pdf';
      readonly doc: DocumentState;
      readonly images: readonly SerializedWorkerImageAsset[];
      readonly masks: readonly SerializedWorkerMaskAsset[];
      readonly options: Omit<PdfExportOptions, 'registry' | 'useWorker' | 'workerFactory'>;
    }
  | {
      readonly id: number;
      readonly kind: 'import-pdf';
      readonly pdfBytes: Uint8Array;
      readonly options: Omit<PdfImportOptions, 'registry' | 'useWorker' | 'workerFactory'>;
    };

export type PdfWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly kind: 'export-pdf';
      readonly buffer: ArrayBuffer;
    }
  | {
      readonly id: number;
      readonly ok: true;
      readonly kind: 'import-pdf';
      readonly doc: DocumentState;
      readonly images: readonly SerializedWorkerImageAsset[];
      readonly masks: readonly SerializedWorkerMaskAsset[];
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

if (isDedicatedWorkerScope()) {
  self.addEventListener('message', async (ev: MessageEvent<PdfWorkerRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== 'number') return;
    const workerAssets = new AssetStore();
    try {
      if (req.kind === 'export-pdf') {
        hydrateAssetsFromWorker(req.images, req.masks, workerAssets);
        const pdfBytes = await exportDocumentPdf(req.doc, workerAssets, {
          ...req.options,
          useWorker: false,
        });
        const out =
          pdfBytes.byteOffset === 0 && pdfBytes.byteLength === pdfBytes.buffer.byteLength
            ? pdfBytes
            : new Uint8Array(pdfBytes);
        const response: PdfWorkerResponse = {
          id: req.id,
          ok: true,
          kind: 'export-pdf',
          buffer: out.buffer as ArrayBuffer,
        };
        (
          self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }
        ).postMessage(response, [out.buffer]);
      } else if (req.kind === 'import-pdf') {
        const doc = await importDocumentPdf(req.pdfBytes, workerAssets, {
          ...req.options,
          useWorker: false,
        });
        const packaged = await packageAssetsForWorker(doc, workerAssets);
        const response: PdfWorkerResponse = {
          id: req.id,
          ok: true,
          kind: 'import-pdf',
          doc,
          images: packaged.images,
          masks: packaged.masks,
        };
        (
          self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }
        ).postMessage(response, packaged.transfer);
      }
    } catch (err) {
      const response: PdfWorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      (self as unknown as { postMessage(msg: unknown): void }).postMessage(response);
    } finally {
      workerAssets.clear();
    }
  });
}
