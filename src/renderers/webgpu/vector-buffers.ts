import type { TessellatedMesh } from '../../utils/tessellate.ts';

const BUF_INDEX = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.INDEX : 0x0010;
const BUF_VERTEX = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.VERTEX : 0x0020;

export interface GpuMeshBuffers {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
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
 * identity so transform-only updates (`x`, `y`, `rotationDeg`) never re-upload buffers.
 */
export class WebGPUVectorBufferCache {
  private readonly device: GPUDevice;
  private readonly cache = new WeakMap<TessellatedMesh, GpuMeshBuffers>();
  private readonly tracked: GpuMeshBuffers[] = [];

  readonly unitQuadVertexBuffer: GPUBuffer;
  readonly unitQuadIndexBuffer: GPUBuffer;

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

  /** Retrieve or upload GPU buffers for `mesh`. */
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

  /** Destroy all GPU vertex/index buffers managed by this cache. */
  dispose(): void {
    for (const entry of this.tracked) {
      entry.vertexBuffer.destroy();
      entry.indexBuffer.destroy();
    }
    this.tracked.length = 0;
    this.unitQuadVertexBuffer.destroy();
    this.unitQuadIndexBuffer.destroy();
  }
}
