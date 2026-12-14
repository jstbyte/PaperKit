export interface WebGPUContextState {
  readonly device: GPUDevice;
  readonly context: GPUCanvasContext;
  readonly format: GPUTextureFormat;
  readonly sampleCount: 1 | 4;
}

/**
 * Initialize WebGPU adapter, device, and swapchain canvas context.
 * Rejects cleanly when WebGPU is unavailable.
 */
export async function initWebGPUContext(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  options: {
    readonly sampleCount?: 1 | 4;
    readonly powerPreference?: GPUPowerPreference;
    readonly onLost?: (reason: string) => void;
  } = {},
): Promise<WebGPUContextState> {
  const gpu = typeof navigator !== 'undefined' ? navigator.gpu : undefined;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    throw new Error('WebGPU is not supported in this environment');
  }

  const adapter = await gpu.requestAdapter({
    powerPreference: options.powerPreference,
  });
  if (!adapter) {
    throw new Error('WebGPU is not supported in this environment: no adapter available');
  }

  const device = await adapter.requestDevice();
  const context = canvas.getContext('webgpu') as unknown as GPUCanvasContext | null;
  if (!context) {
    device.destroy();
    throw new Error('Failed to acquire WebGPU canvas context');
  }

  const format = gpu.getPreferredCanvasFormat();
  try {
    context.configure({
      device,
      format,
      alphaMode: 'premultiplied',
    });
  } catch (err) {
    device.destroy();
    throw err;
  }

  if (options.onLost && device.lost) {
    void device.lost.then((info) => {
      options.onLost?.(info?.message || info?.reason || 'WebGPU device lost');
    });
  }

  return {
    device,
    context,
    format,
    sampleCount: options.sampleCount ?? 4,
  };
}
