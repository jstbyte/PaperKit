import { selectPreviewBitmap, type AssetId, type AssetStore } from '../../core/assets/asset-store.ts';
import type { BitmapLike } from '../../core/assets/types.ts';
import type { NodeTypeRegistry } from '../../core/document/node-registry.ts';
import {
  shapeNodeToPathCommands,
  type BlendMode,
  type CropRect,
  type FilterEffect,
  type GradientStop,
  type GroupNode,
  type ImageNode,
  type MaskConfig,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type TextNode,
} from '../../core/document/types.ts';
import {
  buildGradientRampRgba,
  serializeGradientStopsKey,
} from '../../core/render/gradient.ts';
import {
  buildFilterLut,
  extractColorAdjustParams,
} from '../../core/render/lut.ts';
import { featherMaskRgba } from '../../core/render/mask-feather.ts';
import {
  rasterizeTextOverlay,
  resolveClearColorRgba,
} from '../../core/render/overlay-raster.ts';
import { rasterizeNodeShadow } from '../../core/render/shadow.ts';
import { rasterizeTextNode } from '../../core/render/text-layout.ts';
import type {
  ClearColorInput,
  OverlayPrimitive,
  RenderBackend,
  RenderFrame,
} from '../../core/render/types.ts';
import { colorToPremultipliedFloat4, parseColor } from '../../utils/color.ts';
import type { HomographyMatrix, Rect2D } from '../../utils/geo.ts';
import {
  composeNodeMatrix,
  multiplyMat2D,
  type Mat2D,
} from '../../utils/matrix.ts';
import { flattenPathContours } from '../../utils/path.ts';
import {
  getCachedNodeMesh,
  tessellateFill,
  tessellateStroke,
  type TessellatedMesh,
} from '../../utils/tessellate.ts';
import { initWebGLContext, type WebGLContextState } from './context.ts';
import {
  applyWebGLBlendMode,
  createWebGLPrograms,
  type WebGLProgramBundle,
} from './pipeline.ts';

/** Options for `createWebGLBackend`. */
export interface WebGLBackendOptions {
  readonly antialias?: boolean;
  readonly clearColor?: ClearColorInput;
  readonly maxImageTextureBytes?: number;
}

const DEFAULT_MAX_IMAGE_TEXTURE_BYTES = 128 * 1024 * 1024;

interface GlMeshBuffers {
  readonly vbo: WebGLBuffer;
  readonly ibo: WebGLBuffer;
  readonly indexCount: number;
}

interface GlTexEntry {
  readonly assetId?: AssetId;
  readonly texture: WebGLTexture;
  readonly revision: number;
  readonly width?: number;
  readonly height?: number;
  readonly byteSize?: number;
  lastUsedFrame?: number;
}

interface GlOverlayTargets {
  readonly width: number;
  readonly height: number;
  readonly texA: WebGLTexture;
  readonly fboA: WebGLFramebuffer;
  readonly texB: WebGLTexture;
  readonly fboB: WebGLFramebuffer;
  readonly texSrc: WebGLTexture;
  readonly fboSrc: WebGLFramebuffer;
}

function hasOverlayBlendNode(
  nodes: readonly SceneNode[],
  registry: NodeTypeRegistry,
): boolean {
  for (const node of nodes) {
    if (!node.visible || node.opacity <= 0) continue;
    if (node.kind === 'group' && 'children' in node) {
      if (hasOverlayBlendNode((node as GroupNode).children, registry)) return true;
      continue;
    }
    if (node.blendMode === 'overlay') return true;
    if (
      node.kind !== 'image' &&
      node.kind !== 'path' &&
      node.kind !== 'shape' &&
      node.kind !== 'text'
    ) {
      const prims = registry.get(node.kind)?.render?.(node);
      if (prims?.some((p) => p.kind === 'mesh' && p.blendMode === 'overlay')) {
        return true;
      }
    }
  }
  return false;
}

const MAX_INLINE_BITMAP_CACHE = 256;

function makeMat4FromMat2D(
  out: Float32Array,
  m: Mat2D,
  widthPx: number,
  heightPx: number,
): void {
  const sx = 2 / Math.max(1, widthPx);
  const sy = -2 / Math.max(1, heightPx);
  out[0] = m[0] * sx;
  out[1] = m[1] * sy;
  out[2] = 0;
  out[3] = 0;
  out[4] = m[2] * sx;
  out[5] = m[3] * sy;
  out[6] = 0;
  out[7] = 0;
  out[8] = 0;
  out[9] = 0;
  out[10] = 1;
  out[11] = 0;
  out[12] = m[4] * sx - 1;
  out[13] = m[5] * sy + 1;
  out[14] = 0;
  out[15] = 1;
}

function makeHomographyMat4(
  out: Float32Array,
  h: readonly number[] | null | undefined,
): void {
  if (!h || h.length < 9) {
    out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return;
  }
  out[0] = h[0];
  out[1] = h[3];
  out[2] = h[6];
  out[3] = 0;
  out[4] = h[1];
  out[5] = h[4];
  out[6] = h[7];
  out[7] = 0;
  out[8] = h[2];
  out[9] = h[5];
  out[10] = h[8];
  out[11] = 0;
  out[12] = 0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 1;
}

function buildOverlayRectContours(rect: Rect2D, cornerRadius: number = 0) {
  if (cornerRadius <= 1e-5) {
    return [
      [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x + rect.width, y: rect.y + rect.height },
        { x: rect.x, y: rect.y + rect.height },
      ],
    ];
  }
  const cmds = shapeNodeToPathCommands({
    id: '_ov',
    kind: 'shape',
    name: '',
    visible: true,
    locked: false,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    rotationDeg: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    blendMode: 'normal',
    stroke: null,
    shape: 'rect',
    cornerRadius,
    fill: null,
  });
  return flattenPathContours(cmds, 0.5).map((c) =>
    c.points.map((p) => ({ x: p.x + rect.x, y: p.y + rect.y })),
  );
}

/**
 * Isolated, strippable WebGL2 fallback `RenderBackend` implementing the exact
 * same visual contract as `WebGPUBackend`.
 */
export class WebGLBackend implements RenderBackend {
  readonly kind = 'webgl';

