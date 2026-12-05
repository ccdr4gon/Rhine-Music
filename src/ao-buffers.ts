import { LinearFilter } from "three";
import type { SSAOPass } from "three/addons/postprocessing/SSAOPass.js";

const STOCK_BLUR_LOOP = /float result = 0\.0;\s*for \( int i = - 2; i <= 2; i \+\+ \) \{\s*for \( int j = - 2; j <= 2; j \+\+ \) \{\s*vec2 offset = \( vec2\( float\( i \), float\( j \) \) \) \* texelSize;\s*result \+= texture2D\( tDiffuse, vUv \+ offset \)\.r;\s*\}\s*\}\s*gl_FragColor = vec4\( vec3\( result \/ \( 5\.0 \* 5\.0 \) \), 1\.0 \);/;

const BILINEAR_BLUR_SUM = `vec2 s15 = texelSize * 1.5;
			float result = texture2D( tDiffuse, vUv ).r
				+ 2.0 * (
					texture2D( tDiffuse, vUv + vec2( s15.x, 0.0 ) ).r +
					texture2D( tDiffuse, vUv - vec2( s15.x, 0.0 ) ).r +
					texture2D( tDiffuse, vUv + vec2( 0.0, s15.y ) ).r +
					texture2D( tDiffuse, vUv - vec2( 0.0, s15.y ) ).r
				)
				+ 4.0 * (
					texture2D( tDiffuse, vUv + s15 ).r +
					texture2D( tDiffuse, vUv - s15 ).r +
					texture2D( tDiffuse, vUv + vec2( s15.x, -s15.y ) ).r +
					texture2D( tDiffuse, vUv + vec2( -s15.x, s15.y ) ).r
				);
			gl_FragColor = vec4( vec3( result * 0.04 ), 1.0 );`;

/**
 * SSAO's two scalar-image passes draw a full-screen triangle, with no scene
 * geometry or depth consumer. Three creates depth attachments for them by
 * default. Keep their RGBA16F colour, resolution and filters exactly as before;
 * only the normal/depth pass needs a depth attachment.
 *
 * ssaoRenderTarget already uses LinearFilter, so the unweighted 5x5 blur sum
 * equals 9 bilinear taps (center + 4 axis pairs + 4 corner quads).
 */
export function configureAmbientOcclusionBuffers(pass: SSAOPass) {
  for (const target of [pass.ssaoRenderTarget, pass.blurRenderTarget]) {
    if (!target.depthBuffer) continue;
    target.dispose();
    target.depthBuffer = false;
  }
  for (const material of [pass.ssaoMaterial, pass.blurMaterial]) {
    material.depthTest = false;
    material.depthWrite = false;
  }
  if (
    pass.ssaoRenderTarget.texture.minFilter === LinearFilter &&
    pass.ssaoRenderTarget.texture.magFilter === LinearFilter &&
    STOCK_BLUR_LOOP.test(pass.blurMaterial.fragmentShader)
  ) {
    pass.blurMaterial.fragmentShader = pass.blurMaterial.fragmentShader.replace(STOCK_BLUR_LOOP, BILINEAR_BLUR_SUM);
    pass.blurMaterial.needsUpdate = true;
  }
}
