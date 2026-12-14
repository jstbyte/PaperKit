import type { AssetId, AssetStore } from '../../core/assets/asset-store.ts';
import type { NodeTypeRegistry } from '../../core/document/node-registry.ts';
import {
  shapeNodeToPathCommands,
  type BlendMode,
  type CropRect,
  type FilterEffect,
  type GroupNode,
  type ImageNode,
  type MaskConfig,
  type Paint,
  type PathNode,
  type SceneNode,
  type ShapeNode,
  type TextNode,
} from '../../core/document/types.ts';
import type { BitmapLike } from '../../core/assets/types.ts';
import { extractColorAdjustParams } from '../../core/render/lut.ts';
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
import { initWebGPUContext, type WebGPUContextState } from './context.ts';
import { createWebGPUPipelines, type WebGPUPipelineBundle } from './shaders.ts';
import { WebGPUTextureCache } from './texture-cache.ts';
import {
  WebGPUVectorBufferCache,
  type GpuMeshBuffers,
} from './vector-buffers.ts';

/** Options for `createWebGPUBackend`. */
export interface WebGPUBackendOptions {
  readonly sampleCount?: 1 | 4;
  readonly powerPreference?: GPUPowerPreference;
  readonly clearColor?: ClearColorInput;
  readonly maxImageTextureBytes?: number;
}

const BUF_COPY_DST = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
const BUF_UNIFORM = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.UNIFORM : 0x0040;
const TEX_BINDING = typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.TEXTURE_BINDING : 0x04;
const TEX_RENDER_ATTACHMENT =
  typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.RENDER_ATTACHMENT : 0x10;

interface WebGPUOverlayTargets {
  readonly width: number;
  readonly height: number;
  readonly sceneA: GPUTexture;
  readonly sceneB: GPUTexture;
  readonly overlaySrc: GPUTexture;
  readonly viewA: GPUTextureView;
  readonly viewB: GPUTextureView;
  readonly viewSrc: GPUTextureView;
  readonly compositeAWithSrc: GPUBindGroup;
  readonly compositeBWithSrc: GPUBindGroup;
  readonly blitA: GPUBindGroup;
  readonly blitB: GPUBindGroup;
}

const UNIFORM_SLOT_BYTES = 256;
const UNIFORM_SLOT_FLOATS = 64;
const INITIAL_UNIFORM_SLOTS = 256;

type DrawCommand =
  | {
      readonly kind: 'solid-persistent';
      readonly blendMode: BlendMode;
      readonly uniformOffset: number;
      readonly buffers: GpuMeshBuffers;
    }
  | {
      readonly kind: 'solid-transient';
      readonly blendMode: BlendMode;
      readonly uniformOffset: number;
      readonly vertexOffsetBytes: number;
      readonly indexOffsetBytes: number;
      readonly indexCount: number;
    }
  | {
      readonly kind: 'gradient-persistent';
      readonly blendMode: BlendMode;
      readonly uniformOffset: number;
      readonly buffers: GpuMeshBuffers;
      readonly texBindGroup: GPUBindGroup;
    }
  | {
      readonly kind: 'gradient-transient';
      readonly blendMode: BlendMode;
      readonly uniformOffset: number;
      readonly vertexOffsetBytes: number;
      readonly indexOffsetBytes: number;
      readonly indexCount: number;
      readonly texBindGroup: GPUBindGroup;
    }
  | {
      readonly kind: 'image';
      readonly blendMode: BlendMode;
      readonly uniformOffset: number;
      readonly buffers: GpuMeshBuffers;
      readonly texBindGroup: GPUBindGroup;
    };

function writeMat4FromMat2D(
  out: Float32Array,
  base: number,
  m: Mat2D,
  widthPx: number,
  heightPx: number,
): void {
  const sx = 2 / Math.max(1, widthPx);
  const sy = -2 / Math.max(1, heightPx);
  out[base + 0] = m[0] * sx;
  out[base + 1] = m[1] * sy;
  out[base + 2] = 0;
  out[base + 3] = 0;

  out[base + 4] = m[2] * sx;
  out[base + 5] = m[3] * sy;
  out[base + 6] = 0;
  out[base + 7] = 0;

  out[base + 8] = 0;
  out[base + 9] = 0;
  out[base + 10] = 1;
  out[base + 11] = 0;

  out[base + 12] = m[4] * sx - 1;
  out[base + 13] = m[5] * sy + 1;
  out[base + 14] = 0;
  out[base + 15] = 1;
}

