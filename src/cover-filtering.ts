import * as THREE from "three";
import { MUSIC_COVER } from "./music-model.ts";

import type { CoverMip } from "./cover-mipmaps.ts";
export { coverMipmaps, type CoverMip } from "./cover-mipmaps.ts";

/** Whether a picture has see-through parts, from its 32-texel level: a hole of any size shows there. */
function seeThrough(levels: CoverMip[]) {
  const { data } = levels.find((level) => level.width <= 32) ?? levels[0];
  for (let i = 3; i < data.length; i += 4) if (data[i] < 254) return true;
  return false;
}

/**
 * A tile's rows on their own. With UNPACK_ROW_LENGTH and the skips WebGL can take them out of
 * the atlas itself, but WebKit hands the GPU process everything from the first byte it is given
 * to the end of the level: up to 150 MB for one 256-pixel cover, where these are 350 KB.
 */
let tileScratch = new Uint8Array(0);
/** The level a gradual print shows first: as sharp as the shelf's own tile (256 texels). */
const FIRST_SHARP_SIZE = 256;
function tilePixels(image: CoverMip, x: number, y: number, size: number) {
  if (image.width === size && image.height === size) return image.data;
  const row = size * 4;
  if (tileScratch.length < row * size) tileScratch = new Uint8Array(row * size);
  for (let i = 0; i < size; i++) {
    const from = ((y + i) * image.width + x) * 4;
    tileScratch.set(image.data.subarray(from, from + row), i * row);
  }
  return tileScratch.subarray(0, row * size);
}

/** Every level contains independent tiles, including the final one texel per cover. */
export class CoverMipTexture extends THREE.DataTexture {
  declare mipmaps: CoverMip[];
  readonly coverAnisotropy = { value: 1 };
  /** Printed art size relative to the full cover square; drives a single print's quad. */
  readonly coverScale = { value: new THREE.Vector2(1, 1) };
  /** Finest level that holds valid art; higher while a sharper chain is still being prepared. */
  readonly coverMinLod = { value: 0 };
  /** Whether any picture shown has see-through parts (an opaque print needs no alpha test). */
  translucent = false;
  /** Per tile, the levels whose bytes changed since they were last sent: one bit per level. */
  private readonly dirtyLevels = new Map<number, number>();
  /** Not drawn yet, and all it holds is in dirtyLevels: the rest is empty. */
  private fresh = true;
  /**
   * A single print that sharpens over a few frames: a whole chain is 5.6 MB, and sending it in
   * one frame held that frame up for longer than drawing the picture takes.
   */
  gradual = false;
  /** Its finer levels are on their way; of the next one, this many rows are sent. */
  private sharpening = false;
  private sentRows = 0;
  /** What gradual prints may still send in this frame, in bytes. Whoever draws frames sets it for each. */
  static sendBudget = Infinity;
  /** Counts changes to any cover's art; a frame showing changed art must be drawn. */
  static revision = 0;
  constructor(readonly columns: number, readonly rows: number, readonly tileSize: number, anisotropy = 1) {
    super();
    this.mipmaps = [];
    for (let size = tileSize; size >= 1; size /= 2)
      this.mipmaps.push({ data: new Uint8Array(columns * rows * size * size * 4), width: columns * size, height: rows * size });
    this.image = this.mipmaps[0];
    this.colorSpace = THREE.SRGBColorSpace;
    this.generateMipmaps = false;
    // The shelf's own shaders read whole levels, for which both mipmap filters are the same; the
    // music pipeline's prints read between two levels at once (render/case-materials.ts).
    this.minFilter = THREE.LinearMipmapLinearFilter;
    this.magFilter = THREE.LinearFilter;
    // The shader performs bounded, tile-local anisotropic sampling. Hardware
    // anisotropy would cross tile borders after the per-level UV clamp.
    this.anisotropy = 1;
    this.setFilteringAnisotropy(anisotropy);
    this.needsUpdate = true;
  }

  /** These textures are exclusively owned; dispose is final, never a resize/reupload. */
  override dispose() {
    super.dispose();
    this.dirtyLevels.clear();
    this.mipmaps = [];
    this.image = { data: new Uint8Array(0), width: 0, height: 0 };
  }

