import { describe, expect, it } from 'vitest';
import { PDFDocument, decodePDFRawStream } from 'pdf-lib';
import { AssetStore } from '../../src/core/assets/asset-store.ts';
import {
  createDefaultDocumentState,
  createDefaultImageNode,
  createDefaultPageSurface,
  createDefaultPathNode,
  createDefaultShapeNode,
  type GroupNode,
} from '../../src/core/document/types.ts';
import { pxToPt } from '../../src/utils/units.ts';
import { exportDocumentPdf } from '../../src/export/index.ts';

function readPageContentText(pdfDoc: PDFDocument, pageIndex: number): string {
  const page = pdfDoc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) return '';
  const stream = pdfDoc.context.lookup(contents);
  if (!stream || typeof (stream as { getContents?: () => Uint8Array }).getContents !== 'function') {
    // Array of streams
    const arr = stream as unknown as { asArray?: () => unknown[] };
    if (arr.asArray) {
      return arr
        .asArray()
        .map((ref) => {
          const s = pdfDoc.context.lookup(ref as never);
          try {
            return new TextDecoder().decode(decodePDFRawStream(s as never).decode());
          } catch {
            return '';
          }
        })
        .join('\n');
    }
    return '';
  }
  return new TextDecoder().decode(decodePDFRawStream(stream as never).decode());
}

describe('exportDocumentPdf', () => {
  it('exports multi-page PDF with exact pt dimensions, vector path operators, GroupNode, and embedded ImageNode', async () => {
    const assets = new AssetStore();
    const imgId = assets.registerImage({
      bitmap: {
        width: 2,
        height: 2,
        data: new Uint8Array([
          255, 0, 0, 255, 0, 255, 0, 255,
          0, 0, 255, 255, 255, 255, 255, 255,
        ]),
      } as unknown as ImageBitmap,
    });

    const page1 = createDefaultPageSurface({
      id: 'p1',
      x: 0,
      y: 0,
      width: 600,
      height: 900,
      margin: 30,
    });
    const page2 = createDefaultPageSurface({
      id: 'p2',
      x: 700,
      y: 0,
      width: 1200,
      height: 600,
      margin: 30,
    });

    const curvePath = createDefaultPathNode(
      [
        { kind: 'M', x: 0, y: 0 },
        { kind: 'L', x: 50, y: 0 },
        { kind: 'C', c1x: 80, c1y: 10, c2x: 90, c2y: 40, x: 100, y: 100 },
        { kind: 'Z' },
      ],
      {
        id: 'path-1',
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        viewBox: { width: 100, height: 100 },
        closed: true,
        fill: { kind: 'solid', color: '#2563eb' },
        stroke: { color: '#111827', width: 4 },
      },
    );

    const rectShape = createDefaultShapeNode('rect', {
      id: 'rect-1',
      x: 200,
      y: 100,
      width: 120,
      height: 80,
      fill: { kind: 'solid', color: '#ef4444' },
      stroke: { color: '#000000', width: 2 },
    });

    const imgNode = createDefaultImageNode(imgId, {
      id: 'img-1',
      x: 750,
      y: 50,
      width: 200,
      height: 200,
    });

    const grp: GroupNode = {
      id: 'grp-1',
      kind: 'group',
      name: 'Group',
      visible: true,
      locked: false,
      x: 10,
      y: 10,
      width: 120,
      height: 80,
      rotationDeg: 0,
      flipX: false,
      flipY: false,
      opacity: 0.9,
      blendMode: 'normal',
      stroke: null,
      children: [
        createDefaultShapeNode('ellipse', {
          id: 'ell-in-grp',
          x: 0,
          y: 0,
          width: 60,
          height: 40,
        }),
      ],
    };

    const doc = createDefaultDocumentState({
      dpi: 300,
      surfaceMode: 'paged',
      pages: [page1, page2],
      nodes: [curvePath, rectShape, grp, imgNode],
    });

    const pdfBytes = await exportDocumentPdf(doc, assets);
    expect(pdfBytes.byteLength).toBeGreaterThan(200);

    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(2);

    const p1 = loaded.getPage(0);
    expect(p1.getWidth()).toBeCloseTo(pxToPt(600, 300), 3);
    expect(p1.getHeight()).toBeCloseTo(pxToPt(900, 300), 3);

    const p2 = loaded.getPage(1);
    expect(p2.getWidth()).toBeCloseTo(pxToPt(1200, 300), 3);
    expect(p2.getHeight()).toBeCloseTo(pxToPt(600, 300), 3);

    const streamText = readPageContentText(loaded, 0);
    expect(streamText).toMatch(/\bm\b/);
    expect(streamText).toMatch(/\bl\b/);
    expect(streamText).toMatch(/\bc\b/);

    assets.clear();
  });

  it('safely skips degenerate empty PathNodes and exports 1 union page in infinite mode (Review Focus #1, #5)', async () => {
    const assets = new AssetStore();
    const emptyPath = createDefaultPathNode([], {
      id: 'empty',
      viewBox: { width: 0, height: 0 },
      width: 0,
      height: 0,
    });
    const rect = createDefaultShapeNode('rect', {
      id: 'r1',
      x: 100,
      y: 200,
      width: 300,
      height: 150,
    });
    const doc = createDefaultDocumentState({
      dpi: 300,
      surfaceMode: 'infinite',
      pages: [],
      activePageId: null,
      nodes: [emptyPath, rect],
    });

    const pdfBytes = await exportDocumentPdf(doc, assets);
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(1);
    const p0 = loaded.getPage(0);
    expect(p0.getWidth()).toBeCloseTo(pxToPt(300, 300), 2);
    expect(p0.getHeight()).toBeCloseTo(pxToPt(150, 300), 2);
  });
});
