import * as THREE from "three";
import type { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import type { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import type { CoverMipTexture } from "../cover-filtering.ts";
import type { MusicLightUniforms } from "../music-lighting.ts";
import { FROSTED_TRANSMISSION_SCALE } from "../music-model.ts";
import type { RenderQuality } from "../render-quality.ts";
import { shellGeometry } from "./case-geometry.ts";
import {
  SHELL_PARTS, createFloorMaterial, createHardwareMaterial, createPrintMaterial, createShellMaterial, followPrint, followRedirect,
  followShell, passUniforms, redirectTransmission, studioUniforms, type PassUniforms,
} from "./case-materials.ts";
import {
  ScreenPass, gatherSourceFragment, occlusionBlurFragment, occlusionFragment, occlusionKernel, occlusionNoise, pictureFragment,
} from "./post.ts";

/**
 * The music scenes' renderer, in place of the effect composer's chain. three.js still draws
 * (its WebGL state, programs, lights and shadow map); what is drawn, with which shader, into
 * which target and in which order is decided here. The scene graph of scene.ts stays the only
 * description of the picture: every frame the meshes below take over the transforms, material
 * values and textures of the ones they stand in for.
 *
 * A frame:
 *   shape    depth and normals at one sample, with the key light's shadow map before it
 *   behind   what the glass is seen against, half size: the opaque things, then the inner
 *            sides of the glass in front of those
 *   picture  the multisampled scene: glass, metal, prints, floor, each front to back
 *   light    ambient occlusion from the shape, and the half-size picture wide blurs read
 *   display  occlusion, depth of field, tone and the display's colours in one pass
 *
 * What the old chain spent most on is gone: the same cases drawn five times over, eighty reads
 * of full-size pictures per pixel, and glass lit per pixel under other glass.
 */

export type MusicSource = {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  key: THREE.DirectionalLight;
  floor: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  stars?: THREE.Object3D;
  /** The shelf's instanced parts by surface name, all sharing one matrix buffer. */
  shelf: ReadonlyMap<string, THREE.InstancedMesh>;
  prints: THREE.InstancedMesh;
  /** The lifted case, and the copies on their way back. */
  model: THREE.Group;
  light: MusicLightUniforms;
  /** The depth-of-field uniforms scene.ts keeps (depth-of-field.ts). */
  lens: Record<string, THREE.IUniform>;
  smaa: SMAAPass;
  output: OutputPass;
};

type Frame = {
  copies: readonly THREE.Group[];
  /** Shelf cases in view, first in the shared buffer; those after them only cast shadows. */
  shown: number;
  casting: number;
  occlusion: { radius: number; min: number; max: number; strength: number } | null;
  /** A frame behind the loading screen: one of everything, shown or not, its prints with holes or without. */
  warm?: { holes: boolean };
};

/** What three keeps for a render target. */
type TargetObjects = {
  __webglFramebuffer: WebGLFramebuffer;
  __webglDepthbuffer?: WebGLRenderbuffer;
  __webglMultisampledFramebuffer?: WebGLFramebuffer;
  __webglDepthRenderbuffer: WebGLRenderbuffer;
};

const CASTERS = 16;
const HARDWARE = "Music_Case_Hardware";

/** One lifted case or returning copy, as the passes draw it. */
class CaseStage {
  readonly front: THREE.Mesh;
  /** The inner sides, as the picture sees them where the case's thinnest faces are left to its strips. */
  readonly inner: THREE.Mesh;
  /** The inner sides as the glass before them sees them. */
  readonly back: THREE.Mesh;
  readonly shape: THREE.Mesh;
  readonly print: THREE.Mesh;
  readonly strips: { source: THREE.Mesh; mesh: THREE.Mesh }[] = [];
  readonly own: THREE.Object3D[] = [];
  readonly labels: THREE.Object3D[] = [];
  private readonly shells: { part: number; mesh: THREE.Mesh }[] = [];
  private readonly cover?: THREE.Mesh;
  private readonly prints: [THREE.ShaderMaterial, THREE.ShaderMaterial];

  constructor(
    readonly group: THREE.Group,
    shell: THREE.BufferGeometry,
    outline: THREE.BufferGeometry,
    shapeMaterial: THREE.Material,
    source: MusicSource,
    studio: ReturnType<typeof studioUniforms>,
    private readonly outside: PassUniforms,
    inside: PassUniforms,
    any: PassUniforms,
  ) {
    const mesh = (geometry: THREE.BufferGeometry, material: THREE.Material) => {
      const made = new THREE.Mesh(geometry, material);
      made.frustumCulled = false;
      made.matrixAutoUpdate = made.matrixWorldAutoUpdate = false;
      made.receiveShadow = true;
      return made;
    };
    this.front = mesh(shell, createShellMaterial(THREE.FrontSide, source.light, studio, outside));
    this.inner = mesh(shell, createShellMaterial(THREE.BackSide, source.light, studio, outside));
    this.back = mesh(shell, createShellMaterial(THREE.BackSide, source.light, studio, inside));
    this.shape = mesh(outline, shapeMaterial);
    this.prints = [createPrintMaterial(source.light, studio, any, false), createPrintMaterial(source.light, studio, any, true)];
    for (const child of group.children as THREE.Mesh[]) {
      const part = (SHELL_PARTS as readonly string[]).indexOf(child.userData.surface);
      if (child.userData.albumCover) this.cover = child;
      else if (child.userData.printedLabel) this.labels.push(child);
      else if (part >= 0 && child.userData.thinFaceCoverage) {
        this.strips.push({ source: child, mesh: mesh(child.geometry, redirectTransmission(child.material as THREE.MeshPhysicalMaterial, outside)) });
      } else if (part >= 0) this.shells.push({ part, mesh: child });
      else this.own.push(child);
    }
    this.print = mesh(this.cover?.geometry ?? shell, this.prints[0]);
  }

  follow(multisampled: boolean, warm: Frame["warm"]) {
    const world = this.group.matrixWorld;
    for (const mesh of [this.front, this.inner, this.back, this.shape, this.print]) mesh.matrixWorld.copy(world);
    for (const { part, mesh } of this.shells) {
      const material = mesh.material as THREE.MeshPhysicalMaterial;
      const card = (mesh.userData.songCard as THREE.IUniform<number> | undefined)?.value ?? 0;
      for (const shell of [this.front, this.inner, this.back]) followShell(shell.material as THREE.ShaderMaterial, part, material, card);
    }
    for (const { source, mesh } of this.strips) {
      mesh.matrixWorld.copy(source.matrixWorld);
      followRedirect(mesh.material as THREE.MeshPhysicalMaterial, source.material as THREE.MeshPhysicalMaterial, this.outside.captureSize.value);
    }
    if (this.cover) {
      this.print.visible = this.cover.visible || Boolean(warm);
      followPrintChoice(this.print, this.prints, this.cover.material as THREE.MeshLambertMaterial, multisampled, warm);
    }
  }

  materials() {
    return [this.front.material, this.inner.material, this.back.material, ...this.prints, ...this.strips.map((strip) => strip.mesh.material)] as THREE.Material[];
  }
  dispose() {
    for (const material of this.materials()) material.dispose();
  }
}

/** The print's shader for its picture: only one with holes needs an alpha test. */
function followPrintChoice(mesh: THREE.Mesh, [opaque, cut]: readonly [THREE.ShaderMaterial, THREE.ShaderMaterial], source: THREE.MeshLambertMaterial, multisampled: boolean, warm: Frame["warm"]) {
  const material = (warm ? warm.holes : (source.map as CoverMipTexture).translucent) ? cut : opaque;
  if (material === cut && cut.alphaToCoverage !== multisampled) {
    cut.alphaToCoverage = multisampled;
    cut.needsUpdate = true;
  }
  followPrint(material, source);
  mesh.material = material;
}

function target(type: THREE.TextureDataType, options: THREE.RenderTargetOptions = {}) {
  return new THREE.WebGLRenderTarget(1, 1, { type, depthBuffer: false, stencilBuffer: false, resolveDepthBuffer: false, ...options });
}

export class MusicPipeline {
  private readonly stage = new THREE.Scene();
  private readonly studio = studioUniforms();
  // What each pass tells the shaders. Prints and metal are drawn in several, so theirs changes.
  private readonly outside = passUniforms();
  private readonly inside = passUniforms();
  private readonly any = passUniforms();

  private readonly shape = target(THREE.UnsignedByteType, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: true,
    resolveDepthBuffer: true,
    depthTexture: Object.assign(new THREE.DepthTexture(1, 1, THREE.UnsignedIntType), { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }),
  });
  private readonly backdrop = target(THREE.HalfFloatType, { depthBuffer: true, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  private readonly behind = target(THREE.HalfFloatType, { depthBuffer: true, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  private readonly picture = target(THREE.HalfFloatType, { depthBuffer: true });
  private readonly occlusion = target(THREE.UnsignedByteType, { format: THREE.RedFormat });
  private readonly softOcclusion = target(THREE.UnsignedByteType, { format: THREE.RedFormat });
  private readonly gather = target(THREE.HalfFloatType);
  // The linear picture and the smoothed one, for SMAA; unused with multisampling.
  private readonly linear = [target(THREE.HalfFloatType), target(THREE.HalfFloatType)] as const;

  private readonly shapeMaterial = new THREE.MeshNormalMaterial();
  private readonly casterMaterial = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  private readonly floor: THREE.Mesh;
  private readonly shelfShell: THREE.InstancedMesh;
  private readonly shelfInside: THREE.InstancedMesh;
  private readonly shelfShape: THREE.InstancedMesh;
  private readonly shelfCasters: THREE.InstancedMesh;
  private readonly caseCasters: THREE.InstancedMesh;
  private readonly hardware: THREE.InstancedMesh;
  private readonly hardwareInside: THREE.InstancedMesh;
  private readonly prints: THREE.InstancedMesh;
  private readonly printMaterials: [THREE.ShaderMaterial, THREE.ShaderMaterial];
  private readonly wholeShell: THREE.BufferGeometry;
  /** The shell and the print, which stands a hair in front of it: what the shape pass draws. */
  private readonly outline: THREE.BufferGeometry;
  private readonly liftedShell: THREE.BufferGeometry;
  private readonly cases = new Map<THREE.Group, CaseStage>();
  private readonly last: THREE.Mesh;

  private readonly occlusionPass: ScreenPass;
  private readonly occlusionBlur: ScreenPass;
  private readonly gatherPass: ScreenPass;
  private readonly displayPass: ScreenPass;
  private readonly clearColor = new THREE.Color();
  private readonly noise = occlusionNoise();
  private quality?: RenderQuality;
  private kernel = 0;
  private width = 1;
  private height = 1;

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly source: MusicSource) {
    const { shelf, model, light, lens } = source;
    this.stage.matrixWorldAutoUpdate = false;
    this.studio.envMap.value = source.scene.environment;
    const part = (name: string) => shelf.get(name)!;
    const parts = SHELL_PARTS.map((name, surface) => ({ geometry: part(name).geometry, surface }));
    this.wholeShell = shellGeometry(parts);
    this.outline = shellGeometry([...parts, { geometry: source.prints.geometry, surface: 0 }]);
    const lifted = (name: string) => (model.children as THREE.Mesh[]).find((child) => child.userData.surface === name && !child.userData.thinFaceCoverage)!.geometry;
    this.liftedShell = shellGeometry(SHELL_PARTS.map((name, surface) => ({ geometry: lifted(name), surface })));

    const matrices = part(SHELL_PARTS[0]).instanceMatrix;
    const instanced = (geometry: THREE.BufferGeometry, material: THREE.Material, buffer = matrices) => {
      const mesh = new THREE.InstancedMesh(geometry, material, 0);
      mesh.instanceMatrix = buffer;
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
      mesh.receiveShadow = true;
      return mesh;
    };
    this.shelfShell = instanced(this.wholeShell, createShellMaterial(THREE.FrontSide, light, this.studio, this.outside));
    this.shelfInside = instanced(this.wholeShell, createShellMaterial(THREE.BackSide, light, this.studio, this.inside));
    this.shelfShape = instanced(this.outline, this.shapeMaterial);
    // Screws and inlays cover a few pixels and carry sharp highlights: the picture keeps their
    // own material. What the glass blurs behind it does with light from their corners.
    this.hardware = instanced(part(HARDWARE).geometry, part(HARDWARE).material as THREE.Material);
    this.hardwareInside = instanced(part(HARDWARE).geometry, createHardwareMaterial(light, this.studio, this.inside));
    this.printMaterials = [createPrintMaterial(light, this.studio, this.any, false), createPrintMaterial(light, this.studio, this.any, true)];
    this.prints = instanced(source.prints.geometry, this.printMaterials[0]);
    this.floor = new THREE.Mesh(source.floor.geometry, createFloorMaterial(source.floor.material));
    Object.assign(this.floor, { receiveShadow: true, frustumCulled: false, matrixAutoUpdate: false, matrixWorldAutoUpdate: false });

    // The diffuser alone casts shadows. Its instances exist for the shadow map only: drawn
    // before the first pass, counted out of it.
    const diffuser = part("Optical_Diffuser").geometry;
    this.shelfCasters = instanced(diffuser, this.casterMaterial);
    this.caseCasters = instanced(diffuser, this.casterMaterial, new THREE.InstancedBufferAttribute(new Float32Array(CASTERS * 16), 16));
    this.caseCasters.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (const caster of [this.shelfCasters, this.caseCasters]) {
      caster.castShadow = true;
      caster.userData.casting = 0;
      caster.onBeforeShadow = () => { caster.count = caster.userData.casting as number; };
      caster.onAfterShadow = () => {
        caster.count = 0;
        // Only its depth is read. The last to be drawn says so: the map's colour never leaves the GPU's tiles.
        if (caster !== this.caseCasters) return;
        const gl = renderer.getContext() as WebGL2RenderingContext;
        gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
      };
    }

    // Nothing reads the depth of the pictures either. Said while a target is still being drawn,
    // a tile-based GPU never writes it to memory; three only says it after the resolve. Taken
    // off as well, because newer WebKit clears a depth so given up before it lets the resolve
    // read its framebuffer; draw() puts it back.
    this.last = new THREE.Mesh(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(9), 3)), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, colorWrite: false }));
    this.last.geometry.setDrawRange(0, 0);
    this.last.frustumCulled = false;
    this.last.onAfterRender = () => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.DEPTH_ATTACHMENT]);
      if (this.objects(renderer.getRenderTarget()!).__webglMultisampledFramebuffer) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
    };

    const lensRange = { value: new THREE.Vector2(source.camera.near, source.camera.far) };
    const depth = { value: this.shape.depthTexture };
    this.occlusionPass = new ScreenPass("MusicOcclusion", {
      tDepth: depth, tNormal: { value: this.shape.texture }, tNoise: { value: this.noise }, lensRange,
      kernel: { value: [] }, lensSlope: { value: new THREE.Vector2() }, kernelRadius: { value: 0 }, occluder: { value: new THREE.Vector2() },
    }, occlusionFragment, { KERNEL_SIZE: 32 });
    this.occlusionBlur = new ScreenPass("MusicOcclusionBlur", { tOcclusion: { value: this.occlusion.texture }, strength: { value: 1 } }, occlusionBlurFragment);
    const focal = Object.fromEntries(["focus", "aperture", "maxblur", "focalRange", "focalLean", "focalSlope", "focalPoint", "focalRow", "focalLane",
      "focalGuard", "focalBoxes", "focalBoxWeights"].map((name) => [name, lens[name]]));
    const seen = { tDepth: depth, lensRange, tColor: { value: this.picture.texture }, tOcclusion: { value: this.softOcclusion.texture }, ...focal };
    this.gatherPass = new ScreenPass("MusicGatherSource", seen, gatherSourceFragment);
    this.displayPass = new ScreenPass("MusicDisplay", { ...seen, tGather: { value: this.gather.texture } }, pictureFragment);
    this.useProvokingVertex();
    renderer.domElement.addEventListener("webglcontextrestored", () => this.useProvokingVertex());
  }

  /**
   * Metal and Direct3D take a flat value from a triangle's first corner, WebGL from its last:
   * the browser rewrites every index buffer drawn with one, unless told that either will do.
   * Every flat value here is the same at all three corners.
   */
  private useProvokingVertex() {
    const extension = this.renderer.getContext().getExtension("WEBGL_provoking_vertex") as { provokingVertexWEBGL(mode: number): void; FIRST_VERTEX_CONVENTION_WEBGL: number } | null;
    extension?.provokingVertexWEBGL(extension.FIRST_VERTEX_CONVENTION_WEBGL);
  }

  /** The picture's size in pixels, its samples and the quality settings. */
  configure(width: number, height: number, samples: number, quality: RenderQuality) {
    this.width = width;
    this.height = height;
    this.quality = quality;
    if (this.picture.samples !== samples) {
      this.picture.dispose();
      this.picture.samples = samples;
    }
    // Mips blur what the glass shows, but not the steps of a cover's edge that is almost level.
    const captureSamples = Math.min(samples, 2);
    const share = quality.transmission * FROSTED_TRANSMISSION_SCALE;
    for (const capture of [this.backdrop, this.behind]) if (capture.samples !== captureSamples) {
      capture.dispose();
      capture.samples = captureSamples;
    }
    const scaled = (scale: number) => [Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale))] as const;
    this.picture.setSize(width, height);
    this.shape.setSize(width, height);
    for (const capture of [this.backdrop, this.behind]) capture.setSize(...scaled(share));
    for (const occlusion of [this.occlusion, this.softOcclusion]) occlusion.setSize(...scaled(quality.aoResolution / 2));
    this.gather.setSize(...scaled(0.5));
    for (const linear of this.linear) linear.setSize(width, height);
    this.inside.capture.value = this.backdrop.texture;
    this.outside.capture.value = this.behind.texture;
    for (const pass of [this.inside, this.outside]) pass.captureSize.value.set(this.behind.width, this.behind.height);
    this.inside.viewport.value.set(this.behind.width, this.behind.height);
    this.outside.viewport.value.set(width, height);
    const define = (pass: ScreenPass, name: string, on: boolean) => {
      if (name in pass.material.defines === on) return;
      if (on) pass.material.defines[name] = "";
      else delete pass.material.defines[name];
      pass.material.needsUpdate = true;
    };
    for (const pass of [this.gatherPass, this.displayPass]) define(pass, "OCCLUSION", quality.aoSamples > 0);
    define(this.displayPass, "DEPTH_OF_FIELD", quality.depthOfField > 0);
    if (quality.aoSamples && this.kernel !== quality.aoSamples) {
      this.kernel = quality.aoSamples;
      this.occlusionPass.material.defines.KERNEL_SIZE = this.kernel;
      this.occlusionPass.material.uniforms.kernel.value = occlusionKernel(this.kernel);
      this.occlusionPass.material.needsUpdate = true;
    }
  }

  /** Sizes for the diagnostics beside the canvas. */
  describe() {
    return {
      pipeline: "music",
      transmission: this.behind.width / this.picture.width,
      aoWidth: this.occlusion.width,
      aoHeight: this.occlusion.height,
    };
  }

  /** Give up the targets' memory (a hidden window); configure() brings them back. */
  release() {
    for (const target of this.targets()) target.setSize(1, 1);
  }

  private targets() {
    return [this.shape, this.backdrop, this.behind, this.picture, this.occlusion, this.softOcclusion, this.gather, ...this.linear];
  }

  /** The shadow map was switched on or off: three does not notice by itself. */
  chooseProgramsAgain() {
    for (const material of this.materials()) material.needsUpdate = true;
  }

  private materials() {
    const own = [this.shelfShell, this.shelfInside, this.hardwareInside, this.floor].map((mesh) => mesh.material as THREE.Material);
    return [...own, ...this.printMaterials, ...[...this.cases.values()].flatMap((stage) => stage.materials())];
  }

  private stageOf(group: THREE.Group) {
    let stage = this.cases.get(group);
    if (!stage) {
      stage = new CaseStage(group, this.liftedShell, this.outline, this.shapeMaterial, this.source, this.studio, this.outside, this.inside, this.any);
      this.cases.set(group, stage);
    }
    return stage;
  }

  /** Bring everything drawn in step with the scene graph. */
  private follow(frame: Frame) {
    const { source, stage } = this, { scene, shelf } = source, { warm } = frame;
    scene.updateMatrixWorld();
    stage.environment = scene.environment;
    stage.environmentIntensity = scene.environmentIntensity;
    stage.fog = scene.fog;
    this.studio.envMap.value = scene.environment;
    this.studio.envMapIntensity.value = scene.environmentIntensity;
    const multisampled = this.picture.samples > 1;
    SHELL_PARTS.forEach((name, part) => {
      const material = shelf.get(name)!.material as THREE.MeshPhysicalMaterial;
      followShell(this.shelfShell.material as THREE.ShaderMaterial, part, material);
      followShell(this.shelfInside.material as THREE.ShaderMaterial, part, material);
    });
    const shelfVisible = shelf.get(SHELL_PARTS[0])!.visible;
    const shown = warm ? 1 : shelfVisible ? frame.shown : 0;
    // Hidden when empty, or three would still choose (and at first build) their programs.
    const fill = (mesh: THREE.InstancedMesh, count: number) => { mesh.visible = (mesh.count = count) > 0; };
    for (const mesh of [this.shelfShell, this.shelfInside, this.shelfShape, this.hardware, this.hardwareInside]) fill(mesh, shown);
    fill(this.prints, warm || source.prints.visible ? shown : 0);
    followPrintChoice(this.prints, this.printMaterials, source.prints.material as THREE.MeshLambertMaterial, multisampled, warm);
    this.floor.matrixWorld.copy(source.floor.matrixWorld);
    (this.floor.material as THREE.MeshStandardMaterial).color.copy(source.floor.material.color);

    const groups = [source.model, ...frame.copies].filter((group) => group.visible || warm);
    for (const [group, made] of this.cases) if (group !== source.model && !frame.copies.includes(group)) {
      made.dispose();
      this.cases.delete(group);
    }
    const stages = groups.map((group) => this.stageOf(group));
    for (const made of stages) made.follow(multisampled, warm);
    // Nearest first, so the ones behind are hidden before they are shaded.
    const depth = (made: CaseStage) => {
      const e = source.camera.matrixWorldInverse.elements, p = made.group.matrixWorld.elements;
      return e[2] * p[12] + e[6] * p[13] + e[10] * p[14];
    };
    stages.sort((a, b) => depth(b) - depth(a));

    this.shelfCasters.userData.casting = warm ? 1 : shelfVisible ? frame.casting : 0;
    this.shelfCasters.count = this.caseCasters.count = 0;
    const casting = Math.min(stages.length, CASTERS);
    for (let i = 0; i < casting; i++) this.caseCasters.setMatrixAt(i, stages[i].group.matrixWorld);
    this.caseCasters.userData.casting = casting;
    this.caseCasters.instanceMatrix.needsUpdate = casting > 0;
    return stages;
  }

  private draw(target: THREE.WebGLRenderTarget, background: THREE.Color | null, objects: THREE.Object3D[]) {
    const { renderer, stage, source } = this;
    stage.background = background;
    stage.children = objects;
    renderer.setRenderTarget(target);
    this.attachDepth(target);
    renderer.render(stage, source.camera);
  }
  private objects(target: THREE.WebGLRenderTarget) {
    return this.renderer.properties.get(target) as TargetObjects;
  }
  /** Give a multisampled target its depth back (the pass's last draw takes it off), and the texture it resolves into none. */
  private attachDepth(target: THREE.WebGLRenderTarget) {
    const made = this.objects(target), { state } = this.renderer;
    if (!made.__webglMultisampledFramebuffer) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (made.__webglDepthbuffer) {
      // Never drawn into, yet loaded and stored with every resolve.
      state.bindFramebuffer(gl.FRAMEBUFFER, made.__webglFramebuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
      gl.deleteRenderbuffer(made.__webglDepthbuffer);
      made.__webglDepthbuffer = undefined;
      state.bindFramebuffer(gl.FRAMEBUFFER, made.__webglMultisampledFramebuffer);
    }
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, made.__webglDepthRenderbuffer);
  }

  /** The passes' draw lists, each in drawing order. */
  private lists(stages: CaseStage[]) {
    const { source } = this;
    const lights = source.scene.children.filter((child) => (child as THREE.Light).isLight);
    const prints = [...stages.map((made) => made.print).filter((mesh) => mesh.visible), this.prints];
    const opaque = [this.hardwareInside, ...prints, this.floor];
    // Blended parts, farthest first.
    const blended = [...stages].reverse();
    return {
      shape: [...lights, this.shelfCasters, this.caseCasters, ...stages.map((made) => made.shape), this.shelfShape, this.floorShape()],
      backdrop: [...lights, ...opaque, this.last],
      // The inner sides first: they hide most of the rest.
      behind: [...lights, ...stages.map((made) => made.back), this.shelfInside, ...opaque, this.last],
      picture: [
        ...lights, ...prints.slice(0, -1), ...stages.flatMap((made) => [made.front, made.inner]), this.shelfShell, this.hardware, this.prints, this.floor,
        ...blended.flatMap((made) => made.strips.map((strip) => strip.mesh)),
        ...(source.stars?.visible ? [source.stars] : []),
        ...blended.flatMap((made) => made.own), ...blended.flatMap((made) => made.labels),
        this.last,
      ],
    };
  }
  private floorShapeMesh?: THREE.Mesh;
  private floorShape() {
    if (!this.floorShapeMesh) {
      this.floorShapeMesh = new THREE.Mesh(this.source.floor.geometry, this.shapeMaterial);
      Object.assign(this.floorShapeMesh, { frustumCulled: false, matrixAutoUpdate: false, matrixWorldAutoUpdate: false });
    }
    this.floorShapeMesh.matrixWorld.copy(this.source.floor.matrixWorld);
    return this.floorShapeMesh;
  }

  render(frame: Frame) {
    const { renderer, source, quality } = this;
    if (!quality) return;
    const { autoClear, sortObjects } = renderer;
    const clearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColor);
    renderer.autoClear = true;
    renderer.sortObjects = false;
    const background = source.scene.background as THREE.Color;
    const stages = this.follow(frame);
    const lists = this.lists(stages);
    const occluded = quality.aoSamples > 0 && frame.occlusion !== null, focused = quality.depthOfField > 0;
    try {
      // The shadow map is drawn before the first of these, once (scene.ts asks for it).
      renderer.setClearColor(0x7777ff, 1);
      this.draw(this.shape, null, occluded || focused ? lists.shape : lists.shape.slice(0, -2 - stages.length));
      renderer.setClearColor(this.clearColor, clearAlpha);
      this.any.viewport.value.copy(this.inside.viewport.value);
      this.draw(this.backdrop, background, lists.backdrop);
      this.draw(this.behind, background, lists.behind);
      this.any.viewport.value.copy(this.outside.viewport.value);
      this.draw(this.picture, background, lists.picture);
    } finally {
      this.stage.children = [];
      renderer.setClearColor(this.clearColor, clearAlpha);
      renderer.sortObjects = sortObjects;
      renderer.autoClear = autoClear;
    }
    if (occluded) {
      const u = this.occlusionPass.material.uniforms, camera = source.camera, range = camera.far - camera.near, ao = frame.occlusion!;
      (u.lensSlope.value as THREE.Vector2).set(1 / camera.projectionMatrix.elements[0], 1 / camera.projectionMatrix.elements[5]);
      u.kernelRadius.value = ao.radius;
      (u.occluder.value as THREE.Vector2).set(ao.min * range, ao.max * range);
      this.occlusionPass.render(renderer, this.occlusion);
      this.occlusionBlur.material.uniforms.strength.value = ao.strength;
      this.occlusionBlur.render(renderer, this.softOcclusion);
    }
    if (focused) this.gatherPass.render(renderer, this.gather);
    if (source.smaa.enabled) {
      const [linear, smooth] = this.linear;
      this.displayPass.render(renderer, linear);
      source.smaa.renderToScreen = false;
      source.smaa.render(renderer, smooth, linear, 0, false);
      source.output.renderToScreen = true;
      source.output.render(renderer, linear, smooth, 0, false);
    } else this.displayPass.render(renderer, null);
    renderer.setRenderTarget(null);
  }

  /** Build every program the frames use; resolves when the driver has them. */
  async compile(frame: Frame) {
    const { renderer, source } = this;
    const stages = this.follow(frame);
    const lists = this.lists(stages);
    renderer.setRenderTarget(this.picture);
    this.stage.background = null;
    this.stage.children = [...new Set([...lists.shape, ...lists.behind, ...lists.picture])];
    const ready = renderer.compileAsync(this.stage, source.camera);
    renderer.setRenderTarget(null);
    this.stage.children = [];
    await ready;
  }

  dispose() {
    for (const target of this.targets()) target.dispose();
    this.shape.depthTexture?.dispose();
    for (const material of [...this.materials(), this.shapeMaterial, this.casterMaterial, this.last.material as THREE.Material]) material.dispose();
    for (const geometry of [this.wholeShell, this.outline, this.liftedShell, this.last.geometry]) geometry.dispose();
    for (const pass of [this.occlusionPass, this.occlusionBlur, this.gatherPass, this.displayPass]) pass.dispose();
    this.noise.dispose();
    this.cases.clear();
  }
}