  setFilteringAnisotropy(anisotropy: number) {
    this.coverAnisotropy.value = Math.min(4, Math.max(1, anisotropy));
    if (this.anisotropy !== 1) {
      this.anisotropy = 1;
      this.needsUpdate = true;
    }
  }

  setTile(slot: number, levels: CoverMip[]) {
    if (slot < 0 || slot >= this.columns * this.rows || levels.length !== this.mipmaps.length)
      throw new Error("Invalid cover tile or mip chain");
    for (let level = 0; level < levels.length; level++) {
      const source = levels[level], target = this.mipmaps[level], size = source.width;
      if (size !== this.tileSize / 2 ** level || source.height !== size)
        throw new Error("Cover mip dimensions do not match the atlas");
      const x = (slot % this.columns) * size, bottom = (this.rows - 1 - Math.floor(slot / this.columns)) * size;
      for (let y = 0; y < size; y++) {
        const offset = ((bottom + size - 1 - y) * target.width + x) * 4;
        target.data.set(source.data.subarray(y * size * 4, (y + 1) * size * 4), offset);
      }
    }
    const single = this.columns * this.rows === 1;
    this.translucent = seeThrough(levels) || (!single && this.translucent);
    // The CPU levels stay complete for the first upload and a restored context.
    // Afterwards only this tile is sent: a whole 432-slot atlas is ~150 MB.
    this.markDirty(slot);
    if (!single) return;
    // Every level below is new and waits to be sent, so none of the last picture's is sampled.
    this.coverMinLod.value = this.gradual ? Math.max(0, Math.log2(this.tileSize / FIRST_SHARP_SIZE)) : 0;
    this.sharpening = this.coverMinLod.value > 0;
    this.sentRows = 0;
  }

  /**
   * Interim art for a single print: copy a smaller atlas tile into this
   * texture's matching coarser levels, and sample only those levels until the
   * full chain arrives. Avoids both a blank print and another album's art.
   */
  setLevelsFrom(atlas: CoverMipTexture, tile: number) {
    const offset = Math.log2(this.tileSize / atlas.tileSize);
    if (this.columns * this.rows !== 1 || !Number.isInteger(offset) || offset < 0)
      throw new Error("Interim levels need a single print at least as large as the atlas tile");
    const x = (tile % atlas.columns), row = atlas.rows - 1 - Math.floor(tile / atlas.columns);
    for (let level = 0; level < atlas.mipmaps.length; level++) {
      const source = atlas.mipmaps[level], size = atlas.tileSize / 2 ** level, target = this.mipmaps[level + offset].data;
      for (let y = 0; y < size; y++) {
        const from = ((row * size + y) * source.width + x * size) * 4;
        target.set(source.data.subarray(from, from + size * 4), y * size * 4);
      }
    }
    this.translucent = atlas.translucent;
    this.coverMinLod.value = offset;
    this.sharpening = false;
    // Only these levels changed (and only these are sampled until the full chain arrives).
    this.markDirty(0, offset);
  }

  /**
   * A texture with another row count, keeping the tiles that fit unless
   * `keep` is false. Uniform objects are shared, so prints compiled against
   * this texture follow the new one.
   */
  resized(rows: number, keep = true) {
    const next = new CoverMipTexture(this.columns, rows, this.tileSize);
    Object.assign(next, { coverAnisotropy: this.coverAnisotropy, coverScale: this.coverScale, coverMinLod: this.coverMinLod });
    const kept = keep ? Math.min(this.rows, rows) : 0;
    next.translucent = keep && this.translucent;
    next.fresh = kept === 0;
    for (let level = 0; level < this.mipmaps.length; level++) {
      const size = this.tileSize / 2 ** level, from = this.mipmaps[level], to = next.mipmaps[level];
      // Tile row r is stored bottom-up: its texel rows move with the row count.
      for (let row = 0; row < kept; row++) {
        const source = (this.rows - 1 - row) * size * from.width * 4, target = (rows - 1 - row) * size * to.width * 4;
        to.data.set(from.data.subarray(source, source + size * from.width * 4), target);
      }
    }
    CoverMipTexture.revision++;
    return next;
  }

  /** Hide a single print until it gets its next picture; its room on the GPU stays. */
  blank() {
    this.dirtyLevels.clear();
    this.sharpening = false;
    this.coverScale.value.set(0, 0);
    this.translucent = false;
    CoverMipTexture.revision++;
  }

