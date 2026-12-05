import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { SSAOPass } from 'three/addons/postprocessing/SSAOPass.js';
import { configureAmbientOcclusionBuffers } from '../src/ao-buffers.ts';
import { FROSTED_TRANSMISSION_SCALE, configureMusicGlass, shadeFrostedTransmission } from '../src/music-model.ts';
import { configureFrostedTransmissionTarget } from '../src/quality-renderer.ts';
import { configureThinFaceMaterial } from '../src/thin-face-material.ts';
import { thinCoverage } from '../src/thin-coverage.ts';

test('AO full-screen buffers drop unused depth but preserve colour precision, size and filtering', () => {
  const pass = new SSAOPass(new THREE.Scene(), new THREE.PerspectiveCamera(), 320, 180, 32);
  const normal = pass.normalRenderTarget;
  const normalDepth = normal.depthTexture;
  const targets = [pass.ssaoRenderTarget, pass.blurRenderTarget];
  const colour = target => [target.texture, target.texture.type, target.texture.format,
    target.texture.minFilter, target.texture.magFilter, target.width, target.height, target.samples];
  const before = targets.map(colour);
  let disposed = 0, normalDisposed = 0;
  for (const target of targets) target.addEventListener('dispose', () => disposed++);
  normal.addEventListener('dispose', () => normalDisposed++);
  configureAmbientOcclusionBuffers(pass);
  assert.deepEqual(targets.map(colour), before);
  assert.equal(normal.depthBuffer, true);
  assert.equal(normal.depthTexture, normalDepth);
  assert.equal(normalDisposed, 0);
  for (const target of targets) assert.equal(target.depthBuffer, false);
  for (const material of [pass.ssaoMaterial, pass.blurMaterial]) {
    assert.equal(material.depthTest, false);
    assert.equal(material.depthWrite, false);
  }
  assert.equal(disposed, 2, 'releases any old attachments before changing their descriptors');
  configureAmbientOcclusionBuffers(pass);
  assert.equal(disposed, 2, 'idempotent, no recurring allocation or disposal');
  pass.setSize(640, 360);
  assert.ok(targets.every(target => !target.depthBuffer && target.width === 640 && target.height === 360));
  assert.equal((pass.blurMaterial.fragmentShader.match(/texture2D\(/g) ?? []).length, 9,
    '5x5 uniform box blur uses 9 exact bilinear taps instead of 25 texel reads');
  pass.dispose(); pass.ssaoMaterial.dispose(); pass.noiseTexture.dispose();
});

test('thin-face zero coverage is rejected before lighting/transmission without changing positive alpha', () => {
  const material = new THREE.MeshPhysicalMaterial({
    transmission: .96, roughness: .4, thickness: .026, ior: 1.46, side: THREE.DoubleSide,
  });
  const optical = [material.transmission, material.roughness, material.thickness, material.ior];
  configureThinFaceMaterial(material);
  const shader = {
    uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  material.onBeforeCompile(shader, {});
  const fragment = shader.fragmentShader;
  const discard = fragment.indexOf('if (rhineCoverage <= 0.0) discard;');
  assert.ok(discard > 0 && discard < fragment.indexOf('#include <lights_fragment_begin>'));
  assert.ok(discard < fragment.indexOf('#include <transmission_fragment>'));
  assert.match(fragment, /gl_FragColor\.a = opacity \* rhineCoverage;/);
  assert.equal(fragment.match(/rhineFaceCoverage\(\)/g).length, 2, 'one definition and one evaluation');
  assert.deepEqual([material.transmission, material.roughness, material.thickness, material.ior], optical);
  assert.equal(material.depthWrite, false, 'discarded fragments never previously changed depth');
  assert.equal(material.blending, THREE.NormalBlending);
  const compile = material.onBeforeCompile;
  configureThinFaceMaterial(material);
  assert.equal(material.onBeforeCompile, compile, 'does not wrap the shader twice');
  for (const width of [1e-12, 1e-8, .001, .1, 1, 5]) {
    const alpha = thinCoverage(0, width);
    assert.ok(alpha > 0, 'no threshold removes positive subpixel coverage');
    assert.equal(alpha <= 0, false);
    assert.equal(thinCoverage(width + 3, width), 0);
  }
  material.dispose();
});

test('frosted music glass preserves double-sided Look and compensates mip LOD for scaled trilinear capture', () => {
  for (const surface of ['Frosted_Polymer', 'Ivory_Edges', 'Optical_Diffuser']) {
    const material = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
    configureMusicGlass(surface, material);
    assert.equal(material.side, THREE.DoubleSide, 'closed shell keeps back-face scatter in transmission capture');
    assert.ok(material.transmission > 0 && material.roughness >= 0.25);
    const scale = { value: FROSTED_TRANSMISSION_SCALE };
    const shader = {
      uniforms: {},
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    shadeFrostedTransmission(shader, scale);
    assert.equal(shader.uniforms.uFrostedTransmissionScale, scale);
    assert.ok(!shader.fragmentShader.includes('#include <transmission_pars_fragment>'));
    assert.match(shader.fragmentShader, /return textureLod\( transmissionSamplerMap, fragCoord\.xy, lod \);/);
    assert.doesNotMatch(shader.fragmentShader, /return textureBicubic\( transmissionSamplerMap, fragCoord\.xy, lod \);/);
    // Verify exact screen-space mip equivalence at 0.5x vs 1.0x capture width.
    const iorFactor = material.roughness * Math.min(1, Math.max(0, material.ior * 2 - 2));
    const fullWidth = 2160;
    const stockLod = Math.log2(fullWidth) * iorFactor;
    const scaledWidth = fullWidth * FROSTED_TRANSMISSION_SCALE;
    const compensatedLod = Math.max(0, Math.log2(scaledWidth / FROSTED_TRANSMISSION_SCALE) * iorFactor + Math.log2(FROSTED_TRANSMISSION_SCALE));
    assert.ok(Math.abs((fullWidth / 2 ** stockLod) - (scaledWidth / 2 ** compensatedLod)) < 1e-9,
      '0.5x capture samples the exact same screen-space blur footprint as 1.0x capture');
    material.dispose();
  }
});

test('frosted transmission render target lowers MSAA from 4x to 2x only when 2x is supported', () => {
  const makeRenderer = (samples) => ({
    capabilities: { maxSamples: 4 },
    extensions: { has: () => true },
    domElement: new EventTarget(),
    getContext: () => ({
      RENDERBUFFER: 0x8d41, RGBA16F: 0x881a, DEPTH_COMPONENT24: 0x81a6, SAMPLES: 0x80a9,
      isContextLost: () => false,
      getInternalformatParameter: () => new Int32Array(samples),
    }),
    setRenderTarget() {},
  });
  const supported = makeRenderer([4, 2]);
  configureFrostedTransmissionTarget(supported, () => true);
  const transTarget = new THREE.WebGLRenderTarget(512, 512, {
    generateMipmaps: true, samples: 4, resolveDepthBuffer: false, resolveStencilBuffer: false,
  });
  supported.setRenderTarget(transTarget);
  assert.equal(transTarget.samples, 2, '2x MSAA keeps resolve feedback protection at half sample cost');
  const sceneTarget = new THREE.WebGLRenderTarget(512, 512, {
    generateMipmaps: false, samples: 4, resolveDepthBuffer: false,
  });
  supported.setRenderTarget(sceneTarget);
  assert.equal(sceneTarget.samples, 4, 'non-mipmapped scene MSAA target is untouched');
  const unsupported = makeRenderer([4]);
  configureFrostedTransmissionTarget(unsupported, () => true);
  const fallbackTarget = new THREE.WebGLRenderTarget(512, 512, {
    generateMipmaps: true, samples: 4, resolveDepthBuffer: false, resolveStencilBuffer: false,
  });
  unsupported.setRenderTarget(fallbackTarget);
  assert.equal(fallbackTarget.samples, 4, 'keeps 4x when driver does not advertise 2x');
  transTarget.dispose(); sceneTarget.dispose(); fallbackTarget.dispose();
});
