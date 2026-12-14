import type * as PdfLibModule from 'pdf-lib';
import type { AssetStore, BitmapLike } from '../core/assets/asset-store.ts';
import { deserializeDocument } from '../core/document/codec.ts';
import { NodeTypeRegistry } from '../core/document/node-registry.ts';
import {
  createDefaultDocumentState,
  createDefaultPageSurface,
  type DocumentState,
  type PageSurface,
} from '../core/document/types.ts';
import { ptToPx } from '../utils/units.ts';
import {
  PAPERKIT_DOCUMENT_ATTACHMENT,
  PAPERKIT_MANIFEST_ATTACHMENT,
  type PdfEmbeddedManifest,
} from './pdf-metadata.ts';
import { decodePngToRgba } from './png-codec.ts';
import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-worker.ts';
import { hydrateAssetsFromWorker } from './worker-assets.ts';

/** Options for `importDocumentPdf`. */
export interface PdfImportOptions {
  readonly registry?: NodeTypeRegistry;
  /** Target DPI used when importing a plain PDF without embedded PaperKit metadata. Default `300`. */
  readonly dpi?: number;
  /** Horizontal gap (canonical `px`) placed between imported pages for plain PDFs. Default `120`. */
  readonly pageGapPx?: number;
  /** When `true`, throws if embedded PaperKit metadata is missing from the PDF. Default `false`. */
  readonly requireMetadata?: boolean;
  /** Offload PDF parsing and PNG decoding to a Web Worker when available. Default `true`. */
  readonly useWorker?: boolean;
  /** Optional factory for supplying a bundled/custom `pdf-worker` instance. */
  readonly workerFactory?: () => Worker;
}

let pdfImportWorkerSeq = 1;

function createPdfImportWorker(customFactory?: () => Worker): Worker {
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
    ? new URL('./pdf-worker.ts', import.meta.url)
    : new URL('./pdf-worker.js', import.meta.url);
  return new Worker(workerUrl, { type: 'module' });
}

class PdfWorkerTaskError extends Error {}