  /** This tile's levels from `from` on changed. */
  private markDirty(tile: number, from = 0) {
    const levels = ((1 << this.mipmaps.length) - 1) & ~((1 << from) - 1);
    this.dirtyLevels.set(tile, (this.dirtyLevels.get(tile) ?? 0) | levels);
    CoverMipTexture.revision++;
  }

  /**
   * Upload changed tiles before the texture is sampled. Called from the print's onBeforeRender.
   * Levels finer than coverMinLod are not sampled. Interim art's wait: the full chain that
   * replaces them sends them once. A gradual print's follow as far as the frame's budget goes.
   */
  flush(renderer: THREE.WebGLRenderer) {
    if (this.fresh) {
      // Its first use: make room on the GPU, then send the tiles below. three would send every
      // level whole, and a new atlas is up to 150 MB of empty tiles.
      this.fresh = false;
      if (!(renderer.properties.get(this) as { __webglTexture?: WebGLTexture }).__webglTexture) {
        this.source.dataReady = false;
        renderer.initTexture(this);
        this.source.dataReady = true;
      }
    }
    if (!this.dirtyLevels.size) return;
    const sampled = ~((1 << this.coverMinLod.value) - 1);
    let pending = this.sharpening && CoverMipTexture.sendBudget > 0;
    for (const levels of this.dirtyLevels.values()) pending ||= (levels & sampled) !== 0;
    if (!pending) return;
    const uploaded = renderer.properties.get(this) as { __version?: number; __webglTexture?: WebGLTexture };
    // Not on the GPU yet (or a full upload is pending): three sends every level.
    if (uploaded.__version === this.version && uploaded.__webglTexture) {
      // Direct sub-image uploads. three's copyTextureToTexture reads five pixel
      // store values back per call; each read waits for the GPU process, which
      // made a nine-level tile stall the frame instead of streaming.
      const gl = renderer.getContext() as WebGL2RenderingContext;
      renderer.state.bindTexture(gl.TEXTURE_2D, uploaded.__webglTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, this.flipY);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, this.premultiplyAlpha);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, this.unpackAlignment);
      for (const [slot, levels] of this.dirtyLevels) {
        for (let level = 0; level < this.mipmaps.length; level++) {
          if (!(levels & sampled & (1 << level))) continue;
          const size = this.tileSize / 2 ** level, image = this.mipmaps[level];
          const x = (slot % this.columns) * size, y = (this.rows - 1 - Math.floor(slot / this.columns)) * size;
          gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, size, size, gl.RGBA, gl.UNSIGNED_BYTE, tilePixels(image, x, y, size));
          if (this.gradual) CoverMipTexture.sendBudget -= size * size * 4;
        }
        if (levels & ~sampled) this.dirtyLevels.set(slot, levels & ~sampled);
        else this.dirtyLevels.delete(slot);
      }
      if (this.sharpening) this.sharpen(gl);
      renderer.state.unbindTexture();
    } else {
      this.dirtyLevels.clear();
      if (!this.sharpening) return;
      this.sharpening = false;
      this.coverMinLod.value = 0;
      CoverMipTexture.revision++;
    }
  }

  /** Send the next rows of the finer levels, coarse to fine; a level is sampled once it is whole. */
  private sharpen(gl: WebGL2RenderingContext) {
    if (CoverMipTexture.sendBudget <= 0) return;
    while (CoverMipTexture.sendBudget > 0 && this.coverMinLod.value > 0) {
      const level = this.coverMinLod.value - 1, { data, width, height } = this.mipmaps[level], row = width * 4;
      const from = this.sentRows, rows = Math.min(height - from, Math.max(1, Math.floor(CoverMipTexture.sendBudget / row)));
      gl.texSubImage2D(gl.TEXTURE_2D, level, 0, from, width, rows, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(from * row, (from + rows) * row));
      this.sentRows += rows;
      if (this.sentRows < height) CoverMipTexture.sendBudget = 0;
      else {
        CoverMipTexture.sendBudget -= rows * row;
        this.sentRows = 0;
        this.coverMinLod.value = level;
        this.dirtyLevels.set(0, (this.dirtyLevels.get(0) ?? 0) & ~(1 << level));
      }
    }
    if (this.coverMinLod.value === 0) {
      this.sharpening = false;
      this.dirtyLevels.clear();
    }
    // Another frame shows what arrived, and sends the rest.
    CoverMipTexture.revision++;
  }
}

