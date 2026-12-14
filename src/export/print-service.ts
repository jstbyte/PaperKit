import type { AssetStore } from '../core/assets/asset-store.ts';
import { computeNodesBounds, type DocumentState } from '../core/document/types.ts';
import { fromPx } from '../utils/units.ts';
import { exportDocumentRaster } from './raster-exporter.ts';

/** Options for `printDocument`. */
export interface PrintDocumentOptions {
  readonly pageIds?: readonly string[];
  readonly cleanupDelayMs?: number;
}

/**
 * Render document pages as async raster `Blob` URLs, inject dynamic `@page` CSS
 * physical dimensions, invoke `window.print()`, and revoke temporary URLs cleanly.
 */
export async function printDocument(
  doc: DocumentState,
  assets: AssetStore,
  options: PrintDocumentOptions = {},
): Promise<void> {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    throw new Error('printDocument requires a browser DOM environment');
  }

  const pages =
    options.pageIds && options.pageIds.length > 0
      ? doc.pages.filter((p) => options.pageIds!.includes(p.id))
      : doc.pages.length > 0
        ? doc.pages
        : [
            {
              id: 'default',
              name: 'Print',
              ...(computeNodesBounds(
                doc.nodes.filter((n) => n.visible && (n.width > 0 || n.height > 0)),
              ) ?? { x: 0, y: 0, width: 2480, height: 3508 }),
              margin: 0,
            },
          ];

  if (pages.length === 0) {
    return;
  }

  const blobUrls: string[] = [];
  const styleEl = document.createElement('style');
  const container = document.createElement('div');
  container.setAttribute('data-paperkit-print', 'true');

  try {
    const first = pages[0];
    const widthMm = fromPx(first.width, 'mm', doc.dpi).toFixed(2);
    const heightMm = fromPx(first.height, 'mm', doc.dpi).toFixed(2);

    styleEl.textContent = `
      @media screen { [data-paperkit-print="true"] { display: none !important; } }
      @media print {
        @page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
        body > *:not([data-paperkit-print="true"]) { display: none !important; }
        [data-paperkit-print="true"] { display: block !important; margin: 0; padding: 0; }
        [data-paperkit-print="true"] img { display: block; width: 100%; height: auto; page-break-after: always; }
      }
    `;

    for (const page of pages) {
      const blob = await exportDocumentRaster(doc, assets, {
        pageId: page.id,
        format: 'image/png',
      });
      const url = URL.createObjectURL(blob);
      blobUrls.push(url);
      const img = document.createElement('img');
      img.src = url;
      container.appendChild(img);
    }

    document.head.appendChild(styleEl);
    document.body.appendChild(container);
    window.print();
  } finally {
    const cleanup = (): void => {
      styleEl.remove();
      container.remove();
      for (const url of blobUrls) {
        URL.revokeObjectURL(url);
      }
    };
    setTimeout(cleanup, options.cleanupDelayMs ?? 250);
  }
}
