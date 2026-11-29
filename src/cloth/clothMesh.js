// Rendering of the stitched (simulated) T-shirt (WP20): one indexed SkinnedMesh over all pattern
// vertices (seam partners share positions after the weld; their normals are merged here so seams
// shade smoothly), the shell shirt's fabric look, a rib band at the neckline, twin-needle stitching
// above the hems, a thin seam line, the real-tension fit colouring, and the body binding (skin /
// soft-motion weights interpolated from the closest body triangle) that makes the settled cloth
// follow the body while a clip plays. Positions arrive in cm and are stored in model units.

import * as THREE from 'three';

// share of a thigh's skin weight the cloth keeps (rest goes to the hips). 1: a hem resting on the thighs
// rides with them in walk / run (splits a little) - lower values let the thigh pierce the hem.
export const BIND = { thighKeep: 1 };
const VERT_DECL = 'attribute vec4 gEdge;\nattribute float gFit;\nvarying vec4 vGEdge;\nvarying float vGFit;\n';
const FRAG_DECL = `varying vec4 vGEdge;
varying float vGFit;
uniform float gMapOn;
uniform vec3 gRamp[5];
uniform float gRib;
uniform float gStitch;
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
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGEdge = gEdge;\nvGFit = gFit;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
        .replace('#include <alphatest_fragment>', `${FRAG_APPLY}\n#include <alphatest_fragment>`);
    };
    mat.customProgramCacheKey = () => 'cloth-shirt-v1';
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
      for (const q of [T[t], T[t + 1], T[t + 2]]) { const r = 3 * rep[q]; N[r] += nx; N[r + 1] += ny; N[r + 2] += nz; }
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

  /** Skin / soft-motion weights from the body: bind = { tri (start in tris), bary }, tris = body collision triangles. */
  bindTo(bind, tris) {
    if (!this.mesh) return;
    const bg = this.body.geometry, BSI = bg.attributes.skinIndex.array, BSW = bg.attributes.skinWeight.array;
    const BJ = bg.attributes.jiggleW?.array, BA = bg.attributes.jiggleArm?.array;
    const g = this.mesh.geometry, SI = g.attributes.skinIndex.array, SW = g.attributes.skinWeight.array;
    const JW = g.attributes.jiggleW.array, JA = g.attributes.jiggleArm.array;
    const acc = new Map();
    // thigh skin weight: BIND.thighKeep stays on the thigh, the rest goes to the hips
    const bones = this.body.skeleton.bones, hips = Math.max(0, bones.findIndex((b) => b.name === 'Hips'));
    const thigh = new Set(bones.map((b, k) => (/UpLeg$/.test(b.name) ? k : -1)).filter((k) => k >= 0));
    for (let i = 0; i < this.n; i++) {
      acc.clear();
      const t = bind.tri[i];
      JA[i] = 0;
      for (let q = 0; q < 4; q++) JW[4 * i + q] = 0;
      for (let c = 0; c < 3; c++) {
        const v = tris[t + c], w = bind.bary[3 * i + c];
        for (let q = 0; q < 4; q++) {
          const b = BSI[4 * v + q], ww = BSW[4 * v + q] * w;
          if (ww <= 0) continue;
          if (thigh.has(b)) { acc.set(b, (acc.get(b) ?? 0) + BIND.thighKeep * ww); acc.set(hips, (acc.get(hips) ?? 0) + (1 - BIND.thighKeep) * ww); } else acc.set(b, (acc.get(b) ?? 0) + ww);
        }
        if (BJ) for (let q = 0; q < 4; q++) JW[4 * i + q] += w * BJ[4 * v + q];
        if (BA) JA[i] += w * BA[v];
      }
      const top = [...acc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
      const sum = top.reduce((s, e) => s + e[1], 0) || 1;
      for (let q = 0; q < 4; q++) { SI[4 * i + q] = top[q]?.[0] ?? 0; SW[4 * i + q] = top[q] ? top[q][1] / sum : 0; }
    }
    for (const a of ['skinIndex', 'skinWeight', 'jiggleW', 'jiggleArm']) g.attributes[a].needsUpdate = true;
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