const coverCenter = new THREE.Vector2(MUSIC_COVER.x, MUSIC_COVER.y);

/** Map replacement shared by instances, selection and returning snapshots. */
export function filterCoverShader(shader: THREE.WebGLProgramParametersWithUniforms, texture: CoverMipTexture, instanced: boolean) {
  shader.uniforms.coverTileSize = { value: texture.tileSize };
  shader.uniforms.coverMaxLod = { value: texture.mipmaps.length - 1 };
  // Keep the uniform object on the texture so quality changes update compiled
  // materials without rebuilding their program or re-uploading the mip chain.
  shader.uniforms.coverAnisotropy = texture.coverAnisotropy;
  shader.uniforms.coverMinLod = texture.coverMinLod;
  shader.uniforms.coverCenter = { value: coverCenter };
  // The art fills its texture tile; the quad itself takes the art's aspect, so
  // the visible cover border is real geometry (multisampled), not an alpha cut.
  if (instanced) {
    shader.vertexShader = "attribute vec4 coverTile;\nattribute vec2 coverScale;\nvarying vec4 vCoverTile;\n" + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace("#include <uv_vertex>", "#include <uv_vertex>\nvCoverTile = coverTile;");
    shader.fragmentShader = "varying vec4 vCoverTile;\n" + shader.fragmentShader;
  } else {
    shader.uniforms.coverScale = texture.coverScale;
    shader.vertexShader = "uniform vec2 coverScale;\n" + shader.vertexShader;
  }
  shader.vertexShader = "uniform vec2 coverCenter;\n" + shader.vertexShader.replace(
    "#include <begin_vertex>",
    "#include <begin_vertex>\ntransformed.xy = coverCenter + (transformed.xy - coverCenter) * coverScale;",
  );
  shader.fragmentShader = `
uniform float coverTileSize;
uniform float coverMaxLod;
uniform float coverAnisotropy;
uniform float coverMinLod;
vec4 coverLevel(sampler2D image, vec2 uv, vec4 tile, float level) {
  float inset = 0.5 * exp2(level) / coverTileSize;
  vec2 local = clamp(uv, vec2(inset), vec2(1.0 - inset));
  return textureLod(image, tile.xy + local * tile.zw, level);
}
vec4 coverTrilinear(sampler2D image, vec2 uv, vec4 tile, float lod) {
  float low = floor(lod), high = min(low + 1.0, coverMaxLod);
  vec4 value = coverLevel(image, uv, tile, low);
  if (lod > low) value = mix(value, coverLevel(image, uv, tile, high), lod - low);
  return value;
}
vec4 filteredCover(sampler2D image, vec2 uv, vec4 tile) {
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  float xLength = length(dx), yLength = length(dy);
  vec2 major = xLength >= yLength ? dx : dy;
  float majorLength = max(xLength, yLength) * coverTileSize;
  float minorLength = abs(dx.x * dy.y - dx.y * dy.x) * coverTileSize * coverTileSize / max(majorLength, 1e-6);
  float footprint = max(1.0, max(minorLength, majorLength / coverAnisotropy));
  float lod = clamp(log2(footprint), coverMinLod, coverMaxLod);
  // Four fixed positions avoid a tap-count discontinuity as the camera moves.
  // The span continuously becomes zero for isotropic or magnified artwork.
  vec2 span = major * max(0.0, 1.0 - footprint / max(majorLength, 1e-6));
  vec4 value = vec4(0.0);
  if (majorLength <= footprint) {
    value = coverTrilinear(image, uv, tile, lod);
  } else {
    for (int i = 0; i < 4; i++)
      value += coverTrilinear(image, uv + (float(i) / 3.0 - 0.5) * span, tile, lod) * 0.25;
  }
  // Stored RGB is sRGB-encoded, premultiplied *linear* colour. The sRGB texture
  // decodes before filtering; restore straight RGB for the existing Lambert ink.
  value.rgb = value.a > 0.0 ? value.rgb / value.a : vec3(0.0);
  return value;
}
` + shader.fragmentShader;
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", `
#ifdef USE_MAP
  diffuseColor *= filteredCover(map, vMapUv, ${instanced ? "vCoverTile" : "vec4(0.0, 0.0, 1.0, 1.0)"});
#endif
`);
}