async function runPdfImportInWorker(
  pdfBytes: Uint8Array,
  assets: AssetStore,
  options: PdfImportOptions,
): Promise<DocumentState> {
  const copy = new Uint8Array(pdfBytes);
  const worker = createPdfImportWorker(options.workerFactory);
  const reqId = pdfImportWorkerSeq++;

  return new Promise<DocumentState>((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onMessage = (ev: MessageEvent<PdfWorkerResponse>): void => {
      const data = ev.data;
      if (!data || data.id !== reqId) return;
      cleanup();
      if (data.ok && data.kind === 'import-pdf') {
        hydrateAssetsFromWorker(data.images, data.masks, assets);
        resolve(data.doc);
      } else {
        reject(
          new PdfWorkerTaskError(data.ok ? 'Unexpected PDF worker response' : data.error),
        );
      }
    };

    const onError = (ev: ErrorEvent): void => {
      cleanup();
      reject(new Error(ev.message || 'PDF import worker failed'));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const req: PdfWorkerRequest = {
      id: reqId,
      kind: 'import-pdf',
      pdfBytes: copy,
      options: {
        dpi: options.dpi,
        pageGapPx: options.pageGapPx,
        requireMetadata: options.requireMetadata,
      },
    };
    try {
      worker.postMessage(req, [copy.buffer]);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

interface StoredBitmap extends BitmapLike {
  readonly data: Uint8Array;
}

function collectEmbeddedFiles(
  pdfLib: typeof PdfLibModule,
  node: PdfLibModule.PDFDict,
  out: Map<string, Uint8Array>,
): void {
  const {
    PDFName,
    PDFDict,
    PDFArray,
    PDFString,
    PDFHexString,
    PDFRawStream,
    decodePDFRawStream,
  } = pdfLib;

  const namesArr = node.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (namesArr) {
    for (let i = 0; i + 1 < namesArr.size(); i += 2) {
      const keyObj = namesArr.lookup(i);
      const valObj = namesArr.lookup(i + 1);
      if (!(valObj instanceof PDFDict)) continue;

      let keyName = '';
      if (keyObj instanceof PDFString || keyObj instanceof PDFHexString) {
        keyName = keyObj.decodeText();
      }
      const uf = valObj.lookupMaybe(PDFName.of('UF'), PDFString, PDFHexString);
      const fName = valObj.lookupMaybe(PDFName.of('F'), PDFString, PDFHexString);
      const name = uf?.decodeText() ?? fName?.decodeText() ?? keyName;

      const efDict = valObj.lookupMaybe(PDFName.of('EF'), PDFDict);
      const fileStream =
        efDict?.lookup(PDFName.of('UF')) ?? efDict?.lookup(PDFName.of('F'));
      if (name && fileStream instanceof PDFRawStream) {
        out.set(name, decodePDFRawStream(fileStream).decode());
      }
    }
  }

  const kidsArr = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
  if (kidsArr) {
    for (let i = 0; i < kidsArr.size(); i++) {
      const kid = kidsArr.lookup(i);
      if (kid instanceof PDFDict) {
        collectEmbeddedFiles(pdfLib, kid, out);
      }
    }
  }
}

/**
 * Import a PDF byte buffer (`Uint8Array`) into a `DocumentState` and populate `assets`.
 *
 * When the PDF was created by `exportDocumentPdf(..., { embedMetadata: true })`, all document
 * nodes, non-destructive adjustments, crops, masks, homographies, Bezier paths, groups,
 * pages, DPI, and original uncropped assets are losslessly restored.
 *
 * For plain external PDFs without PaperKit metadata, reconstructs `PageSurface`s at the
 * requested `dpi` (or throws when `requireMetadata: true`).
 */
export async function importDocumentPdf(
  pdfBytes: Uint8Array,
  assets: AssetStore,
  options: PdfImportOptions = {},
): Promise<DocumentState> {
  const canUseWorker =
    options.useWorker !== false &&
    typeof Worker !== 'undefined' &&
    (Boolean(options.workerFactory) || typeof OffscreenCanvas !== 'undefined');

  if (canUseWorker) {
    try {
      return await runPdfImportInWorker(pdfBytes, assets, options);
    } catch (err) {
      if (options.workerFactory || err instanceof PdfWorkerTaskError) {
        throw err;
      }
      // Fall back to main thread if Worker cannot be spawned (e.g. CSP)
    }
  }

  let pdfLib: typeof PdfLibModule;
  try {
    pdfLib = await import('pdf-lib');
  } catch {
    throw new Error(
      'pdf-lib is required for importDocumentPdf. Install it with: pnpm add pdf-lib',
    );
  }

  const { PDFDocument, PDFName, PDFDict } = pdfLib;
  const pdfDoc = await PDFDocument.load(pdfBytes);

  const embeddedFiles = new Map<string, Uint8Array>();
  const namesDict = pdfDoc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  const embeddedTree = namesDict?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict);
  if (embeddedTree) {
    collectEmbeddedFiles(pdfLib, embeddedTree, embeddedFiles);
  }

  const rawDocBytes = embeddedFiles.get(PAPERKIT_DOCUMENT_ATTACHMENT);
  if (rawDocBytes) {
    const decoder = new TextDecoder();
    const rawDoc: unknown = JSON.parse(decoder.decode(rawDocBytes));
    const rawManifestBytes = embeddedFiles.get(PAPERKIT_MANIFEST_ATTACHMENT);

    if (rawManifestBytes) {
      const manifest = JSON.parse(
        decoder.decode(rawManifestBytes),
      ) as PdfEmbeddedManifest;

      for (const imgEntry of manifest.images ?? []) {
        const fileBytes = embeddedFiles.get(imgEntry.fileName);
        if (!fileBytes) continue;
        const decoded = await decodePngToRgba(fileBytes);
        const bitmap: StoredBitmap = {
          width: decoded.width,
          height: decoded.height,
          data: decoded.data,
        };
        assets.registerImage({
          id: imgEntry.id,
          bitmap,
          mimeType: imgEntry.mimeType,
          name: imgEntry.name,
        });
      }

      for (const maskEntry of manifest.masks ?? []) {
        const maskBytes = embeddedFiles.get(maskEntry.fileName);
        if (!maskBytes) continue;
        assets.registerMask({
          id: maskEntry.id,
          width: maskEntry.width,
          height: maskEntry.height,
          data: new Uint8Array(maskBytes),
        });
      }
    }

    const registry = options.registry ?? new NodeTypeRegistry();
    return deserializeDocument(rawDoc, { registry });
  }

  if (options.requireMetadata) {
    throw new Error('PDF does not contain embedded PaperKit metadata');
  }

  const dpi = Math.max(72, Math.min(1200, Math.round(options.dpi ?? 300)));
  const gap = Math.max(0, options.pageGapPx ?? 120);
  const pdfPages = pdfDoc.getPages();
  const surfaces: PageSurface[] = [];
  let cursorX = 0;

  for (let i = 0; i < pdfPages.length; i++) {
    const p = pdfPages[i];
    const width = Math.max(1, Math.round(ptToPx(p.getWidth(), dpi)));
    const height = Math.max(1, Math.round(ptToPx(p.getHeight(), dpi)));
    surfaces.push(
      createDefaultPageSurface({
        id: `imported-page-${i + 1}`,
        name: `Page ${i + 1}`,
        x: cursorX,
        y: 0,
        width,
        height,
        margin: 0,
        backgroundColor: '#ffffff',
      }),
    );
    cursorX += width + gap;
  }

  return createDefaultDocumentState({
    dpi,
    surfaceMode: 'paged',
    pages: surfaces,
    activePageId: surfaces[0]?.id ?? null,
    nodes: [],
    selectedIds: [],
  });
}