  private readonly options: WebGLBackendOptions;
  private ctxState: WebGLContextState | null = null;
  private programs: WebGLProgramBundle | null = null;
  private assets: AssetStore | null = null;
  private registry: NodeTypeRegistry | null = null;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;

  private meshCache = new WeakMap<TessellatedMesh, GlMeshBuffers>();
  private readonly trackedMeshes: GlMeshBuffers[] = [];
  private readonly rectStrokeCache = new Map<string, TessellatedMesh>();
  private readonly nodeAssetMap = new Map<string, readonly AssetId[]>();

  private readonly imageTextures = new Map<string, GlTexEntry>();
  private readonly maskTextures = new Map<AssetId, GlTexEntry>();
  private readonly featheredMasks = new Map<string, GlTexEntry>();
  private lutTextures = new WeakMap<readonly FilterEffect[], WebGLTexture>();
  private readonly trackedLuts: WebGLTexture[] = [];
  private inlineBitmaps = new Map<BitmapLike, WebGLTexture>();
  private readonly gradientTextures = new Map<string, WebGLTexture>();
  private totalImageBytes = 0;
  private frameSeq = 0;

  private quadVbo: WebGLBuffer | null = null;
  private quadIbo: WebGLBuffer | null = null;
  private transientVbo: WebGLBuffer | null = null;
  private transientIbo: WebGLBuffer | null = null;
  private defaultMaskTex: WebGLTexture | null = null;
  private identityLutTex: WebGLTexture | null = null;
  private overlayTargets: GlOverlayTargets | null = null;

  private readonly mvpScratch = new Float32Array(16);
  private readonly invHScratch = new Float32Array(16);
  private readonly lostListeners = new Set<(reason: string) => void>();
  private disposed = false;

  constructor(options: WebGLBackendOptions = {}) {
    this.options = options;
  }

  onDeviceLost(cb: (reason: string) => void): () => void {
    this.lostListeners.add(cb);
    return () => {
      this.lostListeners.delete(cb);
    };
  }