function writeHomography4x4(
  out: Float32Array,
  base: number,
  h: readonly number[] | null | undefined,
): void {
  if (!h || h.length < 9) {
    out[base + 0] = 1;
    out[base + 1] = 0;
    out[base + 2] = 0;
    out[base + 3] = 0;
    out[base + 4] = 0;
    out[base + 5] = 1;
    out[base + 6] = 0;
    out[base + 7] = 0;
    out[base + 8] = 0;
    out[base + 9] = 0;
    out[base + 10] = 1;
    out[base + 11] = 0;
    out[base + 12] = 0;
    out[base + 13] = 0;
    out[base + 14] = 0;
    out[base + 15] = 1;
    return;
  }
  out[base + 0] = h[0];
  out[base + 1] = h[3];
  out[base + 2] = h[6];
  out[base + 3] = 0;

  out[base + 4] = h[1];
  out[base + 5] = h[4];
  out[base + 6] = h[7];
  out[base + 7] = 0;

  out[base + 8] = h[2];
  out[base + 9] = h[5];
  out[base + 10] = h[8];
  out[base + 11] = 0;

  out[base + 12] = 0;
  out[base + 13] = 0;
  out[base + 14] = 0;
  out[base + 15] = 1;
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
 * Primary WGSL WebGPU `RenderBackend` with 4x MSAA, dynamic-offset uniform pool,
 * texture/LUT/mask caching, `WeakMap`-cached persistent vector buffers, and zero-leak
 * transient staging buffers for overlays/ephemeral strokes.
 */
export class WebGPUBackend implements RenderBackend {
  readonly kind = 'webgpu';

  private readonly options: WebGPUBackendOptions;
  private ctxState: WebGPUContextState | null = null;
  private pipelines: WebGPUPipelineBundle | null = null;
  private textures: WebGPUTextureCache | null = null;
  private vectors: WebGPUVectorBufferCache | null = null;
  private assets: AssetStore | null = null;
  private registry: NodeTypeRegistry | null = null;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;

  private msaaTexture: GPUTexture | null = null;
  private msaaWidth = 0;
  private msaaHeight = 0;
  private overlayTargets: WebGPUOverlayTargets | null = null;

  private uniformCapacity = INITIAL_UNIFORM_SLOTS;
  private uniformScratch = new Float32Array(INITIAL_UNIFORM_SLOTS * UNIFORM_SLOT_FLOATS);
  private uniformBuffer: GPUBuffer | null = null;
  private uniformBindGroup: GPUBindGroup | null = null;

  private readonly lostListeners = new Set<(reason: string) => void>();
  private readonly rectStrokeCache = new Map<string, TessellatedMesh>();
  private readonly nodeAssetMap = new Map<string, readonly AssetId[]>();
  private readonly drawQueue: DrawCommand[] = [];
  private intentionalDestroy = false;
  private disposed = false;

  constructor(options: WebGPUBackendOptions = {}) {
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
    this.intentionalDestroy = false;
    this.canvas = canvas;
    this.assets = assets;
    this.registry = registry;

    const ctxState = await initWebGPUContext(canvas, {
      sampleCount: this.options.sampleCount ?? 4,
      powerPreference: this.options.powerPreference,
      onLost: (reason) => {
        if (this.disposed || this.intentionalDestroy) return;
        this.cleanupGpuResources(false);
        for (const cb of this.lostListeners) {
          cb(reason);
        }
      },
    });

    this.ctxState = ctxState;
    this.pipelines = createWebGPUPipelines(
      ctxState.device,
      ctxState.format,
      ctxState.sampleCount,
    );
    this.textures = new WebGPUTextureCache(ctxState.device, {
      maxImageTextureBytes: this.options.maxImageTextureBytes,
    });
    this.vectors = new WebGPUVectorBufferCache(ctxState.device);
    this.allocateUniformBuffer(this.uniformCapacity);
  }

  private allocateUniformBuffer(slots: number): void {
    if (!this.ctxState || !this.pipelines) return;
    this.uniformBuffer?.destroy();
    this.uniformCapacity = slots;
    if (this.uniformScratch.length < slots * UNIFORM_SLOT_FLOATS) {
      this.uniformScratch = new Float32Array(slots * UNIFORM_SLOT_FLOATS);
    }
    this.uniformBuffer = this.ctxState.device.createBuffer({
      size: slots * UNIFORM_SLOT_BYTES,
      usage: BUF_UNIFORM | BUF_COPY_DST,
    });
    this.uniformBindGroup = this.ctxState.device.createBindGroup({
      layout: this.pipelines.uniformBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this.uniformBuffer,
            offset: 0,
            size: UNIFORM_SLOT_BYTES,
          },
        },
      ],
    });
  }

  private ensureUniformSlot(slotIndex: number): number {
    if (slotIndex >= this.uniformCapacity) {
      const nextCap = Math.max(this.uniformCapacity * 2, slotIndex + 64);
      const nextScratch = new Float32Array(nextCap * UNIFORM_SLOT_FLOATS);
      nextScratch.set(this.uniformScratch);
      this.uniformScratch = nextScratch;
      this.allocateUniformBuffer(nextCap);
    }
    return slotIndex * UNIFORM_SLOT_FLOATS;
  }

  private ensureMsaaTexture(width: number, height: number): GPUTextureView | null {
    if (!this.ctxState || this.ctxState.sampleCount === 1) return null;
    if (this.msaaTexture && this.msaaWidth === width && this.msaaHeight === height) {
      return this.msaaTexture.createView();
    }
    this.msaaTexture?.destroy();
    this.msaaWidth = width;
    this.msaaHeight = height;
    this.msaaTexture = this.ctxState.device.createTexture({
      size: { width, height },
      sampleCount: this.ctxState.sampleCount,
      format: this.ctxState.format,
      usage: TEX_RENDER_ATTACHMENT,
    });
    return this.msaaTexture.createView();
  }

  private destroyOverlayTargets(): void {
    if (!this.overlayTargets) return;
    this.overlayTargets.sceneA.destroy();
    this.overlayTargets.sceneB.destroy();
    this.overlayTargets.overlaySrc.destroy();
    this.overlayTargets = null;
  }

  private ensureOverlayTargets(width: number, height: number): WebGPUOverlayTargets {
    if (
      this.overlayTargets &&
      this.overlayTargets.width === width &&
      this.overlayTargets.height === height
    ) {
      return this.overlayTargets;
    }
    this.destroyOverlayTargets();
    const device = this.ctxState!.device;
    const format = this.ctxState!.format;
    const pipelines = this.pipelines!;
    const makeTex = () =>
      device.createTexture({
        size: { width, height },
        sampleCount: 1,
        format,
        usage: TEX_RENDER_ATTACHMENT | TEX_BINDING,
      });
    const sceneA = makeTex();
    const sceneB = makeTex();
    const overlaySrc = makeTex();
    const viewA = sceneA.createView();
    const viewB = sceneB.createView();
    const viewSrc = overlaySrc.createView();

    const compositeAWithSrc = device.createBindGroup({
      layout: pipelines.overlayCompositeBindGroupLayout,
      entries: [
        { binding: 0, resource: pipelines.sampler },
        { binding: 1, resource: viewA },
        { binding: 2, resource: viewSrc },
      ],
    });
    const compositeBWithSrc = device.createBindGroup({
      layout: pipelines.overlayCompositeBindGroupLayout,
      entries: [
        { binding: 0, resource: pipelines.sampler },
        { binding: 1, resource: viewB },
        { binding: 2, resource: viewSrc },
      ],
    });
    const blitA = device.createBindGroup({
      layout: pipelines.blitBindGroupLayout,
      entries: [
        { binding: 0, resource: pipelines.sampler },
        { binding: 1, resource: viewA },
      ],
    });
    const blitB = device.createBindGroup({
      layout: pipelines.blitBindGroupLayout,
      entries: [
        { binding: 0, resource: pipelines.sampler },
        { binding: 1, resource: viewB },
      ],
    });

    this.overlayTargets = {
      width,
      height,
      sceneA,
      sceneB,
      overlaySrc,
      viewA,
      viewB,
      viewSrc,
      compositeAWithSrc,
      compositeBWithSrc,
      blitA,
      blitB,
    };
    return this.overlayTargets;
  }

  renderFrame(frame: RenderFrame): void {
    if (
      this.disposed ||
      !this.ctxState ||
      !this.pipelines ||
      !this.textures ||
      !this.vectors ||
      !this.assets ||
      !this.registry ||
      !this.canvas
    ) {
      return;
    }

    const pixelW = Math.max(1, Math.round(frame.width * frame.dpr));
    const pixelH = Math.max(1, Math.round(frame.height * frame.dpr));
    if (this.canvas.width !== pixelW) this.canvas.width = pixelW;
    if (this.canvas.height !== pixelH) this.canvas.height = pixelH;

    const screenMat: Mat2D = [
      frame.viewport.zoom * frame.dpr,
      0,
      0,
      frame.viewport.zoom * frame.dpr,
      frame.viewport.panX * frame.dpr,
      frame.viewport.panY * frame.dpr,
    ];
    const screenSpaceMat: Mat2D = [frame.dpr, 0, 0, frame.dpr, 0, 0];

    this.drawQueue.length = 0;
    this.vectors.beginTransientFrame();
    this.textures.beginFrame();
    this.nodeAssetMap.clear();
    let slot = 0;

    const writeSolidUniform = (
      mat: Mat2D,
      colorStr: string | null | undefined,
      opacity: number,
    ): number | null => {
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return null;
      const currentSlot = slot++;
      const base = this.ensureUniformSlot(currentSlot);
      writeMat4FromMat2D(this.uniformScratch, base, mat, pixelW, pixelH);
      const rgba = colorToPremultipliedFloat4(parsed, opacity);
      this.uniformScratch[base + 16] = rgba[0];
      this.uniformScratch[base + 17] = rgba[1];
      this.uniformScratch[base + 18] = rgba[2];
      this.uniformScratch[base + 19] = rgba[3];
      return currentSlot * UNIFORM_SLOT_BYTES;
    };

    const pushPersistentSolid = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const buffers = this.vectors!.getMeshBuffers(mesh);
      if (!buffers) return;
      const uniformOffset = writeSolidUniform(mat, colorStr, opacity);
      if (uniformOffset === null) return;
      this.drawQueue.push({
        kind: 'solid-persistent',
        blendMode,
        uniformOffset,
        buffers,
      });
    };

    const pushTransientSolid = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return;
      const slice = this.vectors!.pushTransientMesh(mesh);
      if (!slice) return;
      const uniformOffset = writeSolidUniform(mat, colorStr, opacity)!;
      this.drawQueue.push({
        kind: 'solid-transient',
        blendMode,
        uniformOffset,
        vertexOffsetBytes: slice.vertexOffsetBytes,
        indexOffsetBytes: slice.indexOffsetBytes,
        indexCount: slice.indexCount,
      });
    };

    const writeGradientUniform = (
      mat: Mat2D,
      paint: Exclude<Paint, { kind: 'solid' }>,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
    ): { readonly uniformOffset: number; readonly texBindGroup: GPUBindGroup } | null => {
      const effOpacity = Math.min(1, Math.max(0, opacity * (paint.opacity ?? 1)));
      if (paint.stops.length === 0 || effOpacity <= 0) return null;
      const currentSlot = slot++;
      const base = this.ensureUniformSlot(currentSlot);
      writeMat4FromMat2D(this.uniformScratch, base, mat, pixelW, pixelH);
      if (paint.kind === 'linear-gradient') {
        this.uniformScratch[base + 16] = paint.x0 * boxWidth;
        this.uniformScratch[base + 17] = paint.y0 * boxHeight;
        this.uniformScratch[base + 18] = paint.x1 * boxWidth;
        this.uniformScratch[base + 19] = paint.y1 * boxHeight;
        this.uniformScratch[base + 20] = 0;
      } else {
        this.uniformScratch[base + 16] = paint.cx * boxWidth;
        this.uniformScratch[base + 17] = paint.cy * boxHeight;
        this.uniformScratch[base + 18] = Math.max(0, paint.r) * Math.max(boxWidth, boxHeight);
        this.uniformScratch[base + 19] = 0;
        this.uniformScratch[base + 20] = 1;
      }
      this.uniformScratch[base + 21] = effOpacity;
      this.uniformScratch[base + 22] = 0;
      this.uniformScratch[base + 23] = 0;
      const texBindGroup = this.textures!.getGradientBindGroup(
        this.pipelines!.gradientTexBindGroupLayout,
        this.pipelines!.sampler,
        paint.stops,
      );
      return { uniformOffset: currentSlot * UNIFORM_SLOT_BYTES, texBindGroup };
    };

    const pushPersistentPaint = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      paint: Paint,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      if (paint.kind === 'solid') {
        pushPersistentSolid(
          mat,
          mesh,
          paint.color,
          opacity * (paint.opacity ?? 1),
          blendMode,
        );
        return;
      }
      const buffers = this.vectors!.getMeshBuffers(mesh);
      if (!buffers) return;
      const grad = writeGradientUniform(mat, paint, boxWidth, boxHeight, opacity);
      if (!grad) return;
      this.drawQueue.push({
        kind: 'gradient-persistent',
        blendMode,
        uniformOffset: grad.uniformOffset,
        buffers,
        texBindGroup: grad.texBindGroup,
      });
    };

    const pushTransientPaint = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      paint: Paint,
      boxWidth: number,
      boxHeight: number,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      if (paint.kind === 'solid') {
        pushTransientSolid(
          mat,
          mesh,
          paint.color,
          opacity * (paint.opacity ?? 1),
          blendMode,
        );
        return;
      }
      if (paint.stops.length === 0 || opacity <= 0) return;
      const slice = this.vectors!.pushTransientMesh(mesh);
      if (!slice) return;
      const grad = writeGradientUniform(mat, paint, boxWidth, boxHeight, opacity);
      if (!grad) return;
      this.drawQueue.push({
        kind: 'gradient-transient',
        blendMode,
        uniformOffset: grad.uniformOffset,
        vertexOffsetBytes: slice.vertexOffsetBytes,
        indexOffsetBytes: slice.indexOffsetBytes,
        indexCount: slice.indexCount,
        texBindGroup: grad.texBindGroup,
      });
    };

    const pushUnitQuadFill = (
      mat: Mat2D,
      colorStr: string | null | undefined,
      opacity: number,
    ): void => {
      const uniformOffset = writeSolidUniform(mat, colorStr, opacity);
      if (uniformOffset === null) return;
      this.drawQueue.push({
        kind: 'solid-persistent',
        blendMode: 'normal',
        uniformOffset,
        buffers: {
          vertexBuffer: this.vectors!.unitQuadVertexBuffer,
          indexBuffer: this.vectors!.unitQuadIndexBuffer,
          indexCount: 6,
        },
      });
    };

    const pushImageQuad = (opts: {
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

      const texBindGroup = opts.bitmap
        ? this.textures!.getBitmapBindGroup(
            this.pipelines!.imageTexBindGroupLayout,
            this.pipelines!.sampler,
            opts.bitmap,
          )
        : opts.assetId
          ? this.textures!.getImageBindGroup(
              this.pipelines!.imageTexBindGroupLayout,
              this.pipelines!.sampler,
              this.assets!,
              opts.assetId,
              opts.mask,
              opts.filters,
              targetW,
              targetH,
              opts.rect.width,
              opts.rect.height,
            )
          : null;
      if (!texBindGroup) return;

      const quadMat = multiplyMat2D(opts.worldMat, [
        opts.rect.width,
        0,
        0,
        opts.rect.height,
        opts.rect.x,
        opts.rect.y,
      ]);
      const base = this.ensureUniformSlot(slot);
      writeMat4FromMat2D(this.uniformScratch, base, quadMat, pixelW, pixelH);
      writeHomography4x4(this.uniformScratch, base + 16, opts.homography);
      this.uniformScratch[base + 32] = opts.crop.x;
      this.uniformScratch[base + 33] = opts.crop.y;
      this.uniformScratch[base + 34] = opts.crop.width;
      this.uniformScratch[base + 35] = opts.crop.height;

      const bg = parseColor(opts.backgroundColor);
      if (bg) {
        const bgF = colorToPremultipliedFloat4(bg, 1);
        this.uniformScratch[base + 36] = bgF[0];
        this.uniformScratch[base + 37] = bgF[1];
        this.uniformScratch[base + 38] = bgF[2];
        this.uniformScratch[base + 39] = bgF[3];
      } else {
        this.uniformScratch[base + 36] = 0;
        this.uniformScratch[base + 37] = 0;
        this.uniformScratch[base + 38] = 0;
        this.uniformScratch[base + 39] = 0;
      }

      this.uniformScratch[base + 40] = opts.opacity;
      this.uniformScratch[base + 41] = opts.mask?.inverted ? 1 : 0;
      this.uniformScratch[base + 42] = bg ? 1 : 0;
      this.uniformScratch[base + 43] = opts.homography ? 1 : 0;

      const { saturation } = extractColorAdjustParams(opts.filters);
      this.uniformScratch[base + 44] = saturation;
      this.uniformScratch[base + 45] = 0;
      this.uniformScratch[base + 46] = 0;
      this.uniformScratch[base + 47] = 0;

      this.drawQueue.push({
        kind: 'image',
        blendMode: opts.blendMode,
        uniformOffset: slot * UNIFORM_SLOT_BYTES,
        buffers: {
          vertexBuffer: this.vectors!.unitQuadVertexBuffer,
          indexBuffer: this.vectors!.unitQuadIndexBuffer,
          indexCount: 6,
        },
        texBindGroup,
      });
      slot++;
    };

    const enqueueOverlay = (ov: OverlayPrimitive): void => {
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
          if (cr <= 1e-5) {
            pushUnitQuadFill(
              multiplyMat2D(rectMat, [width, 0, 0, height, 0, 0]),
              ov.fill,
              1,
            );
          } else {
            const fillMesh = tessellateFill(buildOverlayRectContours(localRect, cr), 'nonzero');
            pushTransientSolid(rectMat, fillMesh, ov.fill, 1, 'normal');
          }
        }
        if (ov.stroke) {
          const strokeMesh =
            !ov.dash && cr <= 1e-5
              ? this.getCachedRectStrokeMesh(width, height, strokeW)
              : tessellateStroke(buildOverlayRectContours(localRect, cr), true, {
                  width: strokeW,
                  dashArray: ov.dash,
                });
          if (!ov.dash && cr <= 1e-5) {
            pushPersistentSolid(rectMat, strokeMesh, ov.stroke, 1, 'normal');
          } else {
            pushTransientSolid(rectMat, strokeMesh, ov.stroke, 1, 'normal');
          }
        }
        return;
      }

      if (ov.kind === 'line') {
        const strokeMesh = tessellateStroke(
          [[{ x: ov.x1, y: ov.y1 }, { x: ov.x2, y: ov.y2 }]],
          false,
          { width: strokeW, dashArray: ov.dash },
        );
        pushTransientSolid(baseMat, strokeMesh, ov.stroke, 1, 'normal');
        return;
      }

      if (ov.kind === 'polyline') {
        const strokeMesh = tessellateStroke([ov.points], ov.closed ?? false, {
          width: strokeW,
          dashArray: ov.dash,
        });
        pushTransientSolid(baseMat, strokeMesh, ov.stroke, 1, 'normal');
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
          pushTransientSolid(baseMat, tessellateFill([ring], 'nonzero'), ov.fill, 1, 'normal');
        }
        if (ov.stroke) {
          pushTransientSolid(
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
        pushImageQuad({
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
        pushImageQuad({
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
        pushTransientSolid(
          baseMat,
          tessellateFill(contours, ov.fillRule ?? 'nonzero'),
          ov.fill,
          1,
          'normal',
        );
      }
      if (ov.stroke) {
        pushTransientSolid(
          baseMat,
          tessellateStroke(contours, ov.closed ?? false, { width: strokeW }),
          ov.stroke,
          1,
          'normal',
        );
      }
    };

    const enqueueNode = (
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
          enqueueNode(child, worldMat, opacity);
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
          pushImageQuad({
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
        pushImageQuad({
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
          const border = this.getCachedRectStrokeMesh(
            img.width,
            img.height,
            img.stroke.width,
          );
          pushPersistentSolid(
            worldMat,
            border,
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
          pushPersistentPaint(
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
          pushPersistentSolid(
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
          pushImageQuad({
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
            pushImageQuad({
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
              pushPersistentPaint(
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
                pushTransientSolid(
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
              pushTransientPaint(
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
              pushTransientSolid(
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
      enqueueOverlay(ov);
    }
    for (const node of frame.visibleNodes) {
      enqueueNode(node, screenMat, 1);
    }
    for (const ov of frame.overlaysAfter) {
      enqueueOverlay(ov);
    }
    if (frame.marqueeRect) {
      const mr = frame.marqueeRect;
      const strokeW = 1.5 / frame.viewport.zoom;
      pushUnitQuadFill(
        multiplyMat2D(screenMat, [mr.width, 0, 0, mr.height, mr.x, mr.y]),
        'rgba(37, 99, 235, 0.12)',
        1,
      );
      pushPersistentSolid(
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
      pushPersistentSolid(
        boxMat,
        this.getCachedRectStrokeMesh(width, height, strokeW),
        '#2563eb',
        1,
        'normal',
      );

      if (sel.showHandles !== false) {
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
          pushUnitQuadFill(
            multiplyMat2D(boxMat, [handleSize, 0, 0, handleSize, hx, hy]),
            '#ffffff',
            1,
          );
          pushPersistentSolid(
            multiplyMat2D(boxMat, [1, 0, 0, 1, hx, hy]),
            handleMesh,
            '#2563eb',
            1,
            'normal',
          );
        }
      }
    }

    if (slot > 0 && this.uniformBuffer) {
      this.ctxState.device.queue.writeBuffer(
        this.uniformBuffer,
        0,
        this.uniformScratch.buffer,
        this.uniformScratch.byteOffset,
        slot * UNIFORM_SLOT_BYTES,
      );
    }

    const transient = this.vectors.flushTransientBuffers();
    const swapView = this.ctxState.context.getCurrentTexture().createView();
    const msaaView = this.ensureMsaaTexture(pixelW, pixelH);
    const [cr, cg, cb, ca] = resolveClearColorRgba(
      frame.clearColor !== undefined ? frame.clearColor : this.options.clearColor,
    );
    const clearValue: GPUColorDict = { r: cr, g: cg, b: cb, a: ca };
    const transparentClear: GPUColorDict = { r: 0, g: 0, b: 0, a: 0 };

    const makeAttachment = (
      targetView: GPUTextureView,
      clear: GPUColorDict,
    ): GPURenderPassColorAttachment =>
      msaaView
        ? {
            view: msaaView,
            resolveTarget: targetView,
            loadOp: 'clear',
            storeOp: 'discard',
            clearValue: clear,
          }
        : {
            view: targetView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: clear,
          };

    const encodeDraw = (
      pass: GPURenderPassEncoder,
      cmd: DrawCommand,
      overrideBlend?: BlendMode,
    ): void => {
      const mode = overrideBlend ?? cmd.blendMode;
      if (cmd.kind === 'solid-persistent') {
        pass.setPipeline(this.pipelines!.solidPipelines[mode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setVertexBuffer(0, cmd.buffers.vertexBuffer);
        pass.setIndexBuffer(cmd.buffers.indexBuffer, 'uint32');
        pass.drawIndexed(cmd.buffers.indexCount);
      } else if (cmd.kind === 'solid-transient') {
        if (!transient.vertexBuffer || !transient.indexBuffer) return;
        pass.setPipeline(this.pipelines!.solidPipelines[mode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setVertexBuffer(0, transient.vertexBuffer, cmd.vertexOffsetBytes);
        pass.setIndexBuffer(transient.indexBuffer, 'uint32', cmd.indexOffsetBytes);
        pass.drawIndexed(cmd.indexCount);
      } else if (cmd.kind === 'gradient-persistent') {
        pass.setPipeline(this.pipelines!.gradientPipelines[mode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setBindGroup(1, cmd.texBindGroup);
        pass.setVertexBuffer(0, cmd.buffers.vertexBuffer);
        pass.setIndexBuffer(cmd.buffers.indexBuffer, 'uint32');
        pass.drawIndexed(cmd.buffers.indexCount);
      } else if (cmd.kind === 'gradient-transient') {
        if (!transient.vertexBuffer || !transient.indexBuffer) return;
        pass.setPipeline(this.pipelines!.gradientPipelines[mode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setBindGroup(1, cmd.texBindGroup);
        pass.setVertexBuffer(0, transient.vertexBuffer, cmd.vertexOffsetBytes);
        pass.setIndexBuffer(transient.indexBuffer, 'uint32', cmd.indexOffsetBytes);
        pass.drawIndexed(cmd.indexCount);
      } else {
        pass.setPipeline(this.pipelines!.imagePipelines[mode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setBindGroup(1, cmd.texBindGroup);
        pass.setVertexBuffer(0, cmd.buffers.vertexBuffer);
        pass.setIndexBuffer(cmd.buffers.indexBuffer, 'uint32');
        pass.drawIndexed(cmd.buffers.indexCount);
      }
    };

    const drawFullscreenQuad = (pass: GPURenderPassEncoder): void => {
      pass.setVertexBuffer(0, this.vectors!.unitQuadVertexBuffer);
      pass.setIndexBuffer(this.vectors!.unitQuadIndexBuffer, 'uint32');
      pass.drawIndexed(6);
    };

    const firstOverlayIdx = this.drawQueue.findIndex((c) => c.blendMode === 'overlay');
    const encoder = this.ctxState.device.createCommandEncoder();

    if (firstOverlayIdx === -1) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [makeAttachment(swapView, clearValue)],
      });
      for (const cmd of this.drawQueue) {
        encodeDraw(pass, cmd);
      }
      pass.end();
    } else {
      const targets = this.ensureOverlayTargets(pixelW, pixelH);
      let useAAsCurrent = true;

      // Render backdrop commands before first overlay into sceneA
      const pass0 = encoder.beginRenderPass({
        colorAttachments: [makeAttachment(targets.viewA, clearValue)],
      });
      for (let i = 0; i < firstOverlayIdx; i++) {
        encodeDraw(pass0, this.drawQueue[i]);
      }
      pass0.end();

      let idx = firstOverlayIdx;
      while (idx < this.drawQueue.length) {
        const cmd = this.drawQueue[idx];
        if (cmd.blendMode === 'overlay') {
          // 1. Render foreground overlay node isolated onto transparent overlaySrc
          const srcPass = encoder.beginRenderPass({
            colorAttachments: [makeAttachment(targets.viewSrc, transparentClear)],
          });
          encodeDraw(srcPass, cmd, 'normal');
          srcPass.end();

          // 2. Programmable W3C 'overlay' composite against current scene
          const isLast = idx === this.drawQueue.length - 1;
          const destView = isLast
            ? swapView
            : useAAsCurrent
              ? targets.viewB
              : targets.viewA;
          const compPass = encoder.beginRenderPass({
            colorAttachments: [makeAttachment(destView, transparentClear)],
          });
          compPass.setPipeline(this.pipelines.overlayCompositePipeline);
          compPass.setBindGroup(
            0,
            useAAsCurrent ? targets.compositeAWithSrc : targets.compositeBWithSrc,
          );
          drawFullscreenQuad(compPass);
          compPass.end();

          if (!isLast) {
            useAAsCurrent = !useAAsCurrent;
          }
          idx++;
        } else {
          // Contiguous non-overlay commands after an overlay layer
          let endIdx = idx + 1;
          while (endIdx < this.drawQueue.length && this.drawQueue[endIdx].blendMode !== 'overlay') {
            endIdx++;
          }
          const isFinalSegment = endIdx === this.drawQueue.length;
          const destView = isFinalSegment
            ? swapView
            : useAAsCurrent
              ? targets.viewB
              : targets.viewA;
          const contPass = encoder.beginRenderPass({
            colorAttachments: [makeAttachment(destView, transparentClear)],
          });
          contPass.setPipeline(this.pipelines.blitPipeline);
          contPass.setBindGroup(0, useAAsCurrent ? targets.blitA : targets.blitB);
          drawFullscreenQuad(contPass);
          for (let j = idx; j < endIdx; j++) {
            encodeDraw(contPass, this.drawQueue[j]);
          }
          contPass.end();

          if (!isFinalSegment) {
            useAAsCurrent = !useAAsCurrent;
          }
          idx = endIdx;
        }
      }
    }

    this.ctxState.device.queue.submit([encoder.finish()]);
    this.textures.endFrame();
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
    const assetIds = this.nodeAssetMap.get(nodeId);
    if (assetIds) {
      for (const aid of assetIds) {
        this.textures?.invalidateAsset(aid);
      }
    }
    this.textures?.invalidateAsset(nodeId);
  }

  private cleanupGpuResources(destroyDevice: boolean): void {
    this.drawQueue.length = 0;
    this.nodeAssetMap.clear();
    this.destroyOverlayTargets();
    this.msaaTexture?.destroy();
    this.msaaTexture = null;
    this.uniformBuffer?.destroy();
    this.uniformBuffer = null;
    this.uniformBindGroup = null;
    this.textures?.dispose();
    this.textures = null;
    this.vectors?.dispose();
    this.vectors = null;
    if (destroyDevice) {
      this.ctxState?.device.destroy();
    }
    this.ctxState = null;
    this.pipelines = null;
    this.canvas = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.intentionalDestroy = true;
    this.cleanupGpuResources(true);
  }
}

/** Create a primary WebGPU `RenderBackend`. */
export function createWebGPUBackend(
  options: WebGPUBackendOptions = {},
): WebGPUBackend {
  return new WebGPUBackend(options);
}
