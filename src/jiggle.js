// Soft-tissue secondary motion (PLAN.md section 13, WP11).
// - Region weights per vertex are derived at load from the body's own morph targets: the
//   normalised delta magnitude of waist_max (belly, front / sides only), chest_max (front only; female:
//   breast_max instead, the ribcage does not swing),
//   hips_max (buttocks, back / sides), thigh_max (on the thigh bones) and upperArm_max (on the
//   upper-arm bones); zero on head, neck, forearms, hands, shins and feet; smoothed over the welded
//   mesh; summed weight capped at 1. No asset data beyond the morph targets.
// - One spring per region and side (spring.js), anchored at the region centroid riding on its bone
//   (belly -> Spine, chest -> Spine2, buttocks -> Hips, thighs -> Left/RightUpLeg, upper arms ->
//   Left/RightArm). Output = soft-clamped offset x tissue x strength, where tissue follows the
//   solved weight of the region's own _max / _min key (0 on slim, ~0.2 at basis, ~1 when heavy).
// - Rendering: the offsets go to the vertex shader (uniform array) and are added after skinning,
//   in the mesh's local space, for the standard material and a matching custom depth material
//   (shadows follow). Normals stay those of the skinned mesh. CPU positions (measurements,
//   stature, solver) never see the displacement.

import * as THREE from 'three';
import { Springs, softClamp } from './spring.js';

/** Regions: measurement id of the key, driving bone(s), spring constants, output bound (cm). */
export const JIGGLE = {
  strength: 1,
  regions: [
    { name: 'belly', key: 'waist', drive: ['Spine'], hz: 2.8, zeta: 0.28, gain: 1.0, maxCm: 3.5, downCm: 1.2 },
    { name: 'chest', key: 'chest', extra: 'breast', drive: ['Spine2', 'Spine2'], hz: 3.2, zeta: 0.25, gain: 1.0, maxCm: 3.0 },
    { name: 'buttocks', key: 'hips', also: 'waist', drive: ['Hips', 'Hips'], hz: 3.6, zeta: 0.32, gain: 0.9, maxCm: 2.0 },
    { name: 'thigh', key: 'thigh', drive: ['LeftUpLeg', 'RightUpLeg'], hz: 5.0, zeta: 0.4, gain: 0.6, maxCm: 1.5 },
    { name: 'upperArm', key: 'upperArm', drive: ['LeftArm', 'RightArm'], hz: 4.5, zeta: 0.35, gain: 0.6, maxCm: 1.5 },
  ],
};
const BONY = /^(Head|Neck)$|ForeArm|Hand|Foot|ToeBase|^(Left|Right)Leg$/;
// Spring slots: belly (one), then left / right for the paired regions.
const SLOTS = [];
JIGGLE.regions.forEach((r, ri) => {
  const sides = r.drive.length === 2 ? ['Left', 'Right'] : [''];
  sides.forEach((side, k) => SLOTS.push({ ri, side, bone: r.drive[k], sign: side === 'Right' ? -1 : 1 }));
});

const VERTEX_DECL = `
attribute vec4 jiggleW;
attribute float jiggleArm;
uniform vec3 jiggleOff[${SLOTS.length}];
`;
const VERTEX_APPLY = `
{
  float jl = smoothstep(-0.015, 0.015, position.x);
  transformed += jiggleOff[0] * jiggleW.x
    + mix(jiggleOff[2], jiggleOff[1], jl) * jiggleW.y
    + mix(jiggleOff[4], jiggleOff[3], jl) * jiggleW.z
    + mix(jiggleOff[6], jiggleOff[5], jl) * jiggleW.w
    + mix(jiggleOff[8], jiggleOff[7], jl) * jiggleArm;
}
`;

const smooth = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _inv = new THREE.Matrix4();
const _m3 = new THREE.Matrix3();

