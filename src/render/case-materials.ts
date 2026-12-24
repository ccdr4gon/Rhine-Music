import * as THREE from "three";
import { FROSTED_TRANSMISSION_SCALE, MUSIC_COVER, MUSIC_MODEL } from "../music-model.ts";
import { SELECTION_FIELD, SELECTION_SONG_SHADE, selectionFieldGLSL, type MusicLightUniforms } from "../music-lighting.ts";
import type { CoverMipTexture } from "../cover-filtering.ts";
import { caseDetailUniforms, caseTintGLSL, CASE_INLAY, CASE_SURFACES } from "../music-case-detail.ts";

/**
 * The music scenes' own materials. The camera stands 72-140 units away behind a 3-5 degree
 * lens, so light hardly changes across a face: evaluated at its corners and interpolated it
 * is within half a step of 255 of the same light evaluated at every pixel. Everything three's
 * physical material works out per pixel (six GGX lobes, five studio reflections, ten table
 * reads, for each of the glass layers one behind another) is therefore worked out per vertex
 * here, by three's own functions, from the values of the material it stands in for. A pixel
 * keeps what does change across a face: the blurred picture behind the glass, the selection's
 * glow near the edges, the shadow where the key light reaches, and the fog.
 *
 * None of these shaders discards or takes derivatives (the translucent cover variant apart), so
 * the passes at one sample leave a tile-based GPU free to drop hidden surfaces before shading
 * them. With multisampling WebKit's Metal shaders write a sample mask, which rules that out:
 * there only the drawing order, front to back, saves the work.
 */

/** Order of the glass parts in the shelf's merged shell: the cover hides the others. */
export const SHELL_PARTS = ["Frosted_Polymer", "Ivory_Edges", "Optical_Diffuser"] as const;

const f = (value: number) => {
  const text = String(Number(value.toFixed(6)));
  return /[.e]/.test(text) ? text : `${text}.0`;
};
const F = SELECTION_FIELD;
const LEFT = MUSIC_MODEL.center.x - MUSIC_MODEL.width / 2;
const TOP = MUSIC_MODEL.center.y + MUSIC_MODEL.height / 2;

/** What every pass tells the case materials: the size it draws at, and the capture it may read. */
export type PassUniforms = {
  /** Pixels of the target being drawn. */
  viewport: THREE.IUniform<THREE.Vector2>;
  capture: THREE.IUniform<THREE.Texture | null>;
  /** Pixels of the capture. */
  captureSize: THREE.IUniform<THREE.Vector2>;
};
export const passUniforms = (): PassUniforms => ({
  viewport: { value: new THREE.Vector2(1, 1) },
  capture: { value: null },
  captureSize: { value: new THREE.Vector2(1, 1) },
});

/** The studio light and lookup table, which three hands only to its own materials. */
export type StudioUniforms = {
  envMap: THREE.IUniform<THREE.Texture | null>;
  envMapIntensity: THREE.IUniform<number>;
  envMapRotation: THREE.IUniform<THREE.Matrix3>;
};
export const studioUniforms = (): StudioUniforms => ({
  envMap: { value: null },
  envMapIntensity: { value: 1 },
  envMapRotation: { value: new THREE.Matrix3() },
});
/** The layout three derives from the height of the studio's prefiltered cube (WebGLProgram, generateCubeUVSize). */
function studioDefines(texture: THREE.Texture | null) {
  const height = (texture?.image as { height?: number } | undefined)?.height || 1024;
  const maxMip = Math.log2(height) - 2;
  return {
    USE_ENVMAP: "",
    ENVMAP_TYPE_CUBE_UV: "",
    CUBEUV_TEXEL_WIDTH: f7(1 / (3 * Math.max(2 ** maxMip, 7 * 16))),
    CUBEUV_TEXEL_HEIGHT: f7(1 / height),
    CUBEUV_MAX_MIP: `${maxMip.toFixed(1)}`,
  };
}
const f7 = (value: number) => value.toFixed(10);

