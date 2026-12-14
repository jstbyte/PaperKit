import type { BlendMode } from '../../core/document/types.ts';

const SOLID_VS = `#version 300 es
precision highp float;
in vec2 a_pos;
uniform mat4 u_mvp;
void main() {
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
}
`;

const SOLID_FS = `#version 300 es
precision highp float;
uniform vec4 u_color;
out vec4 outColor;
void main() {
  outColor = u_color;
}
`;

const GRADIENT_VS = `#version 300 es
precision highp float;
in vec2 a_pos;
uniform mat4 u_mvp;
out vec2 v_localPos;
void main() {
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
  v_localPos = a_pos;
}
`;

const GRADIENT_FS = `#version 300 es
precision highp float;
in vec2 v_localPos;
uniform vec4 u_gradVec;
uniform vec4 u_gradParams;
uniform sampler2D u_ramp;
out vec4 outColor;
void main() {
  float t = 0.0;
  if (u_gradParams.x < 0.5) {
    vec2 d = u_gradVec.zw - u_gradVec.xy;
    float lenSq = dot(d, d);
    if (lenSq > 1e-8) {
      t = clamp(dot(v_localPos - u_gradVec.xy, d) / lenSq, 0.0, 1.0);
    }
  } else {
    float r = u_gradVec.z;
    if (r > 1e-6) {
      t = clamp(length(v_localPos - u_gradVec.xy) / r, 0.0, 1.0);
    } else {
      t = 1.0;
    }
  }
  vec4 c = texture(u_ramp, vec2((t * 255.0 + 0.5) / 256.0, 0.5));
  outColor = c * u_gradParams.y;
}
`;

const IMAGE_VS = `#version 300 es
precision highp float;
in vec2 a_pos;
uniform mat4 u_mvp;
out vec2 v_uv;
void main() {
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
  v_uv = a_pos;
}
`;

const IMAGE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform mat4 u_invH;
uniform vec4 u_crop;
uniform vec4 u_bgColor;
uniform vec4 u_flags;
uniform vec4 u_colorParams;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform sampler2D u_mask;
out vec4 outColor;

void main() {
  vec2 uv = v_uv;
  if (u_flags.w > 0.5) {
    vec4 p = u_invH * vec4(uv.x, uv.y, 1.0, 1.0);
    float w = abs(p.z) > 1e-6 ? p.z : 1.0;
    uv = p.xy / w;
  }

  vec2 sampleUv = u_crop.xy + uv * u_crop.zw;
  bool inBounds =
    uv.x >= 0.0 && uv.x <= 1.0 &&
    uv.y >= 0.0 && uv.y <= 1.0 &&
    sampleUv.x >= 0.0 && sampleUv.x <= 1.0 &&
    sampleUv.y >= 0.0 && sampleUv.y <= 1.0;

  vec2 clampedUv = clamp(sampleUv, vec2(0.0), vec2(1.0));
  vec4 texSample = texture(u_image, clampedUv);
  float rLut = texture(u_lut, vec2((texSample.r * 255.0 + 0.5) / 256.0, 0.5)).r;
  float gLut = texture(u_lut, vec2((texSample.g * 255.0 + 0.5) / 256.0, 0.5)).g;
  float bLut = texture(u_lut, vec2((texSample.b * 255.0 + 0.5) / 256.0, 0.5)).b;

  vec3 rgb = vec3(rLut, gLut, bLut);
  float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(lum), rgb, u_colorParams.x);

  float maskRaw = texture(u_mask, clamp(uv, vec2(0.0), vec2(1.0))).r;
  float maskAlpha = u_flags.y > 0.5 ? (1.0 - maskRaw) : maskRaw;
  float opacity = u_flags.x;

  if (!inBounds) {
    if (u_flags.z > 0.5) {
      outColor = u_bgColor * opacity;
      return;
    }
    outColor = vec4(0.0);
    return;
  }

  float fgAlpha = texSample.a * maskAlpha * opacity;
  vec4 fg = vec4(rgb * fgAlpha, fgAlpha);
  if (u_flags.z > 0.5) {
    vec4 bg = u_bgColor * opacity;
    outColor = fg + bg * (1.0 - fg.a);
    return;
  }
  outColor = fg;
}
`;

const FULLSCREEN_VS = `#version 300 es
precision highp float;
in vec2 a_pos;
out vec2 v_uv;
void main() {
  gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0);
  v_uv = a_pos;
}
`;

const OVERLAY_COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_backdrop;
uniform sampler2D u_src;
out vec4 outColor;
float overlayCh(float cb, float cs) {
  return cb <= 0.5 ? (2.0 * cb * cs) : (1.0 - 2.0 * (1.0 - cb) * (1.0 - cs));
}
void main() {
  vec4 dst = texture(u_backdrop, v_uv);
  vec4 src = texture(u_src, v_uv);
  float ad = dst.a;
  float asrc = src.a;
  vec3 cd = ad > 1e-5 ? clamp(dst.rgb / ad, 0.0, 1.0) : vec3(0.0);
  vec3 cs = asrc > 1e-5 ? clamp(src.rgb / asrc, 0.0, 1.0) : vec3(0.0);
  vec3 blended = vec3(
    overlayCh(cd.r, cs.r),
    overlayCh(cd.g, cs.g),
    overlayCh(cd.b, cs.b)
  );
  vec3 outRgb = (1.0 - ad) * src.rgb + (1.0 - asrc) * dst.rgb + asrc * ad * blended;
  float outA = asrc + ad * (1.0 - asrc);
  outColor = vec4(outRgb, outA);
}
`;

