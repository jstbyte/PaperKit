export interface WebGLContextState {
  readonly gl: WebGL2RenderingContext;
  readonly detachListeners: () => void;
}

/**
 * Initialize a WebGL2 context on `canvas` and attach `webglcontextlost` handling.
 */
export function initWebGLContext(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  options: {
    readonly antialias?: boolean;
    readonly onLost?: (reason: string) => void;
  } = {},
): WebGLContextState {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: options.antialias ?? true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: true,
  }) as WebGL2RenderingContext | null;

  if (!gl) {
    throw new Error('WebGL2 is not supported in this environment');
  }

  const onContextLost = (ev: Event): void => {
    ev.preventDefault();
    options.onLost?.('WebGL2 context lost');
  };

  if ('addEventListener' in canvas && typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('webglcontextlost', onContextLost);
  }

  return {
    gl,
    detachListeners: () => {
      if ('removeEventListener' in canvas && typeof canvas.removeEventListener === 'function') {
        canvas.removeEventListener('webglcontextlost', onContextLost);
      }
    },
  };
}