// three's light and surface functions, in the vertex stage.
const LIGHTING = /* glsl */ `
#include <common>
#include <bsdfs>
#include <cube_uv_reflection_fragment>
#include <envmap_common_pars_fragment>
#include <envmap_physical_pars_fragment>
#include <lights_pars_begin>
#include <lights_physical_pars_fragment>
uniform vec2 viewport;
#ifdef CASE_CURVE
attribute vec3 caseCurve;
// The change of the normal over one pixel, as three measures it with derivatives.
float curveRoughness(const in vec3 curve, const in vec3 viewNormal, const in float depth) {
  float turn = length(curve);
  if (turn < 0.001) return 0.0;
  vec2 pixel = 2.0 * depth / (viewport * vec2(projectionMatrix[0][0], projectionMatrix[1][1]));
  float facing = max(abs(viewNormal.z), 0.05) * (viewNormal.z < 0.0 ? -1.0 : 1.0);
  vec2 across = pixel * (curve.xy - viewNormal.xy / facing * curve.z);
  vec3 change = abs(curve) / turn;
  return max(abs(across.x), abs(across.y)) * max(change.x, max(change.y, change.z));
}
#endif
PhysicalMaterial surfaceMaterial(const in vec3 color, const in vec2 finish, const in vec3 coat, const in float curve) {
  PhysicalMaterial material;
  material.diffuseColor = color;
  material.diffuseContribution = color * (1.0 - finish.y);
  material.metalness = finish.y;
  material.roughness = min(max(finish.x, 0.0525) + curve, 1.0);
  material.specularF90 = 1.0;
  material.specularColor = min(vec3(pow2((coat.z - 1.0) / (coat.z + 1.0))), vec3(1.0));
  material.specularColorBlended = mix(material.specularColor, color, finish.y);
  #ifdef USE_CLEARCOAT
    material.clearcoat = saturate(coat.x);
    material.clearcoatRoughness = min(max(coat.y, 0.0525) + curve, 1.0);
    material.clearcoatF0 = vec3(0.04);
    material.clearcoatF90 = 1.0;
  #endif
  return material;
}
// What leaves the surface of the light it received: through the glass goes the rest.
vec3 surfaceShare(const in ReflectedLight light, const in vec3 coatLight, const in PhysicalMaterial material, const in float opaque, const in vec3 underCoat) {
  vec3 outgoing = ((light.directDiffuse + light.indirectDiffuse) * opaque + light.directSpecular + light.indirectSpecular) * underCoat;
  #ifdef USE_CLEARCOAT
    outgoing += coatLight * material.clearcoat;
  #endif
  return outgoing;
}
// The key light apart (it alone casts shadows and is the first directional light), and all others.
void lightSurface(const in vec3 viewPosition, const in vec3 viewNormal, const in vec3 viewDir, const in PhysicalMaterial material,
    const in float opaque, const in vec3 underCoat, out vec3 key, out vec3 steady) {
  IncidentLight light;
  ReflectedLight sum = ReflectedLight(vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0));
  getDirectionalLightInfo(directionalLights[0], light);
  RE_Direct_Physical(light, viewPosition, viewNormal, viewDir, viewNormal, material, sum);
  key = surfaceShare(sum, clearcoatSpecularDirect, material, opaque, underCoat);
  clearcoatSpecularDirect = vec3(0.0);
  sum = ReflectedLight(vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0));
  for (int i = 1; i < NUM_DIR_LIGHTS; i++) {
    getDirectionalLightInfo(directionalLights[i], light);
    RE_Direct_Physical(light, viewPosition, viewNormal, viewDir, viewNormal, material, sum);
  }
  #if NUM_SPOT_LIGHTS > 0
  for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
    getSpotLightInfo(spotLights[i], viewPosition, light);
    RE_Direct_Physical(light, viewPosition, viewNormal, viewDir, viewNormal, material, sum);
  }
  #endif
  vec3 irradiance = ambientLightColor;
  #if NUM_HEMI_LIGHTS > 0
  for (int i = 0; i < NUM_HEMI_LIGHTS; i++) irradiance += getHemisphereLightIrradiance(hemisphereLights[i], viewNormal);
  #endif
  RE_IndirectDiffuse_Physical(irradiance, viewPosition, viewNormal, viewDir, viewNormal, material, sum);
  vec3 coatRadiance = vec3(0.0);
  #ifdef USE_CLEARCOAT
    coatRadiance = getIBLRadiance(viewDir, viewNormal, material.clearcoatRoughness);
  #endif
  RE_IndirectSpecular_Physical(getIBLRadiance(viewDir, viewNormal, material.roughness), getIBLIrradiance(viewNormal), coatRadiance,
    viewPosition, viewNormal, viewDir, viewNormal, material, sum);
  steady = surfaceShare(sum, clearcoatSpecularDirect + clearcoatSpecularIndirect, material, opaque, underCoat);
}`;

// Where a case stands and faces: shared by every vertex shader below.
const PLACE = /* glsl */ `
  vec4 placed = vec4(position, 1.0);
  vec3 turned = normal;
  vec4 origin = vec4(0.0, 0.0, 0.0, 1.0);
  #ifdef USE_INSTANCING
    placed = instanceMatrix * placed;
    turned = mat3(instanceMatrix) * turned;
    origin = instanceMatrix * origin;
  #endif
  vec4 mvPosition = modelViewMatrix * placed;
  gl_Position = projectionMatrix * mvPosition;
  vec3 worldPosition = (modelMatrix * placed).xyz;
  vec3 caseOrigin = (modelMatrix * origin).xyz;
  vec3 viewNormal = normalize(normalMatrix * turned);
  #ifdef FLIP_SIDED
    viewNormal = -viewNormal;
  #endif
  vec3 viewDir = normalize(-mvPosition.xyz);
  vec3 worldNormal = inverseTransformDirection(viewNormal, viewMatrix);`;

