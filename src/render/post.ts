import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { FOCAL_GUARD } from "../depth-of-field.ts";

type Uniforms = Record<string, THREE.IUniform>;

const screenVertex = "varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";

export class ScreenPass {
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;
  constructor(name: string, uniforms: Uniforms, fragmentShader: string, defines: Record<string, string | number> = {}) {
    this.material = new THREE.ShaderMaterial({
      name, uniforms, defines, fragmentShader,
      vertexShader: screenVertex,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.quad = new FullScreenQuad(this.material);
  }
  /**
   * Cleared first, though every pixel is written: a tile-based GPU would otherwise read the
   * target's old picture back into its tiles before drawing over it.
   */
  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null) {
    const autoClear = renderer.autoClear;
    renderer.autoClear = true;
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
    renderer.autoClear = autoClear;
  }
  dispose() {
    this.material.dispose();
    this.quad.dispose();
  }
}

const viewDepth = /* glsl */ `
uniform highp sampler2D tDepth;
uniform vec2 lensRange; // near, far
float viewZ(const in float depth) {
  return lensRange.x * lensRange.y / ((lensRange.y - lensRange.x) * depth - lensRange.y);
}`;

/** The occlusion three's SSAOPass finds (SSAOShader), from the pipeline's own depth and normals. */
export const occlusionFragment = /* glsl */ `
${viewDepth}
uniform sampler2D tNormal;
uniform highp sampler2D tNoise;
uniform vec3 kernel[KERNEL_SIZE];
uniform vec2 lensSlope; // half the view's width and height, one unit away
uniform float kernelRadius;
uniform vec2 occluder; // nearest and farthest distance that counts
varying vec2 vUv;
void main() {
  ivec2 size = textureSize(tDepth, 0);
  // A texel of the full-size depth, not a mean of several: a mean at an outline lies on neither side of it.
  ivec2 texel = ivec2(vUv * vec2(size));
  float depth = texelFetch(tDepth, texel, 0).x;
  if (depth == 1.0) { gl_FragColor = vec4(1.0); return; }
  float z = viewZ(depth);
  vec2 uv = (vec2(texel) + 0.5) / vec2(size);
  vec3 position = vec3((uv * 2.0 - 1.0) * lensSlope * -z, z);
  vec3 normal = texelFetch(tNormal, texel, 0).xyz * 2.0 - 1.0;
  vec3 random = vec3(texelFetch(tNoise, ivec2(gl_FragCoord.xy) & 3, 0).r);
  vec3 tangent = normalize(random - normal * dot(random, normal));
  mat3 around = mat3(tangent, cross(normal, tangent), normal) * kernelRadius;
  float occlusion = 0.0;
  for (int i = 0; i < KERNEL_SIZE; i++) {
    vec3 point = position + around * kernel[i];
    float real = viewZ(textureLod(tDepth, point.xy / (lensSlope * -point.z) * 0.5 + 0.5, 0.0).x);
    float delta = real - point.z;
    occlusion += step(occluder.x, delta) * step(delta, occluder.y);
  }
  gl_FragColor = vec4(vec3(1.0 - occlusion / float(KERNEL_SIZE)), 1.0);
}`;

/** The 5x5 box three blurs it with, in nine bilinear reads, and the music scenes' softer strength. */
export const occlusionBlurFragment = /* glsl */ `
uniform sampler2D tOcclusion;
uniform float strength;
varying vec2 vUv;
void main() {
  vec2 s = 1.5 / vec2(textureSize(tOcclusion, 0));
  float sum = texture2D(tOcclusion, vUv).r
    + 2.0 * (texture2D(tOcclusion, vUv + vec2(s.x, 0.0)).r + texture2D(tOcclusion, vUv - vec2(s.x, 0.0)).r
      + texture2D(tOcclusion, vUv + vec2(0.0, s.y)).r + texture2D(tOcclusion, vUv - vec2(0.0, s.y)).r)
    + 4.0 * (texture2D(tOcclusion, vUv + s).r + texture2D(tOcclusion, vUv - s).r
      + texture2D(tOcclusion, vUv + vec2(s.x, -s.y)).r + texture2D(tOcclusion, vUv + vec2(-s.x, s.y)).r);
  gl_FragColor = vec4(vec3(mix(1.0, sum * 0.04, strength)), 1.0);
}`;

const f = (value: number) => value.toFixed(3);
/** The large card's guard (depth-of-field.ts), shared by the two passes below. */
const guard = /* glsl */ `
uniform float focus;
uniform float focalRange;
uniform float focalLean;
uniform float focalGuard;
uniform vec4 focalBoxes[${FOCAL_GUARD.boxes}];
uniform float focalBoxWeights[${FOCAL_GUARD.boxes}];
float boxed(const in vec2 uv, const in vec2 spread) {
  vec2 reach = spread + ${f(FOCAL_GUARD.reach)} / vec2(textureSize(tDepth, 0));
  float weight = 0.0;
  for (int i = 0; i < ${FOCAL_GUARD.boxes}; i++) {
    vec4 box = focalBoxes[i];
    if (all(greaterThanEqual(uv, box.xy - reach)) && all(lessThanEqual(uv, box.zw + reach))) weight = max(weight, focalBoxWeights[i]);
  }
  return weight;
}
float depthOf(const in ivec2 texel) {
  return -viewZ(texelFetch(tDepth, clamp(texel, ivec2(0), textureSize(tDepth, 0) - 1), 0).x);
}
// How sharp what stands at a texel is: the large card is, from corner to corner, and so is a
// case on its way up or down. The guard's limits were set with depths rounded by up to 0.3
// units, as the song scene's lens (the one without a lean) used to read them: as much wider in
// that scene. On the way to it the card's glow still shows around it, and must stay a blur.
float sharpAt(const in float distance) {
  float rounded = focalLean > 0.0 ? 0.0 : smoothstep(0.5, 1.0, focalGuard);
  return 1.0 - smoothstep(focalRange + ${f(FOCAL_GUARD.sharp[0])} + 0.25 * rounded, focalRange + ${f(FOCAL_GUARD.sharp[1])} + 0.35 * rounded, abs(focus - distance));
}`;

/**
 * Half the picture's size, darkened by its occlusion: what the wide blurs gather from. In the
 * song scene the sharp large card is left out of it (weight in alpha, colour premultiplied),
 * with every texel whose colour may hold a part of the card: the blur of what lies behind the
 * card must not take in its colours.
 */
export const gatherSourceFragment = /* glsl */ `
${viewDepth}
${guard}
uniform sampler2D tColor;
uniform sampler2D tOcclusion;
varying vec2 vUv;
void main() {
  vec3 color = textureLod(tColor, vUv, 0.0).rgb;
  float weight = 1.0;
  if (focalGuard > 0.0) {
    float held = focalGuard * boxed(vUv, vec2(0.0));
    if (held > 0.0) {
      ivec2 first = ivec2(floor(vUv * vec2(textureSize(tDepth, 0)) - 0.5)) - 1;
      float card = 0.0;
      for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) card = max(card, sharpAt(depthOf(first + ivec2(x, y))));
      weight = 1.0 - held * card;
    }
  }
  #ifdef OCCLUSION
    color *= textureLod(tOcclusion, vUv, 0.0).r;
  #endif
  gl_FragColor = vec4(color * weight, weight);
}`;

// BokehShader's 41 samples lie on rings: 24 at 0.9-1 of the blur's radius, 8 at 0.7, 8 at 0.4 and
// the pixel itself. The same rings with fewer samples, each reading a wider part of the picture.
const ring = (count: number, turn: number) => Array.from({ length: count }, (_, i) => {
  const angle = ((i + turn) / count) * 2 * Math.PI;
  return `vec2(${Math.cos(angle).toFixed(5)}, ${Math.sin(angle).toFixed(5)})`;
}).join(", ");
const OUTER = 12, MIDDLE = 6, INNER = 4;

/**
 * The picture's last pass: occlusion, depth of field, tone and the display's colours at once,
 * so that no full-size picture is written and read back between them. How far a pixel is out
 * of focus is worked out as depth-of-field.ts does. Narrow blurs gather from the picture
 * itself; wide ones, which cover most of it, from the half-size one.
 */
export const pictureFragment = /* glsl */ `
${viewDepth}
${guard}
uniform sampler2D tColor;
uniform sampler2D tOcclusion;
uniform sampler2D tGather;
uniform float aperture;
uniform float maxblur;
uniform vec2 focalSlope;
uniform vec3 focalPoint;
uniform vec3 focalRow;
uniform vec3 focalLane;
varying vec2 vUv;
const vec2 outer[${OUTER}] = vec2[${OUTER}](${ring(OUTER, 0)});
const vec2 middle[${MIDDLE}] = vec2[${MIDDLE}](${ring(MIDDLE, 0.5)});
const vec2 inner[${INNER}] = vec2[${INNER}](${ring(INNER, 0.25)});
const vec2 near[8] = vec2[8](${ring(8, 0.5)});
void main() {
  vec2 size = vec2(textureSize(tColor, 0));
  vec3 color = textureLod(tColor, vUv, 0.0).rgb;
  float occlusion = 1.0;
  #ifdef OCCLUSION
    occlusion = textureLod(tOcclusion, vUv, 0.0).r;
    color *= occlusion;
  #endif
  #ifdef DEPTH_OF_FIELD
    ivec2 here = ivec2(gl_FragCoord.xy);
    float z = viewZ(texelFetch(tDepth, here, 0).x);
    float away = focus + z;
    if (focalLean > 0.0) {
      vec3 fromFocus = vec3((vUv * 2.0 - 1.0) * focalSlope * -z, z) - focalPoint;
      away = mix(abs(away), length(vec2(dot(fromFocus, focalRow), dot(fromFocus, focalLane))), focalLean);
    }
    // The blur's radius in pixels: 0.4 of the lens's blur, which is a share of the width.
    float radius = 0.4 * size.x * min(max(abs(away) - focalRange, 0.0) * aperture, maxblur);
    if (radius > 0.05) {
      vec2 reach = radius / size;
      float held = 0.0, edge = 0.0;
      if (focalGuard > 0.0) {
        held = focalGuard * boxed(vUv, reach);
        if (held > 0.0) {
          // A pixel whose colour holds a part of the card, and whose depth is what lies behind,
          // keeps its own colour.
          float card = 0.0;
          for (int i = 0; i < 4; i++) {
            float distance = depthOf(here + ivec2(i == 0 ? 1 : i == 1 ? -1 : 0, i == 2 ? 1 : i == 3 ? -1 : 0));
            card = max(card, smoothstep(${f(FOCAL_GUARD.nearer[0])}, ${f(FOCAL_GUARD.nearer[1])}, -z - distance) * sharpAt(distance));
          }
          edge = focalGuard * boxed(vUv, vec2(0.0)) * card;
        }
      }
      float wide = smoothstep(1.5, 2.5, radius);
      vec3 blurred = vec3(0.0);
      if (wide < 1.0) {
        // Eight samples and the pixel, spread as the 41 are.
        vec4 sum = vec4(color * 0.2, 0.2);
        for (int i = 0; i < 8; i++) {
          vec2 uv = vUv + near[i] * reach * 0.92;
          float weight = 0.1;
          if (held > 0.0) weight *= textureLod(tGather, uv, 0.0).a;
          sum += vec4(textureLod(tColor, uv, 0.0).rgb * occlusion, 1.0) * weight;
        }
        blurred = sum.rgb / sum.a * (1.0 - wide);
      }
      if (wide > 0.0) {
        vec4 sum = vec4(color, 1.0);
        vec4 part = vec4(0.0);
        for (int i = 0; i < ${OUTER}; i++) part += textureLod(tGather, vUv + outer[i] * reach * 0.967, 0.0);
        sum += part * ${f(24 / OUTER)};
        part = vec4(0.0);
        for (int i = 0; i < ${MIDDLE}; i++) part += textureLod(tGather, vUv + middle[i] * reach * 0.7, 0.0);
        sum += part * ${f(8 / MIDDLE)};
        part = vec4(0.0);
        for (int i = 0; i < ${INNER}; i++) part += textureLod(tGather, vUv + inner[i] * reach * 0.4, 0.0);
        sum += part * ${f(8 / INNER)};
        blurred += sum.rgb / sum.a * wide;
      }
      color = mix(blurred, color, edge);
    }
  #endif
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** The noise and hemisphere samples three's SSAOPass makes, seeded: every start looks alike. */
export function occlusionKernel(size: number) {
  let seed = 7;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  return Array.from({ length: size }, (_, i) => {
    const sample = new THREE.Vector3(random() * 2 - 1, random() * 2 - 1, random()).normalize();
    const share = i / size;
    return sample.multiplyScalar(THREE.MathUtils.lerp(0.1, 1, share * share));
  });
}
export function occlusionNoise() {
  let seed = 91;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const data = new Float32Array(16).map(() => random() * 2 - 1);
  const texture = new THREE.DataTexture(data, 4, 4, THREE.RedFormat, THREE.FloatType);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}
