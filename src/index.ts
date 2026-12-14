import { AssetStore } from './core/assets/asset-store.ts';
import { NodeTypeRegistry } from './core/document/node-registry.ts';
import type { RenderBackend } from './core/render/types.ts';
import { createWebGPUBackend } from './renderers/webgpu/index.ts';

/** Current PaperKit engine package version. */
export const PAPERKIT_VERSION = '0.1.0';

export * from './core/index.ts';
export * from './utils/index.ts';
export * from './renderers/webgpu/index.ts';

/** Options for `createAutoBackend`. */
export interface AutoBackendOptions {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly webgpu?: () => RenderBackend;
  readonly webgl?: () => RenderBackend;
  readonly assets?: AssetStore;
  readonly registry?: NodeTypeRegistry;
}

/**
 * Probe and initialize the primary WebGPU backend, falling back cleanly to a
 * caller-supplied WebGL2 factory (so consumers who omit WebGL pay zero bundle cost).
 */
export async function createAutoBackend(
  options: AutoBackendOptions,
): Promise<RenderBackend> {
  const assets = options.assets ?? new AssetStore();
  const registry = options.registry ?? new NodeTypeRegistry();
  const gpuFactory = options.webgpu ?? (() => createWebGPUBackend());
  const gpu = gpuFactory();

  try {
    await gpu.init(options.canvas, assets, registry);
    return gpu;
  } catch (gpuError) {
    gpu.dispose();
    if (!options.webgl) {
      throw gpuError;
    }
    const gl = options.webgl();
    try {
      await gl.init(options.canvas, assets, registry);
      return gl;
    } catch (glError) {
      gl.dispose();
      throw glError;
    }
  }
}
