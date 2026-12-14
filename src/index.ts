import { AssetStore } from './core/assets/asset-store.ts';
import { NodeTypeRegistry } from './core/document/node-registry.ts';
import type { RenderBackend } from './core/render/types.ts';
import { createWebGPUBackend } from './renderers/webgpu/index.ts';

/** Current PaperKit engine package version. */
export const PAPERKIT_VERSION = '0.1.0';

export * from './core/index.ts';
export * from './utils/index.ts';
export * from './renderers/webgpu/index.ts';

/** Recommended mobile rendering defaults derived from the runtime environment. */
export interface MobileProfile {
  readonly isMobile: boolean;
  readonly recommendedMaxDpr: number;
  readonly recommendedSampleCount: 1 | 4;
}

const MOBILE_UA_RE = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;

/**
 * Inspect `navigator` safely to detect mobile/touch devices and recommend
 * bounded DPR and MSAA sample-count defaults.
 */
export function detectMobileProfile(): MobileProfile {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const ua = nav?.userAgent ?? '';
  const touchPoints = nav?.maxTouchPoints ?? 0;
  const isMobile = MOBILE_UA_RE.test(ua) || touchPoints > 0;
  return {
    isMobile,
    recommendedMaxDpr: 2,
    recommendedSampleCount: isMobile ? 1 : 4,
  };
}

/** Options for `createAutoBackend`. */
export interface AutoBackendOptions {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly webgpu?: () => RenderBackend;
  readonly webgl?: () => RenderBackend;
  readonly assets?: AssetStore;
  readonly registry?: NodeTypeRegistry;
  readonly mobileOptimize?: boolean;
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
  const sampleCount =
    options.mobileOptimize !== false ? detectMobileProfile().recommendedSampleCount : undefined;
  const gpuFactory =
    options.webgpu ?? (() => createWebGPUBackend(sampleCount !== undefined ? { sampleCount } : {}));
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
