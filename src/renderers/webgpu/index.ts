import type { AssetStore } from '../../core/assets/asset-store.ts';
import type { NodeTypeRegistry } from '../../core/document/node-registry.ts';
import type {
  BlendMode,
  GroupNode,
  ImageNode,
  PathNode,
  SceneNode,
  ShapeNode,
} from '../../core/document/types.ts';
import { extractColorAdjustParams } from '../../core/render/lut.ts';
import type {
  OverlayPrimitive,
  RenderBackend,
  RenderFrame,
} from '../../core/render/types.ts';
import { colorToPremultipliedFloat4, parseColor } from '../../utils/color.ts';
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
}

const BUF_COPY_DST = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
const BUF_UNIFORM = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.UNIFORM : 0x0040;
const TEX_RENDER_ATTACHMENT =
  typeof GPUTextureUsage !== 'undefined' ? GPUTextureUsage.RENDER_ATTACHMENT : 0x10;

const UNIFORM_SLOT_BYTES = 256;
const UNIFORM_SLOT_FLOATS = 64;
const INITIAL_UNIFORM_SLOTS = 256;

interface DrawCommand {
  readonly kind: 'solid' | 'image';
  readonly blendMode: BlendMode;
  readonly uniformOffset: number;
  readonly buffers: GpuMeshBuffers;
  readonly texBindGroup?: GPUBindGroup;
}

