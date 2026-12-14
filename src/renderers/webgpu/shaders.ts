import type { BlendMode } from '../../core/document/types.ts';

/** WGSL shader for solid-colored 2D tessellated triangle meshes and overlays. */
export const SOLID_WGSL = /* wgsl */ `
struct SolidUniforms {
  mvp: mat4x4<f32>,
  color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: SolidUniforms;

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return u.mvp * vec4<f32>(pos, 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return u.color;
}
`;

/** WGSL shader for 2D linear and radial gradient vector fills using a `256x1` premultiplied RGBA8 ramp. */
export const GRADIENT_WGSL = /* wgsl */ `
struct GradientUniforms {
  mvp: mat4x4<f32>,
  gradVec: vec4<f32>,
  params: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: GradientUniforms;
@group(1) @binding(0) var u_sampler: sampler;
@group(1) @binding(1) var u_ramp: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPos: vec2<f32>,
};

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> VsOut {
  var out: VsOut;
  out.pos = u.mvp * vec4<f32>(pos, 0.0, 1.0);
  out.localPos = pos;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  var t: f32 = 0.0;
  if (u.params.x < 0.5) {
    let d = u.gradVec.zw - u.gradVec.xy;
    let lenSq = dot(d, d);
    if (lenSq > 1e-8) {
      t = clamp(dot(in.localPos - u.gradVec.xy, d) / lenSq, 0.0, 1.0);
    }
  } else {
    let r = u.gradVec.z;
    if (r > 1e-6) {
      t = clamp(length(in.localPos - u.gradVec.xy) / r, 0.0, 1.0);
    } else {
      t = 1.0;
    }
  }
  let c = textureSample(u_ramp, u_sampler, vec2<f32>((t * 255.0 + 0.5) / 256.0, 0.5));
  return c * u.params.y;
}
`;

/** WGSL shader for textured `ImageNode` quads with crop, homography, LUT, mask, and saturation. */
export const IMAGE_WGSL = /* wgsl */ `
struct ImageUniforms {
  mvp: mat4x4<f32>,
  invH: mat4x4<f32>,
  crop: vec4<f32>,
  bgColor: vec4<f32>,
  flags: vec4<f32>,
  colorParams: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: ImageUniforms;
@group(1) @binding(0) var u_sampler: sampler;
@group(1) @binding(1) var u_image: texture_2d<f32>;
@group(1) @binding(2) var u_lut: texture_2d<f32>;
@group(1) @binding(3) var u_mask: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> VsOut {
  var out: VsOut;
  out.pos = u.mvp * vec4<f32>(pos, 0.0, 1.0);
  out.uv = pos;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  var uv = in.uv;
  if (u.flags.w > 0.5) {
    let p = u.invH * vec4<f32>(uv.x, uv.y, 1.0, 1.0);
    let w = select(1.0, p.z, abs(p.z) > 1e-6);
    uv = p.xy / w;
  }

  let sampleUv = u.crop.xy + uv * u.crop.zw;
  let inBounds =
    uv.x >= 0.0 && uv.x <= 1.0 &&
    uv.y >= 0.0 && uv.y <= 1.0 &&
    sampleUv.x >= 0.0 && sampleUv.x <= 1.0 &&
    sampleUv.y >= 0.0 && sampleUv.y <= 1.0;

  let clampedUv = clamp(sampleUv, vec2<f32>(0.0), vec2<f32>(1.0));
  let texSample = textureSample(u_image, u_sampler, clampedUv);
  let rLut = textureSample(u_lut, u_sampler, vec2<f32>((texSample.r * 255.0 + 0.5) / 256.0, 0.5)).r;
  let gLut = textureSample(u_lut, u_sampler, vec2<f32>((texSample.g * 255.0 + 0.5) / 256.0, 0.5)).g;
  let bLut = textureSample(u_lut, u_sampler, vec2<f32>((texSample.b * 255.0 + 0.5) / 256.0, 0.5)).b;

  var rgb = vec3<f32>(rLut, gLut, bLut);
  let lum = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3<f32>(lum), rgb, u.colorParams.x);

  let maskRaw = textureSample(u_mask, u_sampler, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0))).r;
  let maskAlpha = select(maskRaw, 1.0 - maskRaw, u.flags.y > 0.5);
  let opacity = u.flags.x;

  if (!inBounds) {
    if (u.flags.z > 0.5) {
      return u.bgColor * opacity;
    }
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  let fgAlpha = texSample.a * maskAlpha * opacity;
  let fg = vec4<f32>(rgb * fgAlpha, fgAlpha);
  if (u.flags.z > 0.5) {
    let bg = u.bgColor * opacity;
    return fg + bg * (1.0 - fg.a);
  }
  return fg;
}
`;

/** Fullscreen WGSL shader for programmable W3C `'overlay'` compositing of premultiplied layers. */
export const OVERLAY_COMPOSITE_WGSL = /* wgsl */ `
@group(0) @binding(0) var u_sampler: sampler;
@group(0) @binding(1) var u_backdrop: texture_2d<f32>;
@group(0) @binding(2) var u_src: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> VsOut {
  var out: VsOut;
  out.pos = vec4<f32>(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0, 0.0, 1.0);
  out.uv = pos;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dst = textureSample(u_backdrop, u_sampler, in.uv);
  let src = textureSample(u_src, u_sampler, in.uv);
  let ad = dst.a;
  let asrc = src.a;
  let cd = select(vec3<f32>(0.0), clamp(dst.rgb / max(ad, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), ad > 1e-5);
  let cs = select(vec3<f32>(0.0), clamp(src.rgb / max(asrc, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), asrc > 1e-5);
  let blended = select(
    1.0 - 2.0 * (1.0 - cd) * (1.0 - cs),
    2.0 * cd * cs,
    cd <= vec3<f32>(0.5),
  );
  let outRgb = (1.0 - ad) * src.rgb + (1.0 - asrc) * dst.rgb + asrc * ad * blended;
  let outA = asrc + ad * (1.0 - asrc);
  return vec4<f32>(outRgb, outA);
}
`;