const SHADOW_VERTEX_PARS = /* glsl */ `
#include <shadowmap_pars_vertex>`;
const SHADOW_VERTEX = /* glsl */ `
  #if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
    vDirectionalShadowCoord[0] = directionalShadowMatrix[0] * vec4(worldPosition + worldNormal * directionalLightShadows[0].shadowNormalBias, 1.0);
  #endif`;
const SHADOW_FRAGMENT_PARS = /* glsl */ `
#include <common>
#include <packing>
uniform bool receiveShadow;
#include <shadowmap_pars_fragment>
float keyShadow() {
  #if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
    DirectionalLightShadow light = directionalLightShadows[0];
    return getShadow(directionalShadowMap[0], light.shadowMapSize, light.shadowIntensity, light.shadowBias, light.shadowRadius, vDirectionalShadowCoord[0]);
  #else
    return 1.0;
  #endif
}`;

const FOG_FRAGMENT = /* glsl */ `
  float fogFactor = smoothstep(fogNear, fogFar, vDepth);
  gl_FragColor = vec4(mix(color, fogColor, fogFactor), 1.0);`;

// The selection's light on one case (music-lighting.ts), the same for each of its vertices.
const MUSIC_VERTEX_PARS = /* glsl */ `
uniform vec3 musicColumn;
uniform vec3 musicPoolTint;
uniform float musicFocus;
uniform float musicSong;
uniform float musicCard;
${selectionFieldGLSL}`;
const MUSIC_CASE = /* glsl */ `
  vec3 fromColumn = caseOrigin - musicColumn;
  vec3 field = musicSelectionField(fromColumn);
  vec3 shade = mix(vec3(1.0), musicPoolTint, max(field.x * musicFocus, (1.0 - musicCard) * musicSong * ${f(SELECTION_SONG_SHADE)}));`;
const MUSIC_GUIDANCE = /* glsl */ `
  float laneDistance = abs(fromColumn.x);
  float laneRadius = laneDistance / 3.2;
  float coreLight = exp(-laneRadius * laneRadius * laneRadius * laneRadius);
  float spillRadius = laneDistance / 7.2;
  float spillLight = exp(-spillRadius * spillRadius * spillRadius * spillRadius);
  float rowDistance = fromColumn.z / 5.5, hotDistance = fromColumn.z / 1.1, neighborDistance = fromColumn.z / 2.4;
  float guided = 0.58 * coreLight * mix(0.12, 1.0, exp(-rowDistance * rowDistance))
    + 0.42 * spillLight * exp(-neighborDistance * neighborDistance);
  float hot = (0.58 * coreLight + 0.42 * spillLight) * exp(-hotDistance * hotDistance);
  float near = fromColumn.x / ${f(F.rimLane)};
  float rowWeight = field.y * (1.0 - field.z) * musicFocus;
  float rimWeight = max(field.z * field.y * exp(-near * near) * musicFocus, musicCard * musicSong);`;
const RIBBON_FRAGMENT = /* glsl */ `
    float reach = clamp(vPanel.z < 0.0
      ? ${f(F.reachLeft[1] / (F.reachLeft[1] - F.reachLeft[0]))} + vPanel.z * ${f(1 / (F.reachLeft[1] - F.reachLeft[0]))}
      : ${f(F.reachRight[1] / (F.reachRight[1] - F.reachRight[0]))} - vPanel.z * ${f(1 / (F.reachRight[1] - F.reachRight[0]))}, 0.0, 1.0);
    float band = clamp((${f(F.topBand[0])} - vPanel.y) * ${f(1 / (F.topBand[0] - F.topBand[1]))}, 0.0, 1.0);
    float row = reach * reach * (3.0 - 2.0 * reach) * band * band * (3.0 - 2.0 * band);`;

const litUniforms = () => THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog]) as Record<string, THREE.IUniform>;
const musicUniforms = (light: MusicLightUniforms): Record<string, THREE.IUniform> => ({
  musicColumn: light.column,
  musicPoolTint: light.poolTint,
  musicFocus: light.focus,
  musicSong: light.song,
  musicCard: { value: 0 },
});

