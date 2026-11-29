// Rendering of the stitched (simulated) T-shirt (WP20): one indexed SkinnedMesh over all pattern
// vertices (seam partners share positions after the weld; their normals are merged here so seams
// shade smoothly), the shell shirt's fabric look, a rib band at the neckline, twin-needle stitching
// above the hems, a thin seam line, the real-tension fit colouring, and the body binding (skin /
// soft-motion weights interpolated from the closest body triangle, skinWeights.js). Positions are
// the cloth in the body's REST space (cm in, model units stored): the settled drape (WP20, the
// cloth follows the body by skinning) or, while the cloth is simulated live (WP21), the simulated
// cloth mapped back to rest space by the worker; skinning puts it on the current pose.

import * as THREE from 'three';
import { clothSkin } from './skinWeights.js';

// share of a thigh's skin weight the cloth keeps (rest goes to the hips). 1: a hem resting on the thighs
// rides with them in walk / run (splits a little) - lower values let the thigh pierce the hem.
export const BIND = { thighKeep: 1 };
const VERT_DECL = 'attribute vec4 gEdge;\nattribute float gFit;\nattribute vec3 gUV;\nvarying vec4 vGEdge;\nvarying float vGFit;\nvarying vec3 vGUV;\n';
const FRAG_DECL = `varying vec4 vGEdge;
varying float vGFit;
varying vec3 vGUV;
uniform float gMapOn;
uniform vec3 gRamp[5];
uniform float gRib;
uniform float gStitch;
uniform vec3 gBands;     // rib band widths (cm): cuff, waistband, hood opening (0 = none)
uniform float gZip;      // 1: a centre-front zip
uniform vec3 gZipCol;
uniform vec4 gPatch;     // left-upper-arm patch: centre x, centre y (sleeve pattern cm), width, height (0 = none)
uniform vec3 gPatchCol;
uniform vec3 gPatchLine;
float gRibs(float u) { float w = fwidth(u) * 2.2; return mix(0.5 + 0.5 * sin(u * 12.566), 0.5, clamp(w, 0.0, 1.0)); }
vec3 gFitColor(float f) {
  float t = clamp(f + 2.0, 0.0, 4.0);
  float i = min(floor(t), 3.0);
  float k = t - i;
  vec3 a = gRamp[0], b = gRamp[1];
  if (i > 2.5) { a = gRamp[3]; b = gRamp[4]; } else if (i > 1.5) { a = gRamp[2]; b = gRamp[3]; } else if (i > 0.5) { a = gRamp[1]; b = gRamp[2]; }
  return mix(a, b, k);
}
float gLine(float d, float at, float w) {
  float aa = fwidth(d) + 1e-4;
  return 1.0 - smoothstep(w, w + aa, abs(d - at));
}
`;
const FRAG_APPLY = `
{
  vec3 base = gMapOn > 0.5 ? gFitColor(vGFit) : diffuseColor.rgb;
  float pc = vGUV.x; // piece code: 1 front, 2 left sleeve, 3 hood, 0 other
  // rib bands (knit ribs across the band): cuffs, waistband, hood opening
  if (gBands.x > 0.0) {
    float cuff = 1.0 - smoothstep(gBands.x - 0.12, gBands.x + 0.12, vGEdge.y);
    float hem = 1.0 - smoothstep(gBands.y - 0.12, gBands.y + 0.12, vGEdge.z);
    float open = pc > 2.5 ? 1.0 - smoothstep(gBands.z - 0.1, gBands.z + 0.1, vGEdge.x) : 0.0;
    float band = max(cuff, max(hem, open));
    base *= 1.0 - band * (0.05 + 0.10 * gRibs(open > 0.5 ? vGUV.z : vGUV.y));
    base *= 1.0 - 0.18 * max(gLine(vGEdge.y, gBands.x, 0.05), gLine(vGEdge.z, gBands.y, 0.05)); // band seam
  }
  if (gMapOn < 0.5) {
    // centre-front zip: metal teeth on a darker tape, stitched both sides, the pull at the top
    if (gZip > 0.5 && pc > 0.5 && pc < 1.5) {
      float ax = abs(vGUV.y);
      float teeth = 1.0 - smoothstep(0.42, 0.48, ax);
      float tape = 1.0 - smoothstep(1.25, 1.31, ax);
      float tooth = step(0.5, fract(vGUV.z * 3.2 + (vGUV.y > 0.0 ? 0.5 : 0.0)));
      base = mix(base, base * 0.55, tape);
      base = mix(base, gZipCol * (0.75 + 0.35 * tooth), teeth);
      base *= 1.0 - 0.25 * gLine(ax, 1.6, 0.04);
      float pull = (1.0 - smoothstep(0.55, 0.62, ax)) * (1.0 - smoothstep(0.0, 0.15, vGEdge.x - 3.2)) * step(1.0, vGEdge.x);
      base = mix(base, gZipCol * 1.1, pull);
    }
    // patch (wappen) on the left upper arm: rounded rectangle, light stitched border, an emblem ring
    if (gPatch.z > 0.0 && pc > 1.5 && pc < 2.5) {
      vec2 q = abs(vec2(vGUV.y, vGUV.z) - gPatch.xy) - 0.5 * gPatch.zw + 0.8;
      float dBox = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.8;
      float aa = fwidth(dBox) + 1e-3;
      float inside = 1.0 - smoothstep(-aa, aa, dBox);
      float border = (1.0 - smoothstep(0.0, aa, abs(dBox + 0.35) - 0.12)) * inside;
      float ring = 1.0 - smoothstep(0.0, aa, abs(length(vec2(vGUV.y, vGUV.z) - gPatch.xy) - 0.24 * gPatch.z) - 0.18);
      base = mix(base, gPatchCol, inside);
      base = mix(base, gPatchLine, max(border, ring * inside));
    }
  }
  float rib = 1.0 - smoothstep(gRib - 0.05, gRib + 0.05, vGEdge.x);
  base *= 1.0 - 0.07 * rib;
  float st = max(gLine(vGEdge.x, gRib, 0.05), max(gLine(vGEdge.y, gStitch, 0.05), gLine(vGEdge.z, gStitch, 0.05)));
  st = max(st, max(gLine(vGEdge.y, gStitch + 0.6, 0.04), gLine(vGEdge.z, gStitch + 0.6, 0.04)));
  st = max(st, 0.8 * gLine(vGEdge.w, 0.0, 0.09));
  base *= 1.0 - 0.16 * st;
  if (!gl_FrontFacing) base *= 0.6;
  diffuseColor.rgb = base;
}
`;