function writeMat4FromMat2D(
  out: Float32Array,
  base: number,
  m: Mat2D,
  widthPx: number,
  heightPx: number,
): void {
  // Orthographic pixel -> WebGPU NDC (x: [-1, 1], y: [1, -1])
  const sx = 2 / Math.max(1, widthPx);
  const sy = -2 / Math.max(1, heightPx);
  // Column-major 4x4: P * M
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
  // Row-major 3x3 -> column-major 4x4 acting on vec4(u, v, 1, 1)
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

/**
 * Primary WGSL WebGPU `RenderBackend` with 4x MSAA, dynamic-offset uniform pool,
 * texture/LUT/mask caching, and `WeakMap`-cached vector geometry buffers.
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

  private uniformCapacity = INITIAL_UNIFORM_SLOTS;
  private uniformScratch = new Float32Array(INITIAL_UNIFORM_SLOTS * UNIFORM_SLOT_FLOATS);
  private uniformBuffer: GPUBuffer | null = null;
  private uniformBindGroup: GPUBindGroup | null = null;

  private readonly lostListeners = new Set<(reason: string) => void>();
  private readonly overlayMeshCache = new WeakMap<OverlayPrimitive, { readonly fill?: TessellatedMesh; readonly stroke?: TessellatedMesh }>();
  private readonly rectStrokeCache = new Map<string, TessellatedMesh>();
  private readonly drawQueue: DrawCommand[] = [];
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
    this.dispose();
    this.disposed = false;
    this.canvas = canvas;
    this.assets = assets;
    this.registry = registry;

    const ctxState = await initWebGPUContext(canvas, {
      sampleCount: this.options.sampleCount ?? 4,
      powerPreference: this.options.powerPreference,
      onLost: (reason) => {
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
    this.textures = new WebGPUTextureCache(ctxState.device);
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
    let slot = 0;

    const pushSolidDraw = (
      mat: Mat2D,
      mesh: TessellatedMesh,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return;
      const buffers = this.vectors!.getMeshBuffers(mesh);
      if (!buffers) return;
      const base = this.ensureUniformSlot(slot);
      writeMat4FromMat2D(this.uniformScratch, base, mat, pixelW, pixelH);
      const rgba = colorToPremultipliedFloat4(parsed, opacity);
      this.uniformScratch[base + 16] = rgba[0];
      this.uniformScratch[base + 17] = rgba[1];
      this.uniformScratch[base + 18] = rgba[2];
      this.uniformScratch[base + 19] = rgba[3];
      this.drawQueue.push({
        kind: 'solid',
        blendMode,
        uniformOffset: slot * UNIFORM_SLOT_BYTES,
        buffers,
      });
      slot++;
    };

    const enqueueOverlay = (ov: OverlayPrimitive): void => {
      const mat = ov.space === 'canvas' ? screenMat : screenSpaceMat;
      const strokeW = ov.strokeWidth ?? 1 / (ov.space === 'canvas' ? frame.viewport.zoom : 1);

      let cached = this.overlayMeshCache.get(ov);
      if (!cached) {
        if (ov.kind === 'rect') {
          const { x, y, width, height } = ov.rect;
          const ring = [
            { x, y },
            { x: x + width, y },
            { x: x + width, y: y + height },
            { x, y: y + height },
          ];
          cached = {
            fill: ov.fill ? tessellateFill([ring], 'nonzero') : undefined,
            stroke: ov.stroke
              ? tessellateStroke([ring], true, { width: strokeW, dashArray: ov.dash })
              : undefined,
          };
        } else if (ov.kind === 'line') {
          cached = {
            stroke: tessellateStroke(
              [[{ x: ov.x1, y: ov.y1 }, { x: ov.x2, y: ov.y2 }]],
              false,
              { width: strokeW, dashArray: ov.dash },
            ),
          };
        } else if (ov.kind === 'polyline') {
          cached = {
            stroke: tessellateStroke([ov.points], ov.closed ?? false, {
              width: strokeW,
              dashArray: ov.dash,
            }),
          };
        } else if (ov.kind === 'circle') {
          const steps = 24;
          const ring = [];
          for (let i = 0; i < steps; i++) {
            const a = (i / steps) * Math.PI * 2;
            ring.push({
              x: ov.cx + Math.cos(a) * ov.radius,
              y: ov.cy + Math.sin(a) * ov.radius,
            });
          }
          cached = {
            fill: ov.fill ? tessellateFill([ring], 'nonzero') : undefined,
            stroke: ov.stroke ? tessellateStroke([ring], true, { width: strokeW }) : undefined,
          };
        } else {
          const contours = flattenPathContours(ov.commands, 0.5).map((c) => c.points);
          cached = {
            fill: ov.fill ? tessellateFill(contours, 'nonzero') : undefined,
            stroke: ov.stroke
              ? tessellateStroke(contours, ov.closed ?? false, { width: strokeW })
              : undefined,
          };
        }
        this.overlayMeshCache.set(ov, cached);
      }

      if (cached.fill && 'fill' in ov && ov.fill) {
        pushSolidDraw(mat, cached.fill, ov.fill, 1, 'normal');
      }
      if (cached.stroke && ov.stroke) {
        pushSolidDraw(mat, cached.stroke, ov.stroke, 1, 'normal');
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

      const worldMat = multiplyMat2D(parentMat, composeNodeMatrix(node));

      if (node.kind === 'group' && 'children' in node) {
        const group = node as GroupNode;
        for (const child of group.children) {
          enqueueNode(child, worldMat, opacity);
        }
        return;
      }

      if (node.kind === 'image') {
        const img = node as ImageNode;
        const texBindGroup = this.textures!.getImageBindGroup(
          this.pipelines!.imageTexBindGroupLayout,
          this.pipelines!.sampler,
          this.assets!,
          img.assetId,
          img.mask?.assetId ?? null,
          img.filters,
        );
        if (texBindGroup) {
          const quadMat = multiplyMat2D(worldMat, [img.width, 0, 0, img.height, 0, 0]);
          const base = this.ensureUniformSlot(slot);
          writeMat4FromMat2D(this.uniformScratch, base, quadMat, pixelW, pixelH);
          writeHomography4x4(this.uniformScratch, base + 16, img.homography);
          this.uniformScratch[base + 32] = img.crop.x;
          this.uniformScratch[base + 33] = img.crop.y;
          this.uniformScratch[base + 34] = img.crop.width;
          this.uniformScratch[base + 35] = img.crop.height;

          const bg = parseColor(img.backgroundColor);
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

          this.uniformScratch[base + 40] = opacity;
          this.uniformScratch[base + 41] = img.mask?.inverted ? 1 : 0;
          this.uniformScratch[base + 42] = bg ? 1 : 0;
          this.uniformScratch[base + 43] = img.homography ? 1 : 0;

          const { saturation } = extractColorAdjustParams(img.filters);
          this.uniformScratch[base + 44] = saturation;
          this.uniformScratch[base + 45] = 0;
          this.uniformScratch[base + 46] = 0;
          this.uniformScratch[base + 47] = 0;

          this.drawQueue.push({
            kind: 'image',
            blendMode: img.blendMode,
            uniformOffset: slot * UNIFORM_SLOT_BYTES,
            buffers: {
              vertexBuffer: this.vectors!.unitQuadVertexBuffer,
              indexBuffer: this.vectors!.unitQuadIndexBuffer,
              indexCount: 6,
            },
            texBindGroup,
          });
          slot++;
        }

        if (img.stroke && img.stroke.width > 0) {
          const border = tessellateStroke(
            [
              [
                { x: 0, y: 0 },
                { x: img.width, y: 0 },
                { x: img.width, y: img.height },
                { x: 0, y: img.height },
              ],
            ],
            true,
            img.stroke,
          );
          pushSolidDraw(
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
          pushSolidDraw(
            worldMat,
            mesh.fill,
            vectorNode.fill.color,
            opacity * (vectorNode.fill.opacity ?? 1),
            vectorNode.blendMode,
          );
        }
        if (vectorNode.stroke && mesh.stroke.indices.length > 0) {
          pushSolidDraw(
            worldMat,
            mesh.stroke,
            vectorNode.stroke.color,
            opacity * (vectorNode.stroke.opacity ?? 1),
            vectorNode.blendMode,
          );
        }
        return;
      }

      const primitives = this.registry!.get(node.kind)?.render?.(node);
      if (primitives) {
        for (const prim of primitives) {
          if (prim.kind === 'mesh') {
            if (prim.fill) {
              pushSolidDraw(
                worldMat,
                prim.mesh,
                prim.fill.color,
                opacity * (prim.opacity ?? 1) * (prim.fill.opacity ?? 1),
                prim.blendMode ?? node.blendMode,
              );
            }
          } else if (prim.kind === 'path') {
            const contours = flattenPathContours(prim.commands, 0.5).map((c) => c.points);
            if (prim.fill) {
              const fillMesh = tessellateFill(contours, prim.fillRule);
              pushSolidDraw(
                worldMat,
                fillMesh,
                prim.fill.color,
                opacity * (prim.fill.opacity ?? 1),
                node.blendMode,
              );
            }
            if (prim.stroke && prim.stroke.width > 0) {
              const strokeMesh = tessellateStroke(contours, prim.closed, prim.stroke);
              pushSolidDraw(
                worldMat,
                strokeMesh,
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
      const fillMat = multiplyMat2D(screenMat, [mr.width, 0, 0, mr.height, mr.x, mr.y]);
      const fillParsed = parseColor('rgba(37, 99, 235, 0.12)');
      if (fillParsed) {
        const base = this.ensureUniformSlot(slot);
        writeMat4FromMat2D(this.uniformScratch, base, fillMat, pixelW, pixelH);
        const rgba = colorToPremultipliedFloat4(fillParsed, 1);
        this.uniformScratch[base + 16] = rgba[0];
        this.uniformScratch[base + 17] = rgba[1];
        this.uniformScratch[base + 18] = rgba[2];
        this.uniformScratch[base + 19] = rgba[3];
        this.drawQueue.push({
          kind: 'solid',
          blendMode: 'normal',
          uniformOffset: slot * UNIFORM_SLOT_BYTES,
          buffers: {
            vertexBuffer: this.vectors.unitQuadVertexBuffer,
            indexBuffer: this.vectors.unitQuadIndexBuffer,
            indexCount: 6,
          },
        });
        slot++;
      }
      const boxMesh = this.getCachedRectStrokeMesh(mr.width, mr.height, strokeW);
      pushSolidDraw(
        multiplyMat2D(screenMat, [1, 0, 0, 1, mr.x, mr.y]),
        boxMesh,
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
      const boxMesh = this.getCachedRectStrokeMesh(width, height, strokeW);
      pushSolidDraw(boxMat, boxMesh, '#2563eb', 1, 'normal');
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

    const swapView = this.ctxState.context.getCurrentTexture().createView();
    const msaaView = this.ensureMsaaTexture(pixelW, pixelH);

    const colorAttachment: GPURenderPassColorAttachment = msaaView
      ? {
          view: msaaView,
          resolveTarget: swapView,
          loadOp: 'clear',
          storeOp: 'discard',
          clearValue: { r: 0.94, g: 0.95, b: 0.96, a: 1 },
        }
      : {
          view: swapView,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.94, g: 0.95, b: 0.96, a: 1 },
        };

    const encoder = this.ctxState.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [colorAttachment] });

    for (const cmd of this.drawQueue) {
      if (cmd.kind === 'solid') {
        pass.setPipeline(this.pipelines.solidPipelines[cmd.blendMode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
      } else {
        pass.setPipeline(this.pipelines.imagePipelines[cmd.blendMode]);
        pass.setBindGroup(0, this.uniformBindGroup!, [cmd.uniformOffset]);
        pass.setBindGroup(1, cmd.texBindGroup!);
      }
      pass.setVertexBuffer(0, cmd.buffers.vertexBuffer);
      pass.setIndexBuffer(cmd.buffers.indexBuffer, 'uint32');
      pass.drawIndexed(cmd.buffers.indexCount);
    }

    pass.end();
    this.ctxState.device.queue.submit([encoder.finish()]);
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
    if (this.rectStrokeCache.size > 256) {
      this.rectStrokeCache.clear();
    }
    this.rectStrokeCache.set(key, mesh);
    return mesh;
  }

  invalidateNode(nodeId: string): void {
    this.textures?.invalidateAsset(nodeId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.drawQueue.length = 0;
    this.msaaTexture?.destroy();
    this.msaaTexture = null;
    this.uniformBuffer?.destroy();
    this.uniformBuffer = null;
    this.uniformBindGroup = null;
    this.textures?.dispose();
    this.textures = null;
    this.vectors?.dispose();
    this.vectors = null;
    this.ctxState?.device.destroy();
    this.ctxState = null;
    this.pipelines = null;
    this.canvas = null;
  }
}

/** Create a primary WebGPU `RenderBackend`. */
export function createWebGPUBackend(
  options: WebGPUBackendOptions = {},
): WebGPUBackend {
  return new WebGPUBackend(options);
}