const BLIT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
out vec4 outColor;
void main() {
  outColor = texture(u_tex, v_uv);
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create WebGL2 shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(log);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to create WebGL2 program');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'Unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

export interface SolidProgramInfo {
  readonly program: WebGLProgram;
  readonly aPos: number;
  readonly uMvp: WebGLUniformLocation | null;
  readonly uColor: WebGLUniformLocation | null;
}

export interface GradientProgramInfo {
  readonly program: WebGLProgram;
  readonly aPos: number;
  readonly uMvp: WebGLUniformLocation | null;
  readonly uGradVec: WebGLUniformLocation | null;
  readonly uGradParams: WebGLUniformLocation | null;
  readonly uRamp: WebGLUniformLocation | null;
}

export interface ImageProgramInfo {
  readonly program: WebGLProgram;
  readonly aPos: number;
  readonly uMvp: WebGLUniformLocation | null;
  readonly uInvH: WebGLUniformLocation | null;
  readonly uCrop: WebGLUniformLocation | null;
  readonly uBgColor: WebGLUniformLocation | null;
  readonly uFlags: WebGLUniformLocation | null;
  readonly uColorParams: WebGLUniformLocation | null;
  readonly uImage: WebGLUniformLocation | null;
  readonly uLut: WebGLUniformLocation | null;
  readonly uMask: WebGLUniformLocation | null;
}

export interface WebGLProgramBundle {
  readonly solid: SolidProgramInfo;
  readonly gradient: GradientProgramInfo;
  readonly image: ImageProgramInfo;
  readonly overlay: {
    readonly program: WebGLProgram;
    readonly aPos: number;
    readonly uBackdrop: WebGLUniformLocation | null;
    readonly uSrc: WebGLUniformLocation | null;
  };
  readonly blit: {
    readonly program: WebGLProgram;
    readonly aPos: number;
    readonly uTex: WebGLUniformLocation | null;
  };
}

/** Compile and link solid vector, gradient vector, filtered image, and overlay WebGL2 programs. */
export function createWebGLPrograms(gl: WebGL2RenderingContext): WebGLProgramBundle {
  const solidProg = linkProgram(gl, SOLID_VS, SOLID_FS);
  const gradientProg = linkProgram(gl, GRADIENT_VS, GRADIENT_FS);
  const imageProg = linkProgram(gl, IMAGE_VS, IMAGE_FS);
  const overlayProg = linkProgram(gl, FULLSCREEN_VS, OVERLAY_COMPOSITE_FS);
  const blitProg = linkProgram(gl, FULLSCREEN_VS, BLIT_FS);

  return {
    solid: {
      program: solidProg,
      aPos: gl.getAttribLocation(solidProg, 'a_pos'),
      uMvp: gl.getUniformLocation(solidProg, 'u_mvp'),
      uColor: gl.getUniformLocation(solidProg, 'u_color'),
    },
    gradient: {
      program: gradientProg,
      aPos: gl.getAttribLocation(gradientProg, 'a_pos'),
      uMvp: gl.getUniformLocation(gradientProg, 'u_mvp'),
      uGradVec: gl.getUniformLocation(gradientProg, 'u_gradVec'),
      uGradParams: gl.getUniformLocation(gradientProg, 'u_gradParams'),
      uRamp: gl.getUniformLocation(gradientProg, 'u_ramp'),
    },
    image: {
      program: imageProg,
      aPos: gl.getAttribLocation(imageProg, 'a_pos'),
      uMvp: gl.getUniformLocation(imageProg, 'u_mvp'),
      uInvH: gl.getUniformLocation(imageProg, 'u_invH'),
      uCrop: gl.getUniformLocation(imageProg, 'u_crop'),
      uBgColor: gl.getUniformLocation(imageProg, 'u_bgColor'),
      uFlags: gl.getUniformLocation(imageProg, 'u_flags'),
      uColorParams: gl.getUniformLocation(imageProg, 'u_colorParams'),
      uImage: gl.getUniformLocation(imageProg, 'u_image'),
      uLut: gl.getUniformLocation(imageProg, 'u_lut'),
      uMask: gl.getUniformLocation(imageProg, 'u_mask'),
    },
    overlay: {
      program: overlayProg,
      aPos: gl.getAttribLocation(overlayProg, 'a_pos'),
      uBackdrop: gl.getUniformLocation(overlayProg, 'u_backdrop'),
      uSrc: gl.getUniformLocation(overlayProg, 'u_src'),
    },
    blit: {
      program: blitProg,
      aPos: gl.getAttribLocation(blitProg, 'a_pos'),
      uTex: gl.getUniformLocation(blitProg, 'u_tex'),
    },
  };
}

/** Configure WebGL2 premultiplied blend state for `BlendMode`. */
export function applyWebGLBlendMode(
  gl: WebGL2RenderingContext,
  mode: BlendMode,
): void {
  gl.enable(gl.BLEND);
  gl.blendEquation(gl.FUNC_ADD);
  switch (mode) {
    case 'multiply':
      gl.blendFuncSeparate(
        gl.DST_COLOR,
        gl.ONE_MINUS_SRC_ALPHA,
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
      );
      break;
    case 'screen':
      gl.blendFuncSeparate(
        gl.ONE,
        gl.ONE_MINUS_SRC_COLOR,
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
      );
      break;
    case 'overlay':
    case 'normal':
      gl.blendFuncSeparate(
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
      );
      break;
  }
}