  async init(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    assets: AssetStore,
    registry: NodeTypeRegistry,
  ): Promise<void> {
    if (
      !this.disposed &&
      this.ctxState &&
      this.canvas === canvas &&
      this.assets === assets &&
      this.registry === registry
    ) {
      return;
    }

    this.dispose();
    this.disposed = false;
    this.canvas = canvas;
    this.assets = assets;
    this.registry = registry;

    const ctxState = initWebGLContext(canvas, {
      antialias: this.options.antialias ?? true,
      onLost: (reason) => {
        for (const cb of this.lostListeners) {
          cb(reason);
        }
      },
    });
    const gl = ctxState.gl;
    this.ctxState = ctxState;
    this.programs = createWebGLPrograms(gl);

    this.quadVbo = this.createBuffer(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]));
    this.quadIbo = this.createBuffer(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array([0, 1, 2, 0, 2, 3]));
    this.transientVbo = gl.createBuffer();
    this.transientIbo = gl.createBuffer();
    this.defaultMaskTex = this.createRgbaTexture(1, 1, new Uint8Array([255, 255, 255, 255]));
    this.identityLutTex = this.createRgbaTexture(256, 1, buildFilterLut([]));
  }

  private createBuffer(target: number, data: Float32Array | Uint32Array): WebGLBuffer {
    const gl = this.ctxState!.gl;
    const buf = gl.createBuffer();
    if (!buf) throw new Error('Failed to create WebGL2 buffer');
    gl.bindBuffer(target, buf);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    return buf;
  }

  private createRgbaTexture(
    width: number,
    height: number,
    data: Uint8Array,
  ): WebGLTexture {
    const gl = this.ctxState!.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('Failed to create WebGL2 texture');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      Math.max(1, width),
      Math.max(1, height),
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      data,
    );
    return tex;
  }

  private getMeshBuffers(mesh: TessellatedMesh): GlMeshBuffers | null {
    if (mesh.indices.length === 0 || mesh.vertices.length === 0) return null;
    const existing = this.meshCache.get(mesh);
    if (existing) return existing;
    const gl = this.ctxState!.gl;
    const entry: GlMeshBuffers = {
      vbo: this.createBuffer(gl.ARRAY_BUFFER, mesh.vertices),
      ibo: this.createBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices),
      indexCount: mesh.indices.length,
    };
    this.meshCache.set(mesh, entry);
    this.trackedMeshes.push(entry);
    return entry;
  }

  private uploadBitmapToNewTexture(bitmap: BitmapLike): WebGLTexture | null {
    const gl = this.ctxState?.gl;
    if (!gl) return null;
    const w = Math.max(1, bitmap.width);
    const h = Math.max(1, bitmap.height);
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const bmp = bitmap as unknown as {
      data?: Uint8Array | Uint8ClampedArray;
    };
    if (bmp.data && bmp.data.length >= w * h * 4) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        w,
        h,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        bmp.data instanceof Uint8Array ? bmp.data : new Uint8Array(bmp.data),
      );
    } else if (
      (typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) ||
      (typeof OffscreenCanvas !== 'undefined' && bitmap instanceof OffscreenCanvas)
    ) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        bitmap as unknown as TexImageSource,
      );
    }
    return tex;
  }

  private getImageTexture(
    assetId: AssetId,
    targetWidthPx?: number,
    targetHeightPx?: number,
  ): WebGLTexture | null {
    const asset = this.assets?.getImage(assetId);
    if (!asset || !this.ctxState) return null;
    const gl = this.ctxState.gl;

    const chosenBitmap =
      targetWidthPx !== undefined && targetHeightPx !== undefined
        ? selectPreviewBitmap(asset, targetWidthPx, targetHeightPx)
        : asset.bitmap;
    const w = Math.max(1, chosenBitmap.width);
    const h = Math.max(1, chosenBitmap.height);
    const imgKey = `${assetId}:${w}x${h}`;

    const cached = this.imageTextures.get(imgKey);
    if (cached && cached.revision === asset.revision) {
      cached.lastUsedFrame = this.frameSeq;
      this.imageTextures.delete(imgKey);
      this.imageTextures.set(imgKey, cached);
      return cached.texture;
    }
    for (const [k, prev] of Array.from(this.imageTextures.entries())) {
      if (prev.assetId === assetId && prev.revision !== asset.revision) {
        this.totalImageBytes -= prev.byteSize ?? 0;
        gl.deleteTexture(prev.texture);
        this.imageTextures.delete(k);
      }
    }

    const tex = this.uploadBitmapToNewTexture(chosenBitmap);
    if (!tex) return null;
    const byteSize = w * h * 4;
    this.imageTextures.set(imgKey, {
      assetId,
      texture: tex,
      revision: asset.revision,
      width: w,
      height: h,
      byteSize,
      lastUsedFrame: this.frameSeq,
    });
    this.totalImageBytes += byteSize;

    const maxBytes = Math.max(
      0,
      this.options.maxImageTextureBytes ?? DEFAULT_MAX_IMAGE_TEXTURE_BYTES,
    );
    if (this.totalImageBytes > maxBytes) {
      for (const [k, entry] of Array.from(this.imageTextures.entries())) {
        if (this.totalImageBytes <= maxBytes) break;
        if (entry.lastUsedFrame === this.frameSeq) continue;
        gl.deleteTexture(entry.texture);
        this.imageTextures.delete(k);
        this.totalImageBytes -= entry.byteSize ?? 0;
      }
    }
    return tex;
  }

  private getBitmapTexture(bitmap: BitmapLike): WebGLTexture | null {
    const cached = this.inlineBitmaps.get(bitmap);
    if (cached) {
      this.inlineBitmaps.delete(bitmap);
      this.inlineBitmaps.set(bitmap, cached);
      return cached;
    }
    if (this.inlineBitmaps.size >= MAX_INLINE_BITMAP_CACHE) {
      const oldest = this.inlineBitmaps.keys().next().value;
      if (oldest !== undefined) {
        const oldTex = this.inlineBitmaps.get(oldest);
        if (oldTex) this.ctxState?.gl.deleteTexture(oldTex);
        this.inlineBitmaps.delete(oldest);
      }
    }
    const tex = this.uploadBitmapToNewTexture(bitmap);
    if (!tex) return null;
    this.inlineBitmaps.set(bitmap, tex);
    return tex;
  }

  private getMaskTexture(
    mask: MaskConfig | null,
    nodeWidthPx: number = 0,
    nodeHeightPx: number = 0,
  ): WebGLTexture {
    const maskId = mask?.assetId ?? null;
    if (!maskId || !this.ctxState) return this.defaultMaskTex!;
    const asset = this.assets?.getMask(maskId);
    if (!asset || asset.width <= 0 || asset.height <= 0 || asset.data.length === 0) {
      return this.defaultMaskTex!;
    }

    const feather = mask?.feather ?? 0;
    if (feather > 0 && nodeWidthPx > 0 && nodeHeightPx > 0) {
      const fKey = `${maskId}:${asset.revision}:f${Math.round(feather * 100)}:${Math.round(nodeWidthPx)}x${Math.round(nodeHeightPx)}`;
      const cached = this.featheredMasks.get(fKey);
      if (cached && cached.revision === asset.revision) return cached.texture;
      if (cached) {
        this.ctxState.gl.deleteTexture(cached.texture);
        this.featheredMasks.delete(fKey);
      }
      const { width, height, rgba } = featherMaskRgba(
        asset,
        feather,
        nodeWidthPx,
        nodeHeightPx,
      );
      const tex = this.createRgbaTexture(width, height, rgba);
      if (this.featheredMasks.size >= 128) {
        const oldest = this.featheredMasks.keys().next().value;
        if (oldest !== undefined) {
          const old = this.featheredMasks.get(oldest);
          if (old) this.ctxState.gl.deleteTexture(old.texture);
          this.featheredMasks.delete(oldest);
        }
      }
      this.featheredMasks.set(fKey, { texture: tex, revision: asset.revision });
      return tex;
    }

    const cached = this.maskTextures.get(maskId);
    if (cached && cached.revision === asset.revision) return cached.texture;
    if (cached) this.ctxState.gl.deleteTexture(cached.texture);

    const rgba = new Uint8Array(asset.width * asset.height * 4);
    for (let i = 0; i < asset.data.length; i++) {
      const v = asset.data[i];
      const o = i * 4;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
    const tex = this.createRgbaTexture(asset.width, asset.height, rgba);
    this.maskTextures.set(maskId, { texture: tex, revision: asset.revision });
    return tex;
  }

  private getLutTexture(filters: readonly FilterEffect[]): WebGLTexture {
    if (filters.length === 0) return this.identityLutTex!;
    const cached = this.lutTextures.get(filters);
    if (cached) return cached;
    const tex = this.createRgbaTexture(256, 1, buildFilterLut(filters));
    this.lutTextures.set(filters, tex);
    this.trackedLuts.push(tex);
    return tex;
  }

  private getGradientTexture(stops: readonly GradientStop[]): WebGLTexture {
    const key = serializeGradientStopsKey(stops);
    const cached = this.gradientTextures.get(key);
    if (cached) {
      this.gradientTextures.delete(key);
      this.gradientTextures.set(key, cached);
      return cached;
    }
    if (this.gradientTextures.size >= 256) {
      const oldest = this.gradientTextures.keys().next().value;
      if (oldest !== undefined) {
        const oldTex = this.gradientTextures.get(oldest);
        if (oldTex) this.ctxState?.gl.deleteTexture(oldTex);
        this.gradientTextures.delete(oldest);
      }
    }
    const tex = this.createRgbaTexture(256, 1, buildGradientRampRgba(stops, 1));
    this.gradientTextures.set(key, tex);
    return tex;
  }

  private destroyOverlayTargets(): void {
    const gl = this.ctxState?.gl;
    if (!this.overlayTargets || !gl) {
      this.overlayTargets = null;
      return;
    }
    gl.deleteFramebuffer(this.overlayTargets.fboA);
    gl.deleteFramebuffer(this.overlayTargets.fboB);
    gl.deleteFramebuffer(this.overlayTargets.fboSrc);
    gl.deleteTexture(this.overlayTargets.texA);
    gl.deleteTexture(this.overlayTargets.texB);
    gl.deleteTexture(this.overlayTargets.texSrc);
    this.overlayTargets = null;
  }

  private ensureOverlayTargets(width: number, height: number): GlOverlayTargets {
    if (
      this.overlayTargets &&
      this.overlayTargets.width === width &&
      this.overlayTargets.height === height
    ) {
      return this.overlayTargets;
    }
    this.destroyOverlayTargets();
    const gl = this.ctxState!.gl;
    const makePair = () => {
      const tex = gl.createTexture();
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) throw new Error('Failed to create WebGL2 overlay FBO target');
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fbo };
    };
    const a = makePair();
    const b = makePair();
    const src = makePair();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.overlayTargets = {
      width,
      height,
      texA: a.tex,
      fboA: a.fbo,
      texB: b.tex,
      fboB: b.fbo,
      texSrc: src.tex,
      fboSrc: src.fbo,
    };
    return this.overlayTargets;
  }

  renderFrame(frame: RenderFrame): void {
    if (
      this.disposed ||
      !this.ctxState ||
      !this.programs ||
      !this.canvas ||
      !this.assets ||
      !this.registry
    ) {
      return;
    }

    const gl = this.ctxState.gl;
    this.frameSeq++;
    const pixelW = Math.max(1, Math.round(frame.width * frame.dpr));
    const pixelH = Math.max(1, Math.round(frame.height * frame.dpr));
    if (this.canvas.width !== pixelW) this.canvas.width = pixelW;
    if (this.canvas.height !== pixelH) this.canvas.height = pixelH;

    const [cr, cg, cb, ca] = resolveClearColorRgba(
      frame.clearColor !== undefined ? frame.clearColor : this.options.clearColor,
    );
    const useOverlayPingPong = hasOverlayBlendNode(frame.visibleNodes, this.registry);
    const targets = useOverlayPingPong ? this.ensureOverlayTargets(pixelW, pixelH) : null;
    let currentFbo: WebGLFramebuffer | null = targets ? targets.fboA : null;
    let currentTex: WebGLTexture | null = targets ? targets.texA : null;
    let otherFbo: WebGLFramebuffer | null = targets ? targets.fboB : null;
    let otherTex: WebGLTexture | null = targets ? targets.texB : null;

    gl.bindFramebuffer(gl.FRAMEBUFFER, currentFbo);
    gl.viewport(0, 0, pixelW, pixelH);
    gl.clearColor(cr, cg, cb, ca);
    gl.clear(gl.COLOR_BUFFER_BIT);

    this.nodeAssetMap.clear();

    const runWithOverlay = (blendMode: BlendMode, drawNormal: (effectiveMode: BlendMode) => void): void => {
      if (blendMode !== 'overlay' || !targets || !this.quadVbo || !this.quadIbo) {
        drawNormal(blendMode);
        return;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets.fboSrc);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      drawNormal('normal');

      gl.bindFramebuffer(gl.FRAMEBUFFER, otherFbo);
      gl.disable(gl.BLEND);
      const ovProg = this.programs!.overlay;
      gl.useProgram(ovProg.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currentTex);
      gl.uniform1i(ovProg.uBackdrop, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, targets.texSrc);
      gl.uniform1i(ovProg.uSrc, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.enableVertexAttribArray(ovProg.aPos);
      gl.vertexAttribPointer(ovProg.aPos, 2, gl.FLOAT, false, 8, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIbo);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0);

      const prevFbo = currentFbo;
      const prevTex = currentTex;
      currentFbo = otherFbo;
      currentTex = otherTex;
      otherFbo = prevFbo;
      otherTex = prevTex;
      gl.bindFramebuffer(gl.FRAMEBUFFER, currentFbo);
    };

    const screenMat: Mat2D = [
      frame.viewport.zoom * frame.dpr,
      0,
      0,
      frame.viewport.zoom * frame.dpr,
      frame.viewport.panX * frame.dpr,
      frame.viewport.panY * frame.dpr,
    ];
    const screenSpaceMat: Mat2D = [frame.dpr, 0, 0, frame.dpr, 0, 0];

    const drawSolidBuffers = (
      mat: Mat2D,
      vbo: WebGLBuffer,
      ibo: WebGLBuffer,
      indexCount: number,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return;
      const rgba = colorToPremultipliedFloat4(parsed, opacity);
      runWithOverlay(blendMode, (effectiveMode) => {
        const solid = this.programs!.solid;
        applyWebGLBlendMode(gl, effectiveMode);
        gl.useProgram(solid.program);
        makeMat4FromMat2D(this.mvpScratch, mat, pixelW, pixelH);
        gl.uniformMatrix4fv(solid.uMvp, false, this.mvpScratch);
        gl.uniform4f(solid.uColor, rgba[0], rgba[1], rgba[2], rgba[3]);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(solid.aPos);
        gl.vertexAttribPointer(solid.aPos, 2, gl.FLOAT, false, 8, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
      });
    };

    const drawPersistentSolid = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const bufs = this.getMeshBuffers(mesh);
      if (!bufs) return;
      drawSolidBuffers(mat, bufs.vbo, bufs.ibo, bufs.indexCount, colorStr, opacity, blendMode);
    };

    const drawTransientSolid = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      if (mesh.indices.length === 0 || mesh.vertices.length === 0) return;
      if (!this.transientVbo || !this.transientIbo) return;
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.transientVbo);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.transientIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.DYNAMIC_DRAW);
      drawSolidBuffers(
        mat,
        this.transientVbo,
        this.transientIbo,
        mesh.indices.length,
        colorStr,
        opacity,
        blendMode,
      );
    };

    const drawGradientBuffers = (
      mat: Mat2D,
      vbo: WebGLBuffer,
      ibo: WebGLBuffer,
      indexCount: number,
      paint: Exclude<Paint, { kind: 'solid' }>,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const effOpacity = Math.min(1, Math.max(0, opacity * (paint.opacity ?? 1)));
      if (paint.stops.length === 0 || effOpacity <= 0) return;
      const rampTex = this.getGradientTexture(paint.stops);
      runWithOverlay(blendMode, (effectiveMode) => {
        const prog = this.programs!.gradient;
        applyWebGLBlendMode(gl, effectiveMode);
        gl.useProgram(prog.program);
        makeMat4FromMat2D(this.mvpScratch, mat, pixelW, pixelH);
        gl.uniformMatrix4fv(prog.uMvp, false, this.mvpScratch);
        if (paint.kind === 'linear-gradient') {
          gl.uniform4f(
            prog.uGradVec,
            paint.x0 * boxWidth,
            paint.y0 * boxHeight,
            paint.x1 * boxWidth,
            paint.y1 * boxHeight,
          );
          gl.uniform4f(prog.uGradParams, 0, effOpacity, 0, 0);
        } else {
          gl.uniform4f(
            prog.uGradVec,
            paint.cx * boxWidth,
            paint.cy * boxHeight,
            Math.max(0, paint.r) * Math.max(boxWidth, boxHeight),
            0,
          );
          gl.uniform4f(prog.uGradParams, 1, effOpacity, 0, 0);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, rampTex);
        gl.uniform1i(prog.uRamp, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(prog.aPos);
        gl.vertexAttribPointer(prog.aPos, 2, gl.FLOAT, false, 8, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
      });
    };

    const drawPersistentPaint = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      paint: Paint,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      if (paint.kind === 'solid') {
        drawPersistentSolid(
          mat,
          mesh,
          paint.color,
          opacity * (paint.opacity ?? 1),
          blendMode,
        );
        return;
      }
      const bufs = this.getMeshBuffers(mesh);
      if (!bufs) return;
      drawGradientBuffers(
        mat,
        bufs.vbo,
        bufs.ibo,
        bufs.indexCount,
        paint,
        boxWidth,
        boxHeight,
        opacity,
        blendMode,
      );
    };

    const drawTransientPaint = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      paint: Paint,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      if (paint.kind === 'solid') {
        drawTransientSolid(
          mat,
          mesh,
          paint.color,
          opacity * (paint.opacity ?? 1),
          blendMode,
        );
        return;
      }
      if (mesh.indices.length === 0 || mesh.vertices.length === 0) return;
      if (!this.transientVbo || !this.transientIbo) return;
      if (paint.stops.length === 0 || opacity <= 0) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.transientVbo);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.transientIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.DYNAMIC_DRAW);
      drawGradientBuffers(
        mat,
        this.transientVbo,
        this.transientIbo,
        mesh.indices.length,
        paint,
        boxWidth,
        boxHeight,
        opacity,
        blendMode,
      );
    };

    const drawImageQuad = (opts: {
      readonly worldMat: Mat2D;
      readonly rect: Rect2D;
      readonly assetId?: AssetId;
      readonly bitmap?: BitmapLike;
      readonly crop: CropRect;
      readonly mask: MaskConfig | null;
      readonly filters: readonly FilterEffect[];
      readonly backgroundColor: string | null;
      readonly homography: HomographyMatrix | null;
      readonly opacity: number;
      readonly blendMode: BlendMode;
      readonly previewScale?: number;
    }): void => {
      const scale = opts.previewScale ?? frame.viewport.zoom * frame.dpr;
      const targetW =
        (Math.abs(opts.rect.width) * scale) / Math.max(0.05, Math.abs(opts.crop.width));
      const targetH =
        (Math.abs(opts.rect.height) * scale) / Math.max(0.05, Math.abs(opts.crop.height));
      const imgTex = opts.bitmap
        ? this.getBitmapTexture(opts.bitmap)
        : opts.assetId
          ? this.getImageTexture(opts.assetId, targetW, targetH)
          : null;
      if (!imgTex || !this.quadVbo || !this.quadIbo) return;
      const lutTex = this.getLutTexture(opts.filters);
      const maskTex = this.getMaskTexture(opts.mask, opts.rect.width, opts.rect.height);

      runWithOverlay(opts.blendMode, (effectiveMode) => {
        const prog = this.programs!.image;
        applyWebGLBlendMode(gl, effectiveMode);
        gl.useProgram(prog.program);

        const quadMat = multiplyMat2D(opts.worldMat, [
          opts.rect.width,
          0,
          0,
          opts.rect.height,
          opts.rect.x,
          opts.rect.y,
        ]);
        makeMat4FromMat2D(this.mvpScratch, quadMat, pixelW, pixelH);
        makeHomographyMat4(this.invHScratch, opts.homography);

        gl.uniformMatrix4fv(prog.uMvp, false, this.mvpScratch);
        gl.uniformMatrix4fv(prog.uInvH, false, this.invHScratch);
        gl.uniform4f(prog.uCrop, opts.crop.x, opts.crop.y, opts.crop.width, opts.crop.height);

        const bg = parseColor(opts.backgroundColor);
        if (bg) {
          const bgF = colorToPremultipliedFloat4(bg, 1);
          gl.uniform4f(prog.uBgColor, bgF[0], bgF[1], bgF[2], bgF[3]);
        } else {
          gl.uniform4f(prog.uBgColor, 0, 0, 0, 0);
        }

        gl.uniform4f(
          prog.uFlags,
          opts.opacity,
          opts.mask?.inverted ? 1 : 0,
          bg ? 1 : 0,
          opts.homography ? 1 : 0,
        );
        const { saturation } = extractColorAdjustParams(opts.filters);
        gl.uniform4f(prog.uColorParams, saturation, 0, 0, 0);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, imgTex);
        gl.uniform1i(prog.uImage, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, lutTex);
        gl.uniform1i(prog.uLut, 1);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, maskTex);
        gl.uniform1i(prog.uMask, 2);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo!);
        gl.enableVertexAttribArray(prog.aPos);
        gl.vertexAttribPointer(prog.aPos, 2, gl.FLOAT, false, 8, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIbo!);
        gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0);
      });
    };

    const drawOverlay = (ov: OverlayPrimitive): void => {
      const baseMat = ov.space === 'canvas' ? screenMat : screenSpaceMat;
      const defaultStrokeW = 1 / (ov.space === 'canvas' ? frame.viewport.zoom : 1);
      const strokeW =
        'strokeWidth' in ov && ov.strokeWidth !== undefined
          ? ov.strokeWidth
          : defaultStrokeW;

      if (ov.kind === 'rect') {
        const { x, y, width, height } = ov.rect;
        const rectMat =
          ov.rotationDeg && ov.rotationDeg !== 0
            ? multiplyMat2D(
                baseMat,
                composeNodeMatrix({
                  x,
                  y,
                  width,
                  height,
                  rotationDeg: ov.rotationDeg,
                  flipX: false,
                  flipY: false,
                }),
              )
            : multiplyMat2D(baseMat, [1, 0, 0, 1, x, y]);
        const localRect: Rect2D = { x: 0, y: 0, width, height };
        const cr = ov.cornerRadius ?? 0;

        if (ov.fill) {
          if (cr <= 1e-5 && this.quadVbo && this.quadIbo) {
            drawSolidBuffers(
              multiplyMat2D(rectMat, [width, 0, 0, height, 0, 0]),
              this.quadVbo,
              this.quadIbo,
              6,
              ov.fill,
              1,
              'normal',
            );
          } else {
            drawTransientSolid(
              rectMat,
              tessellateFill(buildOverlayRectContours(localRect, cr), 'nonzero'),
              ov.fill,
              1,
              'normal',
            );
          }
        }
        if (ov.stroke) {
          if (!ov.dash && cr <= 1e-5) {
            drawPersistentSolid(
              rectMat,
              this.getCachedRectStrokeMesh(width, height, strokeW),
              ov.stroke,
              1,
              'normal',
            );
          } else {
            drawTransientSolid(
              rectMat,
              tessellateStroke(buildOverlayRectContours(localRect, cr), true, {
                width: strokeW,
                dashArray: ov.dash,
              }),
              ov.stroke,
              1,
              'normal',
            );
          }
        }
        return;
      }

      if (ov.kind === 'line') {
        drawTransientSolid(
          baseMat,
          tessellateStroke(
            [[{ x: ov.x1, y: ov.y1 }, { x: ov.x2, y: ov.y2 }]],
            false,
            { width: strokeW, dashArray: ov.dash },
          ),
          ov.stroke,
          1,
          'normal',
        );
        return;
      }

      if (ov.kind === 'polyline') {
        drawTransientSolid(
          baseMat,
          tessellateStroke([ov.points], ov.closed ?? false, {
            width: strokeW,
            dashArray: ov.dash,
          }),
          ov.stroke,
          1,
          'normal',
        );
        return;
      }

      if (ov.kind === 'circle') {
        const steps = 24;
        const ring = [];
        for (let i = 0; i < steps; i++) {
          const a = (i / steps) * Math.PI * 2;
          ring.push({
            x: ov.cx + Math.cos(a) * ov.radius,
            y: ov.cy + Math.sin(a) * ov.radius,
          });
        }
        if (ov.fill) {
          drawTransientSolid(baseMat, tessellateFill([ring], 'nonzero'), ov.fill, 1, 'normal');
        }
        if (ov.stroke) {
          drawTransientSolid(
            baseMat,
            tessellateStroke([ring], true, { width: strokeW }),
            ov.stroke,
            1,
            'normal',
          );
        }
        return;
      }

      if (ov.kind === 'image') {
        const { x, y, width, height } = ov.rect;
        const imgMat =
          ov.rotationDeg && ov.rotationDeg !== 0
            ? multiplyMat2D(
                baseMat,
                composeNodeMatrix({
                  x,
                  y,
                  width,
                  height,
                  rotationDeg: ov.rotationDeg,
                  flipX: false,
                  flipY: false,
                }),
              )
            : multiplyMat2D(baseMat, [1, 0, 0, 1, x, y]);
        drawImageQuad({
          worldMat: imgMat,
          rect: { x: 0, y: 0, width, height },
          assetId: ov.assetId,
          bitmap: ov.bitmap,
          crop: { x: 0, y: 0, width: 1, height: 1 },
          mask: null,
          filters: [],
          backgroundColor: null,
          homography: null,
          opacity: ov.opacity ?? 1,
          blendMode: 'normal',
          previewScale: ov.space === 'canvas' ? frame.viewport.zoom * frame.dpr : frame.dpr,
        });
        return;
      }

      if (ov.kind === 'text') {
        const scale = ov.space === 'canvas' ? frame.viewport.zoom * frame.dpr : frame.dpr;
        const raster = rasterizeTextOverlay(ov, scale);
        if (!raster) return;
        const textMat = multiplyMat2D(baseMat, [1, 0, 0, 1, ov.x, ov.y]);
        drawImageQuad({
          worldMat: textMat,
          rect: {
            x: raster.offsetX,
            y: raster.offsetY,
            width: raster.logicalWidth,
            height: raster.logicalHeight,
          },
          bitmap: raster.bitmap,
          crop: { x: 0, y: 0, width: 1, height: 1 },
          mask: null,
          filters: [],
          backgroundColor: null,
          homography: null,
          opacity: ov.opacity ?? 1,
          blendMode: 'normal',
          previewScale: scale,
        });
        return;
      }

      const contours = flattenPathContours(ov.commands, 0.5).map((c) => c.points);
      if (ov.fill) {
        drawTransientSolid(
          baseMat,
          tessellateFill(contours, ov.fillRule ?? 'nonzero'),
          ov.fill,
          1,
          'normal',
        );
      }
      if (ov.stroke) {
        drawTransientSolid(
          baseMat,
          tessellateStroke(contours, ov.closed ?? false, { width: strokeW }),
          ov.stroke,
          1,
          'normal',
        );
      }
    };

    const drawNode = (
      node: SceneNode,
      parentMat: Mat2D,
      parentOpacity: number,
    ): void => {
      if (!node.visible) return;
      const opacity = Math.max(0, Math.min(1, node.opacity * parentOpacity));
      if (opacity <= 0) return;

      const ids = this.registry!.collectAssetIds(node);
      if (ids.length > 0) this.nodeAssetMap.set(node.id, ids);

      const worldMat = multiplyMat2D(parentMat, composeNodeMatrix(node));

      if (node.kind === 'group' && 'children' in node) {
        const group = node as GroupNode;
        for (const child of group.children) {
          drawNode(child, worldMat, opacity);
        }
        return;
      }

      if (node.shadow) {
        const shRaster = rasterizeNodeShadow(
          node,
          this.assets!,
          frame.viewport.zoom * frame.dpr,
        );
        if (shRaster) {
          const shWorldMat = multiplyMat2D(
            [
              1,
              0,
              0,
              1,
              node.shadow.offsetX * frame.viewport.zoom * frame.dpr,
              node.shadow.offsetY * frame.viewport.zoom * frame.dpr,
            ],
            worldMat,
          );
          drawImageQuad({
            worldMat: shWorldMat,
            rect: {
              x: -shRaster.padLocal,
              y: -shRaster.padLocal,
              width: shRaster.logicalWidth,
              height: shRaster.logicalHeight,
            },
            bitmap: shRaster.bitmap,
            crop: { x: 0, y: 0, width: 1, height: 1 },
            mask: null,
            filters: [],
            backgroundColor: null,
            homography: null,
            opacity,
            blendMode: node.blendMode,
            previewScale: frame.viewport.zoom * frame.dpr,
          });
        }
      }

      if (node.kind === 'image') {
        const img = node as ImageNode;
        drawImageQuad({
          worldMat,
          rect: { x: 0, y: 0, width: img.width, height: img.height },
          assetId: img.assetId,
          crop: img.crop,
          mask: img.mask,
          filters: img.filters,
          backgroundColor: img.backgroundColor,
          homography: img.homography ?? null,
          opacity,
          blendMode: img.blendMode,
        });

        if (img.stroke && img.stroke.width > 0) {
          drawPersistentSolid(
            worldMat,
            this.getCachedRectStrokeMesh(img.width, img.height, img.stroke.width),
            img.stroke.color,
            opacity * (img.stroke.opacity ?? 1),
            img.blendMode,
          );
        }
        return;
      }

      if (node.kind === 'path' || node.kind === 'shape') {
        const vectorNode = node as PathNode | ShapeNode;
        const mesh = getCachedNodeMesh(vectorNode);
        if (vectorNode.fill && mesh.fill.indices.length > 0) {
          drawPersistentPaint(
            worldMat,
            mesh.fill,
            vectorNode.fill,
            vectorNode.width,
            vectorNode.height,
            opacity,
            vectorNode.blendMode,
          );
        }
        if (vectorNode.stroke && mesh.stroke.indices.length > 0) {
          drawPersistentSolid(
            worldMat,
            mesh.stroke,
            vectorNode.stroke.color,
            opacity * (vectorNode.stroke.opacity ?? 1),
            vectorNode.blendMode,
          );
        }
        return;
      }

      if (node.kind === 'text') {
        const textNode = node as TextNode;
        const scale = frame.viewport.zoom * frame.dpr;
        const raster = rasterizeTextNode(textNode, scale);
        if (raster) {
          drawImageQuad({
            worldMat,
            rect: {
              x: 0,
              y: 0,
              width: raster.logicalWidth,
              height: raster.logicalHeight,
            },
            bitmap: raster.bitmap,
            crop: { x: 0, y: 0, width: 1, height: 1 },
            mask: null,
            filters: [],
            backgroundColor: null,
            homography: null,
            opacity,
            blendMode: textNode.blendMode,
            previewScale: scale,
          });
        }
        return;
      }

      const handler = this.registry!.get(node.kind);
      const primitives = handler?.render?.(node);
      if (primitives) {
        for (const prim of primitives) {
          if (prim.kind === 'quad') {
            drawImageQuad({
              worldMat,
              rect: prim.rect,
              assetId: prim.assetId,
              crop: prim.crop ?? { x: 0, y: 0, width: 1, height: 1 },
              mask: prim.mask ?? null,
              filters: prim.filters ?? [],
              backgroundColor: prim.backgroundColor ?? null,
              homography: prim.homography ?? null,
              opacity,
              blendMode: node.blendMode,
            });
          } else if (prim.kind === 'mesh') {
            if (prim.fill) {
              drawPersistentPaint(
                worldMat,
                prim.mesh,
                prim.fill,
                node.width,
                node.height,
                opacity * (prim.opacity ?? 1),
                prim.blendMode ?? node.blendMode,
              );
            }
            if (prim.stroke && prim.stroke.width > 0) {
              const localCmds = handler?.computeLocalPath?.(node);
              if (localCmds && localCmds.length > 0) {
                const contours = flattenPathContours(localCmds, 0.5).map((c) => c.points);
                drawTransientSolid(
                  worldMat,
                  tessellateStroke(contours, true, prim.stroke),
                  prim.stroke.color,
                  opacity * (prim.opacity ?? 1) * (prim.stroke.opacity ?? 1),
                  prim.blendMode ?? node.blendMode,
                );
              }
            }
          } else if (prim.kind === 'path') {
            const contours = flattenPathContours(prim.commands, 0.5).map((c) => c.points);
            if (prim.fill) {
              drawTransientPaint(
                worldMat,
                tessellateFill(contours, prim.fillRule),
                prim.fill,
                node.width,
                node.height,
                opacity,
                node.blendMode,
              );
            }
            if (prim.stroke && prim.stroke.width > 0) {
              drawTransientSolid(
                worldMat,
                tessellateStroke(contours, prim.closed, prim.stroke),
                prim.stroke.color,
                opacity * (prim.stroke.opacity ?? 1),
                node.blendMode,
              );
            }
          }
        }
      }
    };

    for (const ov of frame.overlaysBefore) {
      drawOverlay(ov);
    }
    for (const node of frame.visibleNodes) {
      drawNode(node, screenMat, 1);
    }
    for (const ov of frame.overlaysAfter) {
      drawOverlay(ov);
    }

    if (frame.marqueeRect && this.quadVbo && this.quadIbo) {
      const mr = frame.marqueeRect;
      const strokeW = 1.5 / frame.viewport.zoom;
      drawSolidBuffers(
        multiplyMat2D(screenMat, [mr.width, 0, 0, mr.height, mr.x, mr.y]),
        this.quadVbo,
        this.quadIbo,
        6,
        'rgba(37, 99, 235, 0.12)',
        1,
        'normal',
      );
      drawPersistentSolid(
        multiplyMat2D(screenMat, [1, 0, 0, 1, mr.x, mr.y]),
        this.getCachedRectStrokeMesh(mr.width, mr.height, strokeW),
        '#2563eb',
        1,
        'normal',
      );
    }

    if (frame.selectionOverlay) {
      const sel = frame.selectionOverlay;
      const strokeW = 1.5 / frame.viewport.zoom;
      const { x, y, width, height } = sel.bounds;
      const boxMat = multiplyMat2D(
        screenMat,
        composeNodeMatrix({
          x,
          y,
          width,
          height,
          rotationDeg: sel.rotationDeg,
          flipX: false,
          flipY: false,
        }),
      );
      drawPersistentSolid(
        boxMat,
        this.getCachedRectStrokeMesh(width, height, strokeW),
        '#2563eb',
        1,
        'normal',
      );

      if (sel.showHandles !== false && this.quadVbo && this.quadIbo) {
        const handleSize = 8 / Math.max(0.01, frame.viewport.zoom);
        const half = handleSize / 2;
        const handleMesh = this.getCachedRectStrokeMesh(handleSize, handleSize, strokeW);
        const handles: readonly { x: number; y: number }[] = [
          { x: 0, y: 0 },
          { x: width / 2, y: 0 },
          { x: width, y: 0 },
          { x: width, y: height / 2 },
          { x: width, y: height },
          { x: width / 2, y: height },
          { x: 0, y: height },
          { x: 0, y: height / 2 },
        ];
        for (const h of handles) {
          const hx = h.x - half;
          const hy = h.y - half;
          drawSolidBuffers(
            multiplyMat2D(boxMat, [handleSize, 0, 0, handleSize, hx, hy]),
            this.quadVbo,
            this.quadIbo,
            6,
            '#ffffff',
            1,
            'normal',
          );
          drawPersistentSolid(
            multiplyMat2D(boxMat, [1, 0, 0, 1, hx, hy]),
            handleMesh,
            '#2563eb',
            1,
            'normal',
          );
        }
      }
    }

    if (targets && currentTex && this.quadVbo && this.quadIbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.BLEND);
      const blit = this.programs.blit;
      gl.useProgram(blit.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currentTex);
      gl.uniform1i(blit.uTex, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.enableVertexAttribArray(blit.aPos);
      gl.vertexAttribPointer(blit.aPos, 2, gl.FLOAT, false, 8, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIbo);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0);
    }
  }

  private getCachedRectStrokeMesh(
    width: number,
    height: number,
    strokeW: number,
  ): TessellatedMesh {
    const key = `${width}:${height}:${strokeW}`;
    const existing = this.rectStrokeCache.get(key);
    if (existing) return existing;
    const mesh = tessellateStroke(
      [
        [
          { x: 0, y: 0 },
          { x: width, y: 0 },
          { x: width, y: height },
          { x: 0, y: height },
        ],
      ],
      true,
      { width: strokeW },
    );
    if (this.rectStrokeCache.size >= 256) {
      const oldest = this.rectStrokeCache.keys().next().value;
      if (oldest !== undefined) this.rectStrokeCache.delete(oldest);
    }
    this.rectStrokeCache.set(key, mesh);
    return mesh;
  }

  invalidateNode(nodeId: string): void {
    if (!this.ctxState) return;
    const gl = this.ctxState.gl;
    const targets = [...(this.nodeAssetMap.get(nodeId) ?? []), nodeId];
    for (const id of targets) {
      for (const [k, img] of Array.from(this.imageTextures.entries())) {
        if (img.assetId === id) {
          this.totalImageBytes -= img.byteSize ?? 0;
          gl.deleteTexture(img.texture);
          this.imageTextures.delete(k);
        }
      }
      const mask = this.maskTextures.get(id);
      if (mask) {
        gl.deleteTexture(mask.texture);
        this.maskTextures.delete(id);
      }
      for (const [k, entry] of Array.from(this.featheredMasks.entries())) {
        if (k.startsWith(`${id}:`)) {
          gl.deleteTexture(entry.texture);
          this.featheredMasks.delete(k);
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.ctxState?.gl;
    if (gl) {
      this.destroyOverlayTargets();
      for (const m of this.trackedMeshes) {
        gl.deleteBuffer(m.vbo);
        gl.deleteBuffer(m.ibo);
      }
      if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
      if (this.quadIbo) gl.deleteBuffer(this.quadIbo);
      if (this.transientVbo) gl.deleteBuffer(this.transientVbo);
      if (this.transientIbo) gl.deleteBuffer(this.transientIbo);
      for (const e of this.imageTextures.values()) gl.deleteTexture(e.texture);
      for (const e of this.maskTextures.values()) gl.deleteTexture(e.texture);
      for (const e of this.featheredMasks.values()) gl.deleteTexture(e.texture);
      for (const t of this.trackedLuts) gl.deleteTexture(t);
      for (const t of this.inlineBitmaps.values()) gl.deleteTexture(t);
      for (const t of this.gradientTextures.values()) gl.deleteTexture(t);
      if (this.defaultMaskTex) gl.deleteTexture(this.defaultMaskTex);
      if (this.identityLutTex) gl.deleteTexture(this.identityLutTex);
      if (this.programs) {
        gl.deleteProgram(this.programs.solid.program);
        gl.deleteProgram(this.programs.gradient.program);
        gl.deleteProgram(this.programs.image.program);
        gl.deleteProgram(this.programs.overlay.program);
        gl.deleteProgram(this.programs.blit.program);
      }
    }
    this.meshCache = new WeakMap();
    this.lutTextures = new WeakMap();
    this.inlineBitmaps.clear();
    this.gradientTextures.clear();
    this.trackedMeshes.length = 0;
    this.nodeAssetMap.clear();
    this.imageTextures.clear();
    this.totalImageBytes = 0;
    this.frameSeq = 0;
    this.maskTextures.clear();
    this.featheredMasks.clear();
    this.trackedLuts.length = 0;
    this.quadVbo = null;
    this.quadIbo = null;
    this.transientVbo = null;
    this.transientIbo = null;
    this.defaultMaskTex = null;
    this.identityLutTex = null;
    this.programs = null;
    this.ctxState?.detachListeners();
    this.ctxState = null;
    this.canvas = null;
  }
}

/** Create an isolated, strippable WebGL2 fallback `RenderBackend`. */
export function createWebGLBackend(
  options: WebGLBackendOptions = {},
): WebGLBackend {
  return new WebGLBackend(options);
}