/** Fullscreen WGSL shader for copying an offscreen scene texture into a render target. */
export const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var u_sampler: sampler;
@group(0) @binding(1) var u_tex: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> VsOut {
  var out: VsOut;
  out.pos = vec4<f32>(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0, 0.0, 1.0);
  out.uv = pos;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(u_tex, u_sampler, in.uv);
}
`;

/** Map PaperKit `BlendMode` to WebGPU premultiplied blend descriptors. */
export function blendStateForMode(mode: BlendMode): GPUBlendState {
  switch (mode) {
    case 'multiply':
      return {
        color: { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    case 'screen':
      return {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    case 'overlay':
    case 'normal':
      return {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
  }
}

export interface WebGPUPipelineBundle {
  readonly uniformBindGroupLayout: GPUBindGroupLayout;
  readonly imageTexBindGroupLayout: GPUBindGroupLayout;
  readonly gradientTexBindGroupLayout: GPUBindGroupLayout;
  readonly overlayCompositeBindGroupLayout: GPUBindGroupLayout;
  readonly blitBindGroupLayout: GPUBindGroupLayout;
  readonly solidPipelines: Readonly<Record<BlendMode, GPURenderPipeline>>;
  readonly gradientPipelines: Readonly<Record<BlendMode, GPURenderPipeline>>;
  readonly imagePipelines: Readonly<Record<BlendMode, GPURenderPipeline>>;
  readonly overlayCompositePipeline: GPURenderPipeline;
  readonly blitPipeline: GPURenderPipeline;
  readonly sampler: GPUSampler;
}

const STAGE_VERTEX = typeof GPUShaderStage !== 'undefined' ? GPUShaderStage.VERTEX : 0x1;
const STAGE_FRAGMENT = typeof GPUShaderStage !== 'undefined' ? GPUShaderStage.FRAGMENT : 0x2;

/** Compile WGSL modules and create solid + image render pipelines for all blend modes. */
export function createWebGPUPipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  sampleCount: 1 | 4,
): WebGPUPipelineBundle {
  const uniformBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: STAGE_VERTEX | STAGE_FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true },
      },
    ],
  });

  const imageTexBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });

  const gradientTexBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });

  const overlayCompositeBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });

  const blitBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });

  const solidModule = device.createShaderModule({ code: SOLID_WGSL });
  const gradientModule = device.createShaderModule({ code: GRADIENT_WGSL });
  const imageModule = device.createShaderModule({ code: IMAGE_WGSL });
  const overlayModule = device.createShaderModule({ code: OVERLAY_COMPOSITE_WGSL });
  const blitModule = device.createShaderModule({ code: BLIT_WGSL });

  const solidLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformBindGroupLayout],
  });
  const gradientLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformBindGroupLayout, gradientTexBindGroupLayout],
  });
  const imageLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformBindGroupLayout, imageTexBindGroupLayout],
  });
  const overlayCompositeLayout = device.createPipelineLayout({
    bindGroupLayouts: [overlayCompositeBindGroupLayout],
  });
  const blitLayout = device.createPipelineLayout({
    bindGroupLayouts: [blitBindGroupLayout],
  });

  const vertexBufferLayout: GPUVertexBufferLayout = {
    arrayStride: 8,
    attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
  };

  const modes: readonly BlendMode[] = ['normal', 'multiply', 'screen', 'overlay'];
  const solidPipelines = {} as Record<BlendMode, GPURenderPipeline>;
  const gradientPipelines = {} as Record<BlendMode, GPURenderPipeline>;
  const imagePipelines = {} as Record<BlendMode, GPURenderPipeline>;

  for (const mode of modes) {
    const blend = blendStateForMode(mode);
    solidPipelines[mode] = device.createRenderPipeline({
      layout: solidLayout,
      vertex: { module: solidModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
      fragment: {
        module: solidModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend }],
      },
      primitive: { topology: 'triangle-list' },
      multisample: { count: sampleCount },
    });

    gradientPipelines[mode] = device.createRenderPipeline({
      layout: gradientLayout,
      vertex: { module: gradientModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
      fragment: {
        module: gradientModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend }],
      },
      primitive: { topology: 'triangle-list' },
      multisample: { count: sampleCount },
    });

    imagePipelines[mode] = device.createRenderPipeline({
      layout: imageLayout,
      vertex: { module: imageModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
      fragment: {
        module: imageModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend }],
      },
      primitive: { topology: 'triangle-list' },
      multisample: { count: sampleCount },
    });
  }

  const overlayCompositePipeline = device.createRenderPipeline({
    layout: overlayCompositeLayout,
    vertex: { module: overlayModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
    fragment: {
      module: overlayModule,
      entryPoint: 'fs_main',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
    multisample: { count: sampleCount },
  });

  const blitPipeline = device.createRenderPipeline({
    layout: blitLayout,
    vertex: { module: blitModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
    fragment: {
      module: blitModule,
      entryPoint: 'fs_main',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
    multisample: { count: sampleCount },
  });

  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  return {
    uniformBindGroupLayout,
    imageTexBindGroupLayout,
    gradientTexBindGroupLayout,
    overlayCompositeBindGroupLayout,
    blitBindGroupLayout,
    solidPipelines,
    gradientPipelines,
    imagePipelines,
    overlayCompositePipeline,
    blitPipeline,
    sampler,
  };
}