/** Per-vertex region weights [n x 5] from the morph targets and skin weights of a body mesh. */
export function regionWeights(mesh, keys, skel) {
  const geo = mesh.geometry;
  const pos = geo.attributes.position;
  const n = pos.count;
  const names = mesh.skeleton.bones.map((b) => b.name);
  const si = geo.attributes.skinIndex;
  const sw = geo.attributes.skinWeight;
  const boneW = (i, test) => {
    let s = 0;
    for (let k = 0; k < 4; k++) if (test(names[si.getComponent(i, k)])) s += sw.getComponent(i, k);
    return s;
  };
  const headZ = (b) => skel.heads[skel.index.get(b)]?.[2] ?? 0;
  const zSpine = headZ('Spine'), zChest = headZ('Spine2'), zHips = headZ('Hips');
  // Weld split vertices (UV / normal seams) so smoothing and weights are continuous.
  const weld = new Int32Array(n);
  const ids = new Map();
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
    if (!ids.has(k)) ids.set(k, ids.size);
    weld[i] = ids.get(k);
  }
  const nw = ids.size;
  const nbr = Array.from({ length: nw }, () => new Set());
  const index = geo.index;
  for (let t = 0; index && t < index.count; t += 3) {
    const a = weld[index.getX(t)], b = weld[index.getX(t + 1)], c = weld[index.getX(t + 2)];
    nbr[a].add(b).add(c); nbr[b].add(a).add(c); nbr[c].add(a).add(b);
  }
  const out = JIGGLE.regions.map(() => new Float32Array(n));
  JIGGLE.regions.forEach((r, ri) => {
    // The region's own _max key, or (WP12, female chest) the extra key, e.g. breast_max, normalised
    // by its 98th percentile.
    // (2026-12-03) Where the extra key exists it alone is the soft tissue: the chest key is the ribcage
    // girth, and with it the whole front and side of the ribcage swung as one lump with the breasts
    // (bone does not move against bone). Next to the armpit, where the cloth is held between arm and
    // torso, that skin came through the shirt by 0.2 - 1.4 cm in the run.
    const morph = (id) => { const k = keys.find((q) => q.id === id); return k && geo.morphAttributes.position?.[mesh.morphTargetDictionary[k.max]]; };
    const targets = [morph(r.extra) ?? morph(r.key)].filter(Boolean);
    if (!targets.length) return;
    const base = new Float32Array(n);
    for (const t of targets) {
      const mag = new Float32Array(n);
      for (let i = 0; i < n; i++) mag[i] = Math.hypot(t.getX(i), t.getY(i), t.getZ(i));
      const sorted = Array.from(mag).filter((m) => m > 1e-5).sort((a, b) => a - b);
      const p98 = sorted[Math.floor(0.98 * (sorted.length - 1))] || 1;
      for (let i = 0; i < n; i++) base[i] = Math.max(base[i], smooth(mag[i] / p98, 0.2, 0.9));
    }
    const w = new Float32Array(nw);
    for (let i = 0; i < n; i++) {
      let v = base[i];
      const z = pos.getZ(i);
      if (r.name === 'belly') v *= smooth(z - zSpine, -0.03, 0.05) * boneW(i, (b) => /^(Hips|Spine|Spine1)$/.test(b));
      if (r.name === 'chest') v *= smooth(z - zChest, 0.0, 0.07);
      if (r.name === 'buttocks') v *= smooth(z - zHips, 0.03, -0.05) * boneW(i, (b) => /^(Hips|LeftUpLeg|RightUpLeg)$/.test(b));
      if (r.name === 'thigh') v *= boneW(i, (b) => /UpLeg$/.test(b));
      if (r.name === 'upperArm') v *= boneW(i, (b) => /^(Left|Right)Arm$/.test(b));
      w[weld[i]] = Math.max(w[weld[i]], v);
    }
    for (let pass = 0; pass < 4; pass++) {
      const prev = w.slice();
      for (let j = 0; j < nw; j++) {
        if (!nbr[j].size) continue;
        let s = 0;
        for (const k of nbr[j]) s += prev[k];
        w[j] = 0.5 * prev[j] + 0.5 * s / nbr[j].size;
      }
    }
    for (let i = 0; i < n; i++) {
      const bony = boneW(i, (b) => BONY.test(b));
      out[ri][i] = Math.min(1, w[weld[i]]) * (1 - bony) ** 2;
    }
  });
  for (let i = 0; i < n; i++) { // overlapping regions share, never add up past 1
    let s = 0;
    for (const o of out) s += o[i];
    if (s > 1) for (const o of out) o[i] /= s;
  }
  return out;
}

export class Jiggle {
  constructor() {
    this.enabled = true;
    this.frozen = false;          // QA: hold the current offsets (screenshots)
    this.springs = new Springs(SLOTS.map((s) => JIGGLE.regions[s.ri]));
    this.uniform = { value: SLOTS.map(() => new THREE.Vector3()) };
    this.anchors = new Float64Array(3 * SLOTS.length);
    this.tissue = new Float32Array(JIGGLE.regions.length);
    this.mesh = null;
    this.data = new WeakMap();    // mesh -> { centroids, maxW, bone indices }
    this.out = SLOTS.map(() => new THREE.Vector3()); // displayed world offsets (m)
    this.peak = new Float32Array(SLOTS.length);
    // the offsets of the newest pose (mesh local, model units; 3 per slot) and their recent history:
    // the cloth simulation gets the newest ones, the body is drawn with those of `lag` seconds ago
    // (poseDelay.js), the same moment as its pose
    this.cur = new Float32Array(3 * SLOTS.length);
    this.hist = []; this.t = 0;
  }

