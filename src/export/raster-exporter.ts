import type { AssetStore } from '../core/assets/asset-store.ts';
import type { DocumentState } from '../core/document/types.ts';
import {
  renderDocumentPageToRaster,
  type RasterExportOptions,
} from './export-worker.ts';

export type { RasterExportOptions } from './export-worker.ts';

/**
 * Export a full-DPI `Blob` (`image/png` or `image/jpeg`) via `OffscreenCanvas`,
 * with zero `FileReader.readAsDataURL` and zero `canvas.toDataURL`.
 */
export async function exportDocumentRaster(
  doc: DocumentState,
  assets: AssetStore,
  options: RasterExportOptions = {},
): Promise<Blob> {
  return renderDocumentPageToRaster(doc, assets, options);
}
