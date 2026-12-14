export const PAPERKIT_DOCUMENT_ATTACHMENT = 'paperkit-document.json';
export const PAPERKIT_MANIFEST_ATTACHMENT = 'paperkit-assets-manifest.json';

export interface EmbeddedImageEntry {
  readonly id: string;
  readonly fileName: string;
  readonly width: number;
  readonly height: number;
  readonly mimeType?: string;
  readonly name?: string;
}

export interface EmbeddedMaskEntry {
  readonly id: string;
  readonly fileName: string;
  readonly width: number;
  readonly height: number;
}

export interface PdfEmbeddedManifest {
  readonly version: 1;
  readonly images: readonly EmbeddedImageEntry[];
  readonly masks: readonly EmbeddedMaskEntry[];
}