const shellVertex = /* glsl */ `
${LIGHTING}
${SHADOW_VERTEX_PARS}
${MUSIC_VERTEX_PARS}
attribute float shellSurface;
uniform vec3 shellColor[3];
uniform vec4 shellFinish[3]; // roughness, metalness, transmission, thickness
uniform vec4 shellCoat[3]; // clearcoat, its roughness, ior, attenuation distance
uniform vec3 shellAttenuation[3];
uniform vec2 captureSize;
uniform vec3 musicScatter;
uniform float musicScatterStrength;
uniform vec3 musicRibbon;
// Centroid: a bevel is thinner than a pixel, and past its edge its steep light runs away.
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
centroid varying vec3 vTransmit;
centroid varying vec3 vBend; // where the refracted ray leaves the glass, from this pixel, and how blurred it is
centroid varying vec4 vPanel; // from the spine, below the top, along the ribbon, grazing
varying float vDepth;
flat varying vec4 vGlow; // light guided into the panel, the lit row's glint, the ribbon's and the rim's weight
flat varying vec3 vEdge; // edge scatter, its floor, the spine's grazing glint
flat varying vec3 vScatter;
flat varying vec3 vShade;
void main() {
  ${PLACE}
  int surface = int(shellSurface + 0.5);
  vec4 finish = shellFinish[surface];
  vec4 coat = shellCoat[surface];
  float curve = 0.0;
  #ifdef CASE_CURVE
    vec3 bend = caseCurve;
    #ifdef USE_INSTANCING
      bend = mat3(instanceMatrix) * bend;
    #endif
    curve = curveRoughness(normalMatrix * bend, viewNormal, -mvPosition.z);
  #endif
  PhysicalMaterial material = surfaceMaterial(shellColor[surface], finish.xy, coat.xyz, curve);
  vec3 underCoat = 1.0 - material.clearcoat * F_Schlick(material.clearcoatF0, material.clearcoatF90, saturate(dot(viewNormal, viewDir)));
  lightSurface(mvPosition.xyz, viewNormal, viewDir, material, 1.0 - finish.z, underCoat, vKey, vSteady);
  // Transmission (getIBLVolumeRefraction): everything but the captured colour itself.
  vec3 modelScale = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
  vec3 ray = normalize(refract(-normalize(cameraPosition - worldPosition), worldNormal, 1.0 / coat.z)) * finish.w * modelScale;
  vec4 leaves = projectionMatrix * viewMatrix * vec4(worldPosition + ray, 1.0);
  vec3 attenuation = exp(log(shellAttenuation[surface]) * length(ray) / coat.w);
  vec3 reflected = EnvironmentBRDF(viewNormal, viewDir, material.specularColorBlended, material.specularF90, material.roughness);
  vTransmit = finish.z * (1.0 - reflected) * material.diffuseContribution * attenuation * underCoat;
  vBend.xy = (leaves.xy / leaves.w - gl_Position.xy / gl_Position.w) * 0.5;
  // As shadeFrostedTransmission() (music-model.ts) reads its capture, whatever that one's size.
  vBend.z = max(0.0, log2(captureSize.x / ${f(FROSTED_TRANSMISSION_SCALE)}) * material.roughness * clamp(coat.z * 2.0 - 2.0, 0.0, 1.0) + log2(${f(FROSTED_TRANSMISSION_SCALE)}));
  ${SHADOW_VERTEX}
  ${MUSIC_CASE}
  ${MUSIC_GUIDANCE}
  bool cover = surface == 0, spine = surface == 1;
  vGlow = vec4(guided, cover || spine ? hot * 0.8 : 0.0, rowWeight, cover || spine ? rimWeight * musicRibbon.z : 0.0);
  vEdge = cover ? vec3(0.14, 0.003, 0.035) : spine ? vec3(0.30, 0.016, 0.18) : vec3(0.0);
  vScatter = musicScatter * musicScatterStrength;
  vShade = shade;
  vPanel = vec4(position.x - ${f(LEFT)}, ${f(TOP)} - position.y, fromColumn.x + position.x, 1.0 - saturate(abs(dot(viewNormal, viewDir))));
  vDepth = -mvPosition.z;
}`;

