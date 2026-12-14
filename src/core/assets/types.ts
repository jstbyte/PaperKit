/** Opaque identifier for a managed asset inside `AssetStore`. */
export type AssetId = string;

/** Structural bitmap interface compatible with browser `ImageBitmap` and Node test doubles. */
export interface BitmapLike {
  readonly width: number;
  readonly height: number;
  close?: () => void;
}

/** Immutable raster image asset entry stored by `AssetStore`. */
export interface ImageAsset {
  readonly id: AssetId;
  readonly kind: 'image';
  readonly width: number;
  readonly height: number;
  readonly bitmap: BitmapLike;
  readonly mipmaps?: readonly BitmapLike[];
  readonly mimeType?: string;
  readonly name?: string;
  readonly revision: number;
}

/** Single-channel alpha mask asset entry stored by `AssetStore`. */
export interface MaskAsset {
  readonly id: AssetId;
  readonly kind: 'mask';
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly revision: number;
}

/** Input descriptor for registering an image asset. */
export interface RegisterImageInput {
  readonly id?: AssetId;
  readonly bitmap: BitmapLike;
  readonly mipmaps?: readonly BitmapLike[];
  readonly mimeType?: string;
  readonly name?: string;
}

/** Input descriptor for registering a mask asset. */
export interface RegisterMaskInput {
  readonly id?: AssetId;
  readonly width: number;
  readonly height: number;
  readonly data?: Uint8Array;
}
