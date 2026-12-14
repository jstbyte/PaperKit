import type { TessellatedMesh } from '../../utils/tessellate.ts';

const BUF_COPY_DST = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
const BUF_INDEX = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.INDEX : 0x0010;
const BUF_VERTEX = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.VERTEX : 0x0020;

export interface GpuMeshBuffers {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
}

export interface TransientMeshSlice {
  readonly vertexOffsetBytes: number;
  readonly indexOffsetBytes: number;
  readonly indexCount: number;
}

function align4(byteLength: number): number {
  return Math.max(4, (byteLength + 3) & ~3);
}

/**
 * Create a mapped static GPU buffer and upload `data` before unmapping.
 */
export function createStaticGpuBuffer(
  device: GPUDevice,
  data: Float32Array | Uint32Array,
  usage: number,
): GPUBuffer {
  const byteLength = align4(data.byteLength);
  const buffer = device.createBuffer({
    size: byteLength,
    usage,
    mappedAtCreation: true,
  });
  const mapped = new Uint8Array(buffer.getMappedRange());
  mapped.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  buffer.unmap();
  return buffer;
}

/**
 * WeakMap-backed GPU vertex/index buffer cache keyed by immutable `TessellatedMesh`
 * identity, plus a zero-leak reusable transient buffer pair for per-frame overlays
 * and ephemeral strokes.
 */
export class WebGPUVectorBufferCache {
  private readonly device: GPUDevice;
  private readonly cache = new WeakMap<TessellatedMesh, GpuMeshBuffers>();
  private readonly tracked: GpuMeshBuffers[] = [];

  readonly unitQuadVertexBuffer: GPUBuffer;
  readonly unitQuadIndexBuffer: GPUBuffer;

  private transientVertexScratch = new Float32Array(4096);
  private transientIndexScratch = new Uint32Array(4096);
  private transientVertexCount = 0;
  private transientIndexCount = 0;
  private transientVertexBuffer: GPUBuffer | null = null;
  private transientIndexBuffer: GPUBuffer | null = null;
  private transientVertexCap = 0;
  private transientIndexCap = 0;

  constructor(device: GPUDevice) {
    this.device = device;
    this.unitQuadVertexBuffer = createStaticGpuBuffer(
      device,
      new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      BUF_VERTEX,
    );
    this.unitQuadIndexBuffer = createStaticGpuBuffer(
      device,
      new Uint32Array([0, 1, 2, 0, 2, 3]),
      BUF_INDEX,
    );
  }

  /** Retrieve or upload persistent GPU buffers for `mesh`. */
  getMeshBuffers(mesh: TessellatedMesh): GpuMeshBuffers | null {
    if (mesh.indices.length === 0 || mesh.vertices.length === 0) {
      return null;
    }
    const existing = this.cache.get(mesh);
    if (existing) {
      return existing;
    }
    const vertexBuffer = createStaticGpuBuffer(
      this.device,
      mesh.vertices,
      BUF_VERTEX,
    );
    const indexBuffer = createStaticGpuBuffer(
      this.device,
      mesh.indices,
      BUF_INDEX,
    );
    const entry: GpuMeshBuffers = {
      vertexBuffer,
      indexBuffer,
      indexCount: mesh.indices.length,
    };
    this.cache.set(mesh, entry);
    this.tracked.push(entry);
    return entry;
  }

  /** Reset the per-frame transient vertex/index staging cursors. */
  beginTransientFrame(): void {
    this.transientVertexCount = 0;
    this.transientIndexCount = 0;
  }

  /** Append a transient mesh into CPU staging without creating a new `GPUBuffer`. */
  pushTransientMesh(mesh: TessellatedMesh): TransientMeshSlice | null {
    if (mesh.indices.length === 0 || mesh.vertices.length === 0) {
      return null;
    }
    const neededV = this.transientVertexCount + mesh.vertices.length;
    if (neededV > this.transientVertexScratch.length) {
      const next = new Float32Array(Math.max(this.transientVertexScratch.length * 2, neededV));
      next.set(this.transientVertexScratch.subarray(0, this.transientVertexCount));
      this.transientVertexScratch = next;
    }
    const neededI = this.transientIndexCount + mesh.indices.length;
    if (neededI > this.transientIndexScratch.length) {
      const next = new Uint32Array(Math.max(this.transientIndexScratch.length * 2, neededI));
      next.set(this.transientIndexScratch.subarray(0, this.transientIndexCount));
      this.transientIndexScratch = next;
    }

    const vertexOffsetBytes = this.transientVertexCount * 4;
    const indexOffsetBytes = this.transientIndexCount * 4;
    this.transientVertexScratch.set(mesh.vertices, this.transientVertexCount);
    this.transientIndexScratch.set(mesh.indices, this.transientIndexCount);
    this.transientVertexCount = neededV;
    this.transientIndexCount = neededI;

    return {
      vertexOffsetBytes,
      indexOffsetBytes,
      indexCount: mesh.indices.length,
    };
  }

  /** Upload staged transient geometry in at most two `writeBuffer` calls. */
  flushTransientBuffers(): {
    readonly vertexBuffer: GPUBuffer | null;
    readonly indexBuffer: GPUBuffer | null;
  } {
    if (this.transientVertexCount === 0 || this.transientIndexCount === 0) {
      return { vertexBuffer: this.transientVertexBuffer, indexBuffer: this.transientIndexBuffer };
    }
    if (this.transientVertexCount > this.transientVertexCap) {
      this.transientVertexBuffer?.destroy();
      this.transientVertexCap = Math.max(4096, this.transientVertexScratch.length);
      this.transientVertexBuffer = this.device.createBuffer({
        size: this.transientVertexCap * 4,
        usage: BUF_VERTEX | BUF_COPY_DST,
      });
    }
    if (this.transientIndexCount > this.transientIndexCap) {
      this.transientIndexBuffer?.destroy();
      this.transientIndexCap = Math.max(4096, this.transientIndexScratch.length);
      this.transientIndexBuffer = this.device.createBuffer({
        size: this.transientIndexCap * 4,
        usage: BUF_INDEX | BUF_COPY_DST,
      });
    }
    this.device.queue.writeBuffer(
      this.transientVertexBuffer!,
      0,
      this.transientVertexScratch.buffer,
      this.transientVertexScratch.byteOffset,
      this.transientVertexCount * 4,
    );
    this.device.queue.writeBuffer(
      this.transientIndexBuffer!,
      0,
      this.transientIndexScratch.buffer,
      this.transientIndexScratch.byteOffset,
      this.transientIndexCount * 4,
    );
    return {
      vertexBuffer: this.transientVertexBuffer,
      indexBuffer: this.transientIndexBuffer,
    };
  }

  /** Destroy all GPU vertex/index buffers managed by this cache. */
  dispose(): void {
    for (const entry of this.tracked) {
      entry.vertexBuffer.destroy();
      entry.indexBuffer.destroy();
    }
    this.tracked.length = 0;
    this.transientVertexBuffer?.destroy();
    this.transientIndexBuffer?.destroy();
    this.transientVertexBuffer = null;
    this.transientIndexBuffer = null;
    this.transientVertexCap = 0;
    this.transientIndexCap = 0;
    this.unitQuadVertexBuffer.destroy();
    this.unitQuadIndexBuffer.destroy();
  }
}