const E2 = Math.LOG2E;
const shellFragment = /* glsl */ `
${SHADOW_FRAGMENT_PARS}
uniform sampler2D capture;
uniform vec2 viewport;
uniform vec3 musicRibbon;
uniform vec3 fogColor;
uniform float fogNear;
uniform float fogFar;
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
centroid varying vec3 vTransmit;
centroid varying vec3 vBend;
centroid varying vec4 vPanel;
varying float vDepth;
flat varying vec4 vGlow;
flat varying vec3 vEdge;
flat varying vec3 vScatter;
flat varying vec3 vShade;
void main() {
  vec3 color = vSteady + vTransmit * textureLod(capture, gl_FragCoord.xy / viewport + vBend.xy, vBend.z).rgb;
  // The key comes from above and behind: it reaches tops and spines, never a cover's face.
  if (vKey.g > 0.0005) color += vKey * keyShadow();
  float edge = exp2(vPanel.x * ${f(-1.7 * E2)});
  float top = exp2(vPanel.y * ${f(-24 * E2)});
  color = color * (0.96 + 0.08 * vGlow.x) + vScatter * (
    vGlow.x * (vEdge.x * edge + vEdge.y) * (0.62 + vPanel.y * ${f(0.38 / MUSIC_MODEL.height)})
    + vGlow.y * (top * (0.22 + 0.78 * edge) + vEdge.z * edge * vPanel.w));
  if (vGlow.z + vGlow.w > 0.001) {
    ${RIBBON_FRAGMENT}
    row *= vGlow.z;
    color += color * (musicRibbon.x * row) + vScatter * (musicRibbon.y * row + vGlow.w * exp2(vPanel.x * ${f(-F.rimFalloff * E2)}));
  }
  color *= vShade;
  ${FOG_FRAGMENT}
}`;

/** The glass of a case: the shelf's merged shell, or one part of the lifted case or a copy. */
export function createShellMaterial(side: THREE.Side, light: MusicLightUniforms, studio: StudioUniforms, pass: PassUniforms) {
  const array = <T>(make: () => T) => ({ value: [make(), make(), make()] });
  const material = new THREE.ShaderMaterial({
    name: side === THREE.BackSide ? "MusicShellInside" : "MusicShell",
    side,
    // three draws a light's shadow of a double-sided material from both of its sides.
    shadowSide: THREE.DoubleSide,
    lights: true,
    fog: true,
    toneMapped: false,
    defines: { USE_CLEARCOAT: "", CASE_CURVE: "", ...studioDefines(studio.envMap.value) },
    uniforms: {
      ...litUniforms(),
      ...studio,
      dfgLUT: { value: null },
      ...pass,
      ...musicUniforms(light),
      musicScatter: light.scatterColor,
      musicScatterStrength: light.scatterStrength,
      musicRibbon: light.ribbonGain,
      shellColor: array(() => new THREE.Color(1, 1, 1)),
      shellFinish: array(() => new THREE.Vector4(0.4, 0, 0, 0)),
      shellCoat: array(() => new THREE.Vector4(0, 0, 1.46, 1)),
      shellAttenuation: array(() => new THREE.Color(1, 1, 1)),
    },
    vertexShader: shellVertex,
    fragmentShader: shellFragment,
  });
  return material;
}

/** Take over the values of the physical material a shell part stands in for. */
export function followShell(material: THREE.ShaderMaterial, part: number, source: THREE.MeshPhysicalMaterial, card = 0) {
  const u = material.uniforms;
  (u.shellColor.value as THREE.Color[])[part].copy(source.color);
  (u.shellFinish.value as THREE.Vector4[])[part].set(source.roughness, source.metalness, source.transmission, source.thickness);
  (u.shellCoat.value as THREE.Vector4[])[part].set(source.clearcoat, source.clearcoatRoughness, source.ior, source.attenuationDistance);
  (u.shellAttenuation.value as THREE.Color[])[part].copy(source.attenuationColor);
  u.musicCard.value = card;
}

const hardwareVertex = /* glsl */ `
${LIGHTING}
${SHADOW_VERTEX_PARS}
${MUSIC_VERTEX_PARS}
attribute float caseSurface;
attribute vec4 caseTint;
uniform vec3 caseColors[${CASE_SURFACES}];
uniform vec2 caseFinish[${CASE_SURFACES}];
uniform vec3 caseTintTheme;
uniform vec3 musicScatter;
uniform float musicScatterStrength;
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
centroid varying vec4 vPanel;
varying float vDepth;
flat varying vec2 vGlow;
flat varying vec3 vScatter;
flat varying vec3 vShade;
${caseTintGLSL}
void main() {
  ${PLACE}
  int surface = int(caseSurface + 0.5);
  vec3 color = caseColors[surface];
  if (surface == ${CASE_INLAY} && caseTint.a > 0.0) color = mix(color, caseTintThemed(caseTint.rgb, caseTintTheme), caseTint.a);
  PhysicalMaterial material = surfaceMaterial(color, caseFinish[surface], vec3(0.0, 0.0, 1.5), 0.0);
  lightSurface(mvPosition.xyz, viewNormal, viewDir, material, 1.0, vec3(1.0), vKey, vSteady);
  ${SHADOW_VERTEX}
  ${MUSIC_CASE}
  ${MUSIC_GUIDANCE}
  vGlow = vec2(mix(0.96, 1.04, guided), rowWeight);
  vScatter = musicScatter * musicScatterStrength;
  vShade = shade;
  vPanel = vec4(position.x - ${f(LEFT)}, ${f(TOP)} - position.y, fromColumn.x + position.x, 0.0);
  vDepth = -mvPosition.z;
}`;
const hardwareFragment = /* glsl */ `
${SHADOW_FRAGMENT_PARS}
uniform vec3 musicRibbon;
uniform vec3 fogColor;
uniform float fogNear;
uniform float fogFar;
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
centroid varying vec4 vPanel;
varying float vDepth;
flat varying vec2 vGlow;
flat varying vec3 vScatter;
flat varying vec3 vShade;
void main() {
  vec3 color = vSteady;
  if (vKey.g > 0.0005) color += vKey * keyShadow();
  color *= vGlow.x;
  if (vGlow.y > 0.001) {
    ${RIBBON_FRAGMENT}
    row *= vGlow.y;
    color += color * (musicRibbon.x * row) + vScatter * (musicRibbon.y * row);
  }
  color *= vShade;
  ${FOG_FRAGMENT}
}`;