export class ClothMesh {
  /** @param {object} garment  Garment (shares its uniforms / colour) @param {object} jiggle */
  constructor(garment, jiggle) {
    this.garment = garment;
    this.jiggle = jiggle;
    this.material = this._material();
    garment.onColor?.((col) => {
      this.material.color.copy(col);
      this.material.sheenColor.copy(col.clone().lerp(new THREE.Color('#ffffff'), 0.35));
    });
    this.depth = new THREE.MeshDepthMaterial();
    this.depth.onBeforeCompile = (sh) => jiggle.patch(sh);
    this.depth.customProgramCacheKey = () => 'cloth-depth-v1';
    this.mesh = null;
    this.n = 0;
    this.k = 100; // cm per model unit (100 * scale)
  }

  _material() {
    const col = new THREE.Color(this.garment.data.color);
    const mat = new THREE.MeshPhysicalMaterial({
      color: col, roughness: 0.92, metalness: 0, side: THREE.DoubleSide,
      sheen: 0.5, sheenRoughness: 0.75, sheenColor: col.clone().lerp(new THREE.Color('#ffffff'), 0.35),
    });
    mat.onBeforeCompile = (sh) => {
      this.jiggle.patch(sh);
      Object.assign(sh.uniforms, this.garment.uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${VERT_DECL}`)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGEdge = gEdge;\nvGFit = gFit;\nvGUV = gUV;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
        .replace('#include <alphatest_fragment>', `${FRAG_APPLY}\n#include <alphatest_fragment>`);
    };
    mat.customProgramCacheKey = () => 'cloth-shirt-v2';
    return mat;
  }

  /** New topology (a new job): { n, triangles, rep, fields }; body = the body SkinnedMesh. */
  setTopology(top, body) {
    const n = top.n;
    this.n = n;
    this.rep = top.rep;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
    geo.setAttribute('gEdge', new THREE.BufferAttribute(Float32Array.from(top.fields), 4));
    geo.setAttribute('gFit', new THREE.BufferAttribute(new Float32Array(n), 1));
    // piece code + flat pattern coordinates (zip, patch, rib direction)
    const uv = new Float32Array(3 * n), order = top.pieceOrder ?? [];
    const code = order.map((id) => (id === 'front' ? 1 : id === 'sleeveL' ? 2 : id.startsWith('hood') ? 3 : 0));
    for (let i = 0; i < n; i++) { uv[3 * i] = code[top.vertexPiece?.[i]] ?? 0; uv[3 * i + 1] = top.uv?.[2 * i] ?? 0; uv[3 * i + 2] = top.uv?.[2 * i + 1] ?? 0; }
    geo.setAttribute('gUV', new THREE.BufferAttribute(uv, 3));
    const si = new Uint16Array(4 * n), sw = new Float32Array(4 * n);
    const hips = Math.max(0, body.skeleton.bones.findIndex((b) => b.name === 'Hips'));
    for (let i = 0; i < n; i++) { si[4 * i] = hips; sw[4 * i] = 1; }
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    geo.setAttribute('jiggleW', new THREE.BufferAttribute(new Float32Array(4 * n), 4));
    geo.setAttribute('jiggleArm', new THREE.BufferAttribute(new Float32Array(n), 1));
    geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(top.triangles), 1));
    const old = this.mesh;
    const m = new THREE.SkinnedMesh(geo, this.material);
    m.name = 'StitchedShirt';
    m.bind(body.skeleton, body.bindMatrix);
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    m.customDepthMaterial = this.depth;
    m.visible = old ? old.visible : true;
    if (old) { old.removeFromParent(); old.geometry.dispose(); }
    body.parent.add(m);
    this.mesh = m;
    this.body = body;
  }

  /** Positions in cm (Float32Array 3n) -> model units, smooth normals merged over seam groups. */
  setPositions(x, k) {
    if (!this.mesh) return;
    this.k = k;
    const geo = this.mesh.geometry, P = geo.attributes.position.array, N = geo.attributes.normal.array, n = this.n;
    for (let i = 0; i < 3 * n; i++) P[i] = x[i] / k;
    const T = geo.index.array, rep = this.rep;
    N.fill(0);
    for (let t = 0; t < T.length; t += 3) {
      const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; // area weighted
      for (let k = 0; k < 3; k++) { const r = 3 * rep[T[t + k]]; N[r] += nx; N[r + 1] += ny; N[r + 2] += nz; }
    }
    for (let i = 0; i < n; i++) {
      const r = 3 * rep[i];
      const l = Math.hypot(N[r], N[r + 1], N[r + 2]) || 1;
      if (rep[i] === i) { N[r] /= l; N[r + 1] /= l; N[r + 2] /= l; }
    }
    for (let i = 0; i < n; i++) if (rep[i] !== i) { const r = 3 * rep[i]; N[3 * i] = N[r]; N[3 * i + 1] = N[r + 1]; N[3 * i + 2] = N[r + 2]; }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.normal.needsUpdate = true;
    geo.computeBoundingSphere();
  }

  /**
   * Skin / soft-motion weights from the body: bind = { tri (start in tris), bary }, tris = body
   * collision triangles. Weld groups share their representative's weights (seams never split).
   * Returns { SI, SW } (also kept in this.skin for the live simulation).
   */
  bindTo(bind, tris) {
    if (!this.mesh) return null;
    const bg = this.body.geometry;
    const sk = clothSkin(bind, tris, this.rep, { SI: bg.attributes.skinIndex.array, SW: bg.attributes.skinWeight.array,
      JW: bg.attributes.jiggleW?.array, JA: bg.attributes.jiggleArm?.array, names: this.body.skeleton.bones.map((b) => b.name) }, BIND.thighKeep);
    const g = this.mesh.geometry;
    g.attributes.skinIndex.array.set(sk.SI); g.attributes.skinWeight.array.set(sk.SW);
    g.attributes.jiggleW.array.set(sk.JW); g.attributes.jiggleArm.array.set(sk.JA);
    for (const a of ['skinIndex', 'skinWeight', 'jiggleW', 'jiggleArm']) g.attributes[a].needsUpdate = true;
    this.skin = { SI: sk.SI, SW: sk.SW };
    return this.skin;
  }

  /** Fit index per vertex (-2 stretched .. 0 relaxed .. +2 slack) from strain and clearance (cm). */
  setFit(strain, clear) {
    if (!this.mesh) return;
    const F = this.mesh.geometry.attributes.gFit.array;
    for (let i = 0; i < this.n; i++) {
      const e = strain[i];
      // stretched (warm): -1 at 6 %, -2 at 10 % fabric stretch; relaxed (neutral); slack (cool): off the body
      F[i] = e > 0.03 ? -Math.min(2, (e - 0.03) / 0.035) : Math.min(2, Math.max(0, (clear[i] - 0.8) / 2.5));
    }
    this.mesh.geometry.attributes.gFit.needsUpdate = true;
  }

  set visible(v) { if (this.mesh) this.mesh.visible = v; }
  get visible() { return Boolean(this.mesh?.visible); }
}
