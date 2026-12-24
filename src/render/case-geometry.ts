import * as THREE from "three";

/**
 * How far, in world units, a facet's normal turns. three widens a surface's roughness by the
 * change of its normal between neighbouring pixels (lights_physical_fragment, screen-space
 * derivatives); the music pipeline lights in the vertex stage, so each vertex carries that
 * change instead: `caseCurve` points across the facet, in the direction the normal turns, and
 * is as long as the turn per unit. Flat faces carry zero; their corner normals lean by half a
 * degree towards the bevels, which turn some ninety radians per unit.
 */
const FLAT = 1;
const POSITION = 1e4, NORMAL = 1e3, CURVE = 50;

type Corner = { position: THREE.Vector3; normal: THREE.Vector3; curve: THREE.Vector3; surface: number };

/** The gradient of the normal over one triangle, reduced to its strongest direction. */
function facetCurve(p: THREE.Vector3[], n: THREE.Vector3[]) {
  const u = p[1].clone().sub(p[0]), v = p[2].clone().sub(p[0]);
  const length = u.length();
  const curve = new THREE.Vector3();
  if (length < 1e-9) return { curve, corner: false };
  const x = u.clone().divideScalar(length);
  const y = v.clone().addScaledVector(x, -v.dot(x));
  const height = y.length();
  if (height < 1e-9) return { curve, corner: false };
  y.divideScalar(height);
  // Along x the normal changes by dn1 / length; along y by what is left of dn2.
  const dx = n[1].clone().sub(n[0]).divideScalar(length);
  const dy = n[2].clone().sub(n[0]).addScaledVector(dx, -v.dot(x)).divideScalar(height);
  const a = dx.dot(dx), b = dx.dot(dy), c = dy.dot(dy);
  const mean = (a + c) / 2, spread = Math.hypot((a - c) / 2, b);
  const strongest = Math.sqrt(mean + spread), other = Math.sqrt(Math.max(0, mean - spread));
  if (strongest < FLAT) return { curve, corner: false };
  const angle = Math.atan2(2 * b, a - c) / 2;
  curve.copy(x).multiplyScalar(Math.cos(angle)).addScaledVector(y, Math.sin(angle)).multiplyScalar(strongest);
  return { curve, corner: other > strongest * 0.25 };
}

/**
 * One geometry of several glass parts in the order given (`surface` in an attribute of its
 * own), so the shelf draws a whole shell per instance: the cover hides the parts behind it
 * before they are shaded. Flat faces and the bevels beside them no longer share vertices,
 * or a bevel's roughness would spread over the face.
 */
export function shellGeometry(parts: readonly { geometry: THREE.BufferGeometry; surface: number }[]) {
  const corners: Corner[] = [], index: number[] = [];
  const known = new Map<string, number>();
  const bent = new Map<string, number>();
  const round = (v: THREE.Vector3, scale: number) => `${Math.round(v.x * scale)},${Math.round(v.y * scale)},${Math.round(v.z * scale)}`;
  for (const { geometry, surface } of parts) {
    const position = geometry.getAttribute("position"), normal = geometry.getAttribute("normal"), order = geometry.index;
    const count = order ? order.count : position.count;
    const deferred: number[] = [];
    const place = (vertex: number) => `${surface}|${round(new THREE.Vector3().fromBufferAttribute(position, vertex), POSITION)}|${round(new THREE.Vector3().fromBufferAttribute(normal, vertex), NORMAL)}`;
    const add = (vertex: number, curve: THREE.Vector3) => {
      const where = place(vertex), key = `${where}|${round(curve, CURVE)}`;
      let found = known.get(key);
      if (found === undefined) {
        found = corners.length;
        corners.push({
          position: new THREE.Vector3().fromBufferAttribute(position, vertex),
          normal: new THREE.Vector3().fromBufferAttribute(normal, vertex).normalize(),
          curve: curve.clone(),
          surface,
        });
        known.set(key, found);
        if (curve.lengthSq() > 0 && !bent.has(where)) bent.set(where, found);
      }
      return found;
    };
    const vertices = (offset: number) => [0, 1, 2].map((k) => (order ? order.getX(offset + k) : offset + k));
    for (let offset = 0; offset + 2 < count; offset += 3) {
      const triangle = vertices(offset);
      const { curve, corner } = facetCurve(
        triangle.map((i) => new THREE.Vector3().fromBufferAttribute(position, i)),
        triangle.map((i) => new THREE.Vector3().fromBufferAttribute(normal, i).normalize()),
      );
      // The box's rounded corners are a pixel or two: they take the bevels' vertices.
      if (corner) deferred.push(offset);
      else for (const vertex of triangle) index.push(add(vertex, curve));
    }
    for (const offset of deferred) {
      const triangle = vertices(offset);
      const { curve } = facetCurve(
        triangle.map((i) => new THREE.Vector3().fromBufferAttribute(position, i)),
        triangle.map((i) => new THREE.Vector3().fromBufferAttribute(normal, i).normalize()),
      );
      for (const vertex of triangle) index.push(bent.get(place(vertex)) ?? add(vertex, curve));
    }
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(corners.flatMap((c) => c.position.toArray()), 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(corners.flatMap((c) => c.normal.toArray()), 3));
  merged.setAttribute("caseCurve", new THREE.Float32BufferAttribute(corners.flatMap((c) => c.curve.toArray()), 3));
  merged.setAttribute("shellSurface", new THREE.Float32BufferAttribute(corners.map((c) => c.surface), 1));
  merged.setIndex(index);
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}