/** The shelf's inlays and screws (music-case-detail.ts), lit per vertex. */
export function createHardwareMaterial(light: MusicLightUniforms, studio: StudioUniforms, pass: PassUniforms) {
  return new THREE.ShaderMaterial({
    name: "MusicHardware",
    lights: true,
    fog: true,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    defines: studioDefines(studio.envMap.value),
    uniforms: {
      ...litUniforms(),
      ...studio,
      dfgLUT: { value: null },
      viewport: pass.viewport,
      ...musicUniforms(light),
      musicScatter: light.scatterColor,
      musicScatterStrength: light.scatterStrength,
      musicRibbon: light.ribbonGain,
      ...caseDetailUniforms,
    },
    vertexShader: hardwareVertex,
    fragmentShader: hardwareFragment,
  });
}

const printVertex = /* glsl */ `
#include <common>
#include <cube_uv_reflection_fragment>
#include <envmap_common_pars_fragment>
#include <envmap_physical_pars_fragment>
#include <lights_pars_begin>
${SHADOW_VERTEX_PARS}
${MUSIC_VERTEX_PARS}
#ifdef USE_INSTANCING
attribute vec4 coverTile;
attribute vec2 coverScale;
#else
uniform vec2 coverScale;
#endif
uniform float musicPrintAmbient;
uniform vec2 viewport;
uniform float coverTileSize;
uniform float coverMaxLod;
uniform float coverAnisotropy;
uniform float coverMinLod;
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
varying vec2 vArt;
varying float vDepth;
flat varying vec4 vTile;
flat varying vec4 vFilter; // half the span of the four samples, the mip, the half texel kept from the tile's edge
flat varying float vNearEdge; // that half texel in the finer of the mip's two levels
flat varying vec3 vShade;
void main() {
  vec3 center = vec3(${f(MUSIC_COVER.x)}, ${f(MUSIC_COVER.y)}, 0.0);
  vec3 art = vec3(center.xy + (position.xy - center.xy) * coverScale, position.z);
  ${PLACE.replace("vec4(position, 1.0)", "vec4(art, 1.0)")}
  // Matte ink: three's Lambert, whose light never exceeds the printed colour.
  vec3 irradiance = ambientLightColor + getIBLIrradiance(viewNormal);
  #if NUM_HEMI_LIGHTS > 0
  for (int i = 0; i < NUM_HEMI_LIGHTS; i++) irradiance += getHemisphereLightIrradiance(hemisphereLights[i], viewNormal);
  #endif
  IncidentLight light;
  for (int i = 1; i < NUM_DIR_LIGHTS; i++) {
    getDirectionalLightInfo(directionalLights[i], light);
    irradiance += saturate(dot(viewNormal, light.direction)) * light.color;
  }
  #if NUM_SPOT_LIGHTS > 0
  for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
    getSpotLightInfo(spotLights[i], mvPosition.xyz, light);
    irradiance += saturate(dot(viewNormal, light.direction)) * light.color;
  }
  #endif
  vSteady = irradiance * RECIPROCAL_PI;
  getDirectionalLightInfo(directionalLights[0], light);
  vKey = saturate(dot(viewNormal, light.direction)) * light.color * RECIPROCAL_PI;
  ${SHADOW_VERTEX}
  ${MUSIC_CASE}
  vec3 printDistance = fromColumn / vec3(6.0, 3.35, 5.5);
  vShade = shade * mix(musicPrintAmbient, 1.0, exp(-dot(printDistance, printDistance)));
  vArt = uv;
  vDepth = -mvPosition.z;
  #ifdef USE_INSTANCING
    vTile = coverTile;
  #else
    vTile = vec4(0.0, 0.0, 1.0, 1.0);
  #endif
  // The art's footprint: how far one pixel to the right and one up move across it. It is the
  // same all over a print, so it is worked out here from the print's two sides on screen.
  vec3 side = vec3(${f(MUSIC_COVER.width)} * coverScale.x, 0.0, 0.0), rise = vec3(0.0, ${f(MUSIC_COVER.height)} * coverScale.y, 0.0);
  #ifdef USE_INSTANCING
    side = mat3(instanceMatrix) * side;
    rise = mat3(instanceMatrix) * rise;
  #endif
  vec2 pixels = 0.5 * viewport / gl_Position.w;
  vec4 across = projectionMatrix * modelViewMatrix * vec4(side, 0.0), up = projectionMatrix * modelViewMatrix * vec4(rise, 0.0);
  vec2 ndc = gl_Position.xy / gl_Position.w;
  vec2 a = (across.xy - ndc * across.w) * pixels, b = (up.xy - ndc * up.w) * pixels;
  float area = a.x * b.y - a.y * b.x;
  area = abs(area) < 1e-4 ? 1e-4 : area;
  vec2 dx = vec2(b.y, -a.y) / area, dy = vec2(-b.x, a.x) / area;
  float xLength = length(dx), yLength = length(dy);
  vec2 major = xLength >= yLength ? dx : dy;
  float majorLength = max(xLength, yLength) * coverTileSize;
  float minorLength = abs(dx.x * dy.y - dx.y * dy.x) * coverTileSize * coverTileSize / max(majorLength, 1e-6);
  float footprint = max(1.0, max(minorLength, majorLength / coverAnisotropy));
  float lod = clamp(log2(footprint), coverMinLod, coverMaxLod);
  vFilter = vec4(major * max(0.0, 1.0 - footprint / max(majorLength, 1e-6)) * 0.5, lod, 0.5 * exp2(ceil(lod)) / coverTileSize);
  vNearEdge = 0.5 * exp2(floor(lod)) / coverTileSize;
}`;
const printFragment = /* glsl */ `
${SHADOW_FRAGMENT_PARS}
uniform sampler2D map;
uniform vec3 fogColor;
uniform float fogNear;
uniform float fogFar;
centroid varying vec3 vSteady;
centroid varying vec3 vKey;
varying vec2 vArt;
varying float vDepth;
flat varying vec4 vTile;
flat varying vec4 vFilter;
flat varying float vNearEdge;
flat varying vec3 vShade;
vec4 art(const in vec2 uv) {
  return textureLod(map, vTile.xy + uv * vTile.zw, vFilter.z);
}
// Beside the picture's edge each of the two levels keeps its own half texel from it.
vec4 artLevel(const in vec2 uv, const in float inset, const in float level) {
  return textureLod(map, vTile.xy + clamp(uv, vec2(inset), vec2(1.0 - inset)) * vTile.zw, level);
}
vec4 artEdge(const in vec2 uv) {
  return mix(artLevel(uv, vNearEdge, floor(vFilter.z)), artLevel(uv, vFilter.w, ceil(vFilter.z)), fract(vFilter.z));
}
void main() {
  // Four samples along the footprint's longer axis, one where it is round.
  vec2 far = vFilter.xy, near = far / 3.0;
  vec4 ink;
  if (any(lessThan(min(vArt, 1.0 - vArt), abs(far) + vFilter.w)))
    ink = (artEdge(vArt - far) + artEdge(vArt - near) + artEdge(vArt + near) + artEdge(vArt + far)) * 0.25;
  else if (far == vec2(0.0)) ink = art(vArt);
  else ink = (art(vArt - far) + art(vArt - near) + art(vArt + near) + art(vArt + far)) * 0.25;
  #ifdef COVER_ALPHA
    // Stored colour is premultiplied; holes in the picture show the case behind it.
    ink.rgb = ink.a > 0.0 ? ink.rgb / ink.a : vec3(0.0);
    #ifdef ALPHA_TO_COVERAGE
      float coverage = smoothstep(0.025, 0.025 + fwidth(ink.a), ink.a);
      if (coverage == 0.0) discard;
    #else
      const float coverage = 1.0;
      if (ink.a < 0.025) discard;
    #endif
  #endif
  vec3 light = vSteady;
  if (vKey.g > 0.0005) light += vKey * keyShadow();
  vec3 color = ink.rgb * min(light, vec3(1.0)) * vShade;
  ${FOG_FRAGMENT}
  #ifdef COVER_ALPHA
    gl_FragColor.a = coverage;
  #endif
}`;

