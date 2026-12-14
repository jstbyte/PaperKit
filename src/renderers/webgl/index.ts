import type { AssetId, AssetStore } from '../../core/assets/asset-store.ts';
import type { NodeTypeRegistry } from '../../core/document/node-registry.ts';
import type {
  BlendMode,
  FilterEffect,
  GroupNode,
  ImageNode,
  PathNode,
  SceneNode,
  ShapeNode,
} from '../../core/document/types.ts';
import {
  buildFilterLut,
  extractColorAdjustParams,
} from '../../core/render/lut.ts';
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
import { initWebGLContext, type WebGLContextState } from './context.ts';
import {
  applyWebGLBlendMode,
  createWebGLPrograms,
  type WebGLProgramBundle,
} from './pipeline.ts';

/** Options for `createWebGLBackend`. */
export interface WebGLBackendOptions {
  readonly antialias?: boolean;
}

interface GlMeshBuffers {
  readonly vbo: WebGLBuffer;
  readonly ibo: WebGLBuffer;
  readonly indexCount: number;
}

interface GlTexEntry {
  readonly texture: WebGLTexture;
  readonly revision: number;
}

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

  private readonly meshCache = new WeakMap<TessellatedMesh, GlMeshBuffers>();
  private readonly trackedMeshes: GlMeshBuffers[] = [];
  private readonly overlayMeshCache = new WeakMap<
    OverlayPrimitive,
    { readonly fill?: TessellatedMesh; readonly stroke?: TessellatedMesh }
  >();
  private readonly rectStrokeCache = new Map<string, TessellatedMesh>();

  private readonly imageTextures = new Map<AssetId, GlTexEntry>();
  private readonly maskTextures = new Map<AssetId, GlTexEntry>();
  private readonly lutTextures = new WeakMap<readonly FilterEffect[], WebGLTexture>();
  private readonly trackedLuts: WebGLTexture[] = [];

  private quadVbo: WebGLBuffer | null = null;
  private quadIbo: WebGLBuffer | null = null;
  private defaultMaskTex: WebGLTexture | null = null;
  private identityLutTex: WebGLTexture | null = null;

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

  private getImageTexture(assetId: AssetId): WebGLTexture | null {
    const asset = this.assets?.getImage(assetId);
    if (!asset || !this.ctxState) return null;
    const gl = this.ctxState.gl;

    const cached = this.imageTextures.get(assetId);
    if (cached && cached.revision === asset.revision) {
      return cached.texture;
    }
    if (cached) gl.deleteTexture(cached.texture);

    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const bmp = asset.bitmap as unknown as {
      data?: Uint8Array | Uint8ClampedArray;
    };
    if (bmp.data && bmp.data.length >= asset.width * asset.height * 4) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        asset.width,
        asset.height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        bmp.data instanceof Uint8Array ? bmp.data : new Uint8Array(bmp.data),
      );
    } else if (
      typeof ImageBitmap !== 'undefined' &&
      asset.bitmap instanceof ImageBitmap
    ) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        asset.bitmap as unknown as TexImageSource,
      );
    }

    this.imageTextures.set(assetId, { texture: tex, revision: asset.revision });
    return tex;
  }

  private getMaskTexture(maskId: AssetId | null): WebGLTexture {
    if (!maskId || !this.ctxState) return this.defaultMaskTex!;
    const asset = this.assets?.getMask(maskId);
    if (!asset) return this.defaultMaskTex!;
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
    const pixelW = Math.max(1, Math.round(frame.width * frame.dpr));
    const pixelH = Math.max(1, Math.round(frame.height * frame.dpr));
    if (this.canvas.width !== pixelW) this.canvas.width = pixelW;
    if (this.canvas.height !== pixelH) this.canvas.height = pixelH;

    gl.viewport(0, 0, pixelW, pixelH);
    gl.clearColor(0.94, 0.95, 0.96, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const screenMat: Mat2D = [
      frame.viewport.zoom * frame.dpr,
      0,
      0,
      frame.viewport.zoom * frame.dpr,
      frame.viewport.panX * frame.dpr,
      frame.viewport.panY * frame.dpr,
    ];
    const screenSpaceMat: Mat2D = [frame.dpr, 0, 0, frame.dpr, 0, 0];

    const drawSolid = (
      mat: Mat2D,
      buffers: GlMeshBuffers,
      colorStr: string | null | undefined,
      opacity: number,
      blendMode: BlendMode,
    ): void => {
      const parsed = parseColor(colorStr);
      if (!parsed || parsed.a === 0 || opacity <= 0) return;
      const solid = this.programs!.solid;
      applyWebGLBlendMode(gl, blendMode);
      gl.useProgram(solid.program);
      makeMat4FromMat2D(this.mvpScratch, mat, pixelW, pixelH);
      gl.uniformMatrix4fv(solid.uMvp, false, this.mvpScratch);
      const rgba = colorToPremultipliedFloat4(parsed, opacity);
      gl.uniform4f(solid.uColor, rgba[0], rgba[1], rgba[2], rgba[3]);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.vbo);
      gl.enableVertexAttribArray(solid.aPos);
      gl.vertexAttribPointer(solid.aPos, 2, gl.FLOAT, false, 8, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.ibo);
      gl.drawElements(gl.TRIANGLES, buffers.indexCount, gl.UNSIGNED_INT, 0);
    };

    const drawOverlay = (ov: OverlayPrimitive): void => {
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
        const bufs = this.getMeshBuffers(cached.fill);
        if (bufs) drawSolid(mat, bufs, ov.fill, 1, 'normal');
      }
      if (cached.stroke && ov.stroke) {
        const bufs = this.getMeshBuffers(cached.stroke);
        if (bufs) drawSolid(mat, bufs, ov.stroke, 1, 'normal');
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

      const worldMat = multiplyMat2D(parentMat, composeNodeMatrix(node));

      if (node.kind === 'group' && 'children' in node) {
        const group = node as GroupNode;
        for (const child of group.children) {
          drawNode(child, worldMat, opacity);
        }
        return;
      }

      if (node.kind === 'image') {
        const img = node as ImageNode;
        const imgTex = this.getImageTexture(img.assetId);
        if (imgTex && this.quadVbo && this.quadIbo) {
          const prog = this.programs!.image;
          applyWebGLBlendMode(gl, img.blendMode);
          gl.useProgram(prog.program);

          const quadMat = multiplyMat2D(worldMat, [img.width, 0, 0, img.height, 0, 0]);
          makeMat4FromMat2D(this.mvpScratch, quadMat, pixelW, pixelH);
          makeHomographyMat4(this.invHScratch, img.homography);

          gl.uniformMatrix4fv(prog.uMvp, false, this.mvpScratch);
          gl.uniformMatrix4fv(prog.uInvH, false, this.invHScratch);
          gl.uniform4f(prog.uCrop, img.crop.x, img.crop.y, img.crop.width, img.crop.height);

          const bg = parseColor(img.backgroundColor);
          if (bg) {
            const bgF = colorToPremultipliedFloat4(bg, 1);
            gl.uniform4f(prog.uBgColor, bgF[0], bgF[1], bgF[2], bgF[3]);
          } else {
            gl.uniform4f(prog.uBgColor, 0, 0, 0, 0);
          }

          gl.uniform4f(
            prog.uFlags,
            opacity,
            img.mask?.inverted ? 1 : 0,
            bg ? 1 : 0,
            img.homography ? 1 : 0,
          );
          const { saturation } = extractColorAdjustParams(img.filters);
          gl.uniform4f(prog.uColorParams, saturation, 0, 0, 0);

          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, imgTex);
          gl.uniform1i(prog.uImage, 0);

          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.getLutTexture(img.filters));
          gl.uniform1i(prog.uLut, 1);

          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, this.getMaskTexture(img.mask?.assetId ?? null));
          gl.uniform1i(prog.uMask, 2);

          gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
          gl.enableVertexAttribArray(prog.aPos);
          gl.vertexAttribPointer(prog.aPos, 2, gl.FLOAT, false, 8, 0);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIbo);
          gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0);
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
          const bufs = this.getMeshBuffers(border);
          if (bufs) {
            drawSolid(
              worldMat,
              bufs,
              img.stroke.color,
              opacity * (img.stroke.opacity ?? 1),
              img.blendMode,
            );
          }
        }
        return;
      }

      if (node.kind === 'path' || node.kind === 'shape') {
        const vectorNode = node as PathNode | ShapeNode;
        const mesh = getCachedNodeMesh(vectorNode);
        if (vectorNode.fill && mesh.fill.indices.length > 0) {
          const bufs = this.getMeshBuffers(mesh.fill);
          if (bufs) {
            drawSolid(
              worldMat,
              bufs,
              vectorNode.fill.color,
              opacity * (vectorNode.fill.opacity ?? 1),
              vectorNode.blendMode,
            );
          }
        }
        if (vectorNode.stroke && mesh.stroke.indices.length > 0) {
          const bufs = this.getMeshBuffers(mesh.stroke);
          if (bufs) {
            drawSolid(
              worldMat,
              bufs,
              vectorNode.stroke.color,
              opacity * (vectorNode.stroke.opacity ?? 1),
              vectorNode.blendMode,
            );
          }
        }
        return;
      }

      const primitives = this.registry!.get(node.kind)?.render?.(node);
      if (primitives) {
        for (const prim of primitives) {
          if (prim.kind === 'mesh' && prim.fill) {
            const bufs = this.getMeshBuffers(prim.mesh);
            if (bufs) {
              drawSolid(
                worldMat,
                bufs,
                prim.fill.color,
                opacity * (prim.opacity ?? 1) * (prim.fill.opacity ?? 1),
                prim.blendMode ?? node.blendMode,
              );
            }
          } else if (prim.kind === 'path') {
            const contours = flattenPathContours(prim.commands, 0.5).map((c) => c.points);
            if (prim.fill) {
              const bufs = this.getMeshBuffers(tessellateFill(contours, prim.fillRule));
              if (bufs) {
                drawSolid(
                  worldMat,
                  bufs,
                  prim.fill.color,
                  opacity * (prim.fill.opacity ?? 1),
                  node.blendMode,
                );
              }
            }
            if (prim.stroke && prim.stroke.width > 0) {
              const bufs = this.getMeshBuffers(
                tessellateStroke(contours, prim.closed, prim.stroke),
              );
              if (bufs) {
                drawSolid(
                  worldMat,
                  bufs,
                  prim.stroke.color,
                  opacity * (prim.stroke.opacity ?? 1),
                  node.blendMode,
                );
              }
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
      drawSolid(
        multiplyMat2D(screenMat, [mr.width, 0, 0, mr.height, mr.x, mr.y]),
        { vbo: this.quadVbo, ibo: this.quadIbo, indexCount: 6 },
        'rgba(37, 99, 235, 0.12)',
        1,
        'normal',
      );
      const bufs = this.getMeshBuffers(
        this.getCachedRectStrokeMesh(mr.width, mr.height, strokeW),
      );
      if (bufs) {
        drawSolid(
          multiplyMat2D(screenMat, [1, 0, 0, 1, mr.x, mr.y]),
          bufs,
          '#2563eb',
          1,
          'normal',
        );
      }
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
      const bufs = this.getMeshBuffers(
        this.getCachedRectStrokeMesh(width, height, strokeW),
      );
      if (bufs) drawSolid(boxMat, bufs, '#2563eb', 1, 'normal');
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
    if (this.rectStrokeCache.size > 256) {
      this.rectStrokeCache.clear();
    }
    this.rectStrokeCache.set(key, mesh);
    return mesh;
  }

  invalidateNode(nodeId: string): void {
    if (!this.ctxState) return;
    const gl = this.ctxState.gl;
    const img = this.imageTextures.get(nodeId);
    if (img) {
      gl.deleteTexture(img.texture);
      this.imageTextures.delete(nodeId);
    }
    const mask = this.maskTextures.get(nodeId);
    if (mask) {
      gl.deleteTexture(mask.texture);
      this.maskTextures.delete(nodeId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.ctxState?.gl;
    if (gl) {
      for (const m of this.trackedMeshes) {
        gl.deleteBuffer(m.vbo);
        gl.deleteBuffer(m.ibo);
      }
      if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
      if (this.quadIbo) gl.deleteBuffer(this.quadIbo);
      for (const e of this.imageTextures.values()) gl.deleteTexture(e.texture);
      for (const e of this.maskTextures.values()) gl.deleteTexture(e.texture);
      for (const t of this.trackedLuts) gl.deleteTexture(t);
      if (this.defaultMaskTex) gl.deleteTexture(this.defaultMaskTex);
      if (this.identityLutTex) gl.deleteTexture(this.identityLutTex);
      if (this.programs) {
        gl.deleteProgram(this.programs.solid.program);
        gl.deleteProgram(this.programs.image.program);
      }
    }
    this.trackedMeshes.length = 0;
    this.imageTextures.clear();
    this.maskTextures.clear();
    this.trackedLuts.length = 0;
    this.quadVbo = null;
    this.quadIbo = null;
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