  /** Slot offsets of the newest pose (model units, 3 per slot), for the cloth simulation. */
  now() { return this.cur; }

  /** Draw the body with the offsets of `lag` seconds ago (0 = the newest). */
  show(lag = 0) {
    const H = this.hist, U = this.uniform.value;
    if (!(lag > 0) || H.length < 2) { for (let k = 0; k < SLOTS.length; k++) U[k].set(this.cur[3 * k], this.cur[3 * k + 1], this.cur[3 * k + 2]); return; }
    const at = this.t - lag;
    let k = H.length - 1;
    while (k > 0 && H[k - 1].t >= at) k--;
    const b = H[k], a = H[Math.max(0, k - 1)], u = b.t > a.t ? Math.min(1, Math.max(0, (at - a.t) / (b.t - a.t))) : 1;
    for (let q = 0; q < SLOTS.length; q++) U[q].set(a.o[3 * q] + u * (b.o[3 * q] - a.o[3 * q]), a.o[3 * q + 1] + u * (b.o[3 * q + 1] - a.o[3 * q + 1]), a.o[3 * q + 2] + u * (b.o[3 * q + 2] - a.o[3 * q + 2]));
  }

  /** Prepare a body mesh (weights, attributes, shaders) and make it the driven one. */
  attach(mesh, keys, skel) {
    if (!this.data.has(mesh)) {
      const w = regionWeights(mesh, keys, skel);
      const n = w[0].length;
      const a = new Float32Array(4 * n);
      for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) a[4 * i + k] = w[k][i];
      mesh.geometry.setAttribute('jiggleW', new THREE.BufferAttribute(a, 4));
      mesh.geometry.setAttribute('jiggleArm', new THREE.BufferAttribute(w[4], 1));
      const pos = mesh.geometry.attributes.position;
      const idx = new Map(mesh.skeleton.bones.map((b, i) => [b.name, i]));
      const centroids = SLOTS.map((s) => {
        const c = new THREE.Vector3();
        let sum = 0;
        for (let i = 0; i < n; i++) {
          const x = pos.getX(i);
          const wi = w[s.ri][i] * (s.side ? (s.sign * x > 0 ? 1 : 0) : 1);
          if (!wi) continue;
          c.x += wi * x; c.y += wi * pos.getY(i); c.z += wi * pos.getZ(i);
          sum += wi;
        }
        return sum ? c.divideScalar(sum) : c;
      });
      const maxW = w.map((arr) => arr.reduce((m, x) => Math.max(m, x), 0));
      this.data.set(mesh, { centroids, maxW, bones: SLOTS.map((s) => idx.get(s.bone) ?? 0) });
      this._inject(mesh);
    }
    this.mesh = mesh;
    this.springs.reset();
    this._write();
  }

  /**
   * Shader patch that adds the soft-motion offsets after skinning. Also used by meshes that carry
   * copies of the body's `jiggleW` / `jiggleArm` attributes and share its skeleton (WP17 shirt).
   */
  patch(shader, gate = null) {
    shader.uniforms.jiggleOff = this.uniform;
    if (gate) shader.uniforms.jiggleGate = gate; // { value: 0..1 }: how much of the motion this mesh takes (cloth/clothMesh.js)
    const apply = gate ? `{ vec3 jiggleT0 = transformed;\n${VERTEX_APPLY}\ntransformed = mix(jiggleT0, transformed, jiggleGate); }` : VERTEX_APPLY;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERTEX_DECL}${gate ? 'uniform float jiggleGate;\n' : ''}`)
      .replace('#include <skinning_vertex>', `#include <skinning_vertex>\n${apply}`);
  }

  _inject(mesh) {
    const patch = (shader) => this.patch(shader);
    const mat = mesh.material;
    mat.onBeforeCompile = patch;
    mat.customProgramCacheKey = () => 'jiggle-v1';
    mat.needsUpdate = true;
    const depth = new THREE.MeshDepthMaterial();
    depth.onBeforeCompile = patch;
    depth.customProgramCacheKey = () => 'jiggle-depth-v1';
    mesh.customDepthMaterial = depth;
  }

  /** Solved morph influences -> tissue amount per region; the body change itself is not a kick. */
  setBody(influences) {
    if (!this.mesh) return;
    JIGGLE.regions.forEach((r, ri) => {
      // waist_max also fills the hips / buttocks (deliberate key cross-talk), so it counts there too.
      const wMax = Math.max(influences[`${r.key}_max`] ?? 0, r.also ? 0.7 * (influences[`${r.also}_max`] ?? 0) : 0);
      const wMin = influences[`${r.key}_min`] ?? 0;
      let t = 0.2 * Math.max(0, 1 - wMin / 0.5) + wMax;
      if (r.extra && `${r.extra}_max` in influences) {
        // WP12: the breasts carry the chest motion and follow their size: ~0.03 nearly flat, 0.3 at
        // the Basis, 1.0 at the largest; a fuller ribcage (chest_max) adds a little.
        const bMax = influences[`${r.extra}_max`] ?? 0;
        const bMin = influences[`${r.extra}_min`] ?? 0;
        t = 0.3 * (1 - 0.9 * Math.min(1, bMin)) + 0.7 * bMax + 0.3 * (influences[`${r.key}_max`] ?? 0);
        // a worn bra carries the breast: its motion against the ribcage is roughly halved
        t *= 1 - (this.support ?? 0);
      }
      this.tissue[ri] = Math.min(1.25, Math.max(0, t));
    });
    this.springs.skipImpulse();
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    this.springs.reset();
    this._write();
  }

  /** Discontinuous jump of the pose (clip switch while paused, QA seek): no kick, no pop. */
  skip() { this.springs.skipImpulse(); }

  reset() { this.springs.reset(); this._write(); }

  /** Advance by dt (s) after the skeleton has been posed and world matrices updated. */
  update(dt) {
    if (!this.mesh || this.frozen) return;
    if (!this.enabled) return;
    const d = this.data.get(this.mesh);
    const { bones, boneInverses } = this.mesh.skeleton;
    SLOTS.forEach((s, k) => {
      _m.multiplyMatrices(bones[d.bones[k]].matrixWorld, boneInverses[d.bones[k]]);
      _v.copy(d.centroids[k]).applyMatrix4(_m);
      this.anchors[3 * k] = _v.x; this.anchors[3 * k + 1] = _v.y; this.anchors[3 * k + 2] = _v.z;
    });
    this.springs.step(dt, this.anchors);
    this._write();
    this.t += dt;
    const f = this.hist.length > 40 ? this.hist.shift() : { t: 0, o: new Float32Array(3 * SLOTS.length) };
    f.t = this.t; f.o.set(this.cur);
    this.hist.push(f);
  }

  /** Spring state -> displayed offsets (world) -> shader uniforms (mesh local). */
  _write() {
    const on = this.enabled && this.mesh;
    if (on) _m3.setFromMatrix4(_inv.copy(this.mesh.matrixWorld).invert());
    const d = on && this.data.get(this.mesh);
    SLOTS.forEach((s, k) => {
      const o = this.out[k];
      if (!on) { o.set(0, 0, 0); this.uniform.value[k].set(0, 0, 0); this.cur.fill(0, 3 * k, 3 * k + 3); return; }
      const r = JIGGLE.regions[s.ri];
      o.set(this.springs.x[3 * k], this.springs.x[3 * k + 1], this.springs.x[3 * k + 2]);
      const len = o.length() * this.tissue[s.ri] * JIGGLE.strength;
      if (len > 0) o.setLength(softClamp(len, r.maxCm / 100)); else o.set(0, 0, 0);
      // A heavy belly cannot drop far: in the run the raised thigh is right below it.
      if (r.downCm && o.y < 0) o.y = -softClamp(-o.y, r.downCm / 100);
      this.peak[k] = Math.max(this.peak[k], o.length() * d.maxW[s.ri]);
      this.uniform.value[k].copy(o).applyMatrix3(_m3); // world -> mesh local (root scale)
      this.cur[3 * k] = this.uniform.value[k].x; this.cur[3 * k + 1] = this.uniform.value[k].y; this.cur[3 * k + 2] = this.uniform.value[k].z;
    });
  }

  /** QA: displayed offsets per slot (world cm) and max vertex displacement per slot since resetPeaks(). */
  state() {
    const d = this.mesh && this.data.get(this.mesh);
    const r2 = (x) => Math.round(x * 1000) / 1000;
    return {
      enabled: this.enabled, strength: JIGGLE.strength, atRest: this.springs.atRest,
      tissue: Object.fromEntries(JIGGLE.regions.map((r, i) => [r.name, r2(this.tissue[i])])),
      maxWeight: d ? Object.fromEntries(JIGGLE.regions.map((r, i) => [r.name, r2(d.maxW[i])])) : null,
      offsetCm: Object.fromEntries(SLOTS.map((s, k) => [`${JIGGLE.regions[s.ri].name}${s.side}`, this.out[k].toArray().map((x) => r2(x * 100))])),
      peakCm: Object.fromEntries(SLOTS.map((s, k) => [`${JIGGLE.regions[s.ri].name}${s.side}`, r2(this.peak[k] * 100)])),
    };
  }

  resetPeaks() { this.peak.fill(0); }
}