/** A cover's print: the shelf's instances, the lifted one or a copy's. */
export function createPrintMaterial(light: MusicLightUniforms, studio: StudioUniforms, pass: PassUniforms, translucent: boolean) {
  const material = new THREE.ShaderMaterial({
    name: translucent ? "MusicPrintCut" : "MusicPrint",
    lights: true,
    fog: true,
    toneMapped: false,
    defines: { ...studioDefines(studio.envMap.value), ...(translucent ? { COVER_ALPHA: "" } : {}) },
    uniforms: {
      ...litUniforms(),
      ...studio,
      viewport: pass.viewport,
      ...musicUniforms(light),
      musicPrintAmbient: light.printAmbient,
      map: { value: null },
      coverScale: { value: new THREE.Vector2() },
      coverTileSize: { value: 1 },
      coverMaxLod: { value: 0 },
      coverAnisotropy: { value: 1 },
      coverMinLod: { value: 0 },
    },
    vertexShader: printVertex,
    fragmentShader: printFragment,
  });
  material.onBeforeRender = (renderer) => (material.uniforms.map.value as CoverMipTexture | null)?.flush(renderer);
  return material;
}

/** Take over the picture (and song-card share) of the print a material stands in for. */
export function followPrint(material: THREE.ShaderMaterial, source: THREE.MeshLambertMaterial) {
  const u = material.uniforms, map = source.map as CoverMipTexture;
  u.map.value = map;
  // The texture owns these uniform objects; quality changes and new art write to them.
  u.coverScale.value = map.coverScale.value;
  u.coverTileSize.value = map.tileSize;
  u.coverMaxLod.value = map.mipmaps.length - 1;
  u.coverAnisotropy.value = map.coverAnisotropy.value;
  u.coverMinLod.value = map.coverMinLod.value;
  u.musicCard.value = (source.userData.musicCard as THREE.IUniform<number> | undefined)?.value ?? 0;
}

/**
 * The floor is fogged out completely over most of the picture; there its light need not be
 * worked out at all, as only the fog's colour remains.
 */
export function createFloorMaterial(source: THREE.MeshStandardMaterial) {
  const material = source.clone();
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
      if (vFogDepth >= fogFar) { gl_FragColor = vec4(fogColor, 1.0); return; }`);
  };
  material.customProgramCacheKey = () => "music-floor-fogged";
  return material;
}

/** Uniforms a redirected material reads its transmission from. */
type Redirect = {
  transmission: THREE.IUniform<number>;
  thickness: THREE.IUniform<number>;
  attenuationDistance: THREE.IUniform<number>;
  attenuationColor: THREE.IUniform<THREE.Color>;
  transmissionSamplerMap: THREE.IUniform<THREE.Texture | null>;
  transmissionSamplerSize: THREE.IUniform<THREE.Vector2>;
};
const redirects = new WeakMap<THREE.Material, Redirect>();
/**
 * A transmissive material of three's that reads the pipeline's capture: the thin bevels of a
 * lifted case, which are shaded per pixel. To three it transmits nothing, so three draws it
 * with the transparent objects and makes no capture of its own.
 */
export function redirectTransmission(source: THREE.MeshPhysicalMaterial, pass: PassUniforms) {
  const material = source.clone();
  const uniforms: Redirect = {
    transmission: { value: 0 },
    thickness: { value: 0 },
    attenuationDistance: { value: 1 },
    attenuationColor: { value: new THREE.Color() },
    transmissionSamplerMap: pass.capture,
    transmissionSamplerSize: { value: new THREE.Vector2() },
  };
  redirects.set(material, uniforms);
  material.transmission = 0;
  material.defines = { ...source.defines, USE_TRANSMISSION: "" };
  material.onBeforeRender = source.onBeforeRender;
  material.onBeforeCompile = (shader, renderer) => {
    source.onBeforeCompile.call(source, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
  };
  material.customProgramCacheKey = () => `${source.customProgramCacheKey()}-own-capture`;
  return material;
}
export function followRedirect(material: THREE.MeshPhysicalMaterial, source: THREE.MeshPhysicalMaterial, capture: THREE.Vector2) {
  const uniforms = redirects.get(material)!;
  for (const key of ["roughness", "metalness", "clearcoat", "clearcoatRoughness", "ior", "opacity"] as const) material[key] = source[key];
  material.color.copy(source.color);
  uniforms.transmission.value = source.transmission;
  uniforms.thickness.value = source.thickness;
  uniforms.attenuationDistance.value = source.attenuationDistance;
  uniforms.attenuationColor.value.copy(source.attenuationColor);
  uniforms.transmissionSamplerSize.value.copy(capture);
}
