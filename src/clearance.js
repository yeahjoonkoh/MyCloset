// Heavy-body limb clearance (PLAN.md sections 12-13, WP7 / WP11). The clips were authored on the
// Basis body; on big bodies the hanging arms would sink into the flanks and the inner thighs merge.
// The animator adds small outward (abduction) angles on top of the clip.
// - Legs: a smooth formula of the solved measurements (clearanceAngles, unchanged since WP7).
// - Arms (WP11): fitted to the actual geometry. A private sampler skeleton is posed with each clip
//   at several phases; the morphed rest mesh is skinned on the CPU; the torso / hips / thighs
//   ("obstacle", every vertex not on an arm, shoulder, neck or head) are binned into a (height,
//   depth) grid holding the outermost |x| per cell; the arm's own vertices (mid upper arm down to
//   the fingertips) must stay outside that silhouette (forearm / hand by `gapCm`, upper arm by
//   `upperGapCm`). The smallest extra angle that achieves this is found by regula falsi per sampled
//   phase and arm; each arm gets the largest as one steady angle per clip; 0 where the clip's own
//   hang is already clear (basis and slim bodies are therefore unchanged). The fit is always against
//   the skin: a worn garment is simulated cloth that the arm pushes aside, not an obstacle.

import * as THREE from 'three';
import { Animator } from './animation.js';
import { applyJoints } from './skeleton.js';

const DEG = Math.PI / 180;

/** Leg formula constants (degrees per cm of radial growth; soft onset in cm; caps in degrees). */
export const CLEARANCE = {
  legDegPerCm: 0.6,   // per cm of thigh radius growth
  legOnsetCm: 1.0,
  legMaxDeg: 3.5,
};

/** Arm fit constants. */
export const ARM_FIT = {
  gapCm: 1.0,         // closest forearm / hand vertex to the torso silhouette over the sampled phases (world cm)
  upperGapCm: -1.5,   // lower upper arm: may rest against / press 1.5 cm into the flank or bust side (soft tissue)
  maxDeg: 12,
  samples: 12,        // phases per clip
  cellM: 0.015,       // silhouette grid cell (m)
  midUpperArm: 0.65,  // upper-arm vertices count from this fraction of shoulder -> elbow (the armpit end may touch the chest)
};

const soft = (d, d0) => (d <= 0 ? 0 : (d * d) / (d + d0)); // ~d²/d0 near 0, ~d - d0 for large d

/**
 * Leg (and, for node tests, a nominal zero arm) angles from the solved measurements.
 * @param {Record<string, number>} basis  measurement id -> basis cm (scale 1)
 * @param {Record<string, number>} m      current measurements at root scale 1 (cm)
 * @returns {{ arm: number, leg: number }} outward angles in radians (>= 0)
 */
export function clearanceAngles(basis, m, c = CLEARANCE) {
  const grow = (id) => (basis[id] === undefined || m[id] === undefined ? 0 : Math.max(0, m[id] - basis[id]));
  const radius = (cm) => cm / (2 * Math.PI);
  const leg = radius(grow('thigh')) + 0.25 * radius(grow('hips'));
  return { arm: 0, leg: Math.min(c.legMaxDeg, c.legDegPerCm * soft(leg, c.legOnsetCm)) * DEG };
}

const Y0 = -0.1, Z0 = -0.6, NY = 170, NZ = 90; // grid: y -0.1..2.45 m, z -0.6..0.75 m at 1.5 cm

/**
 * Smallest angle in [0, max] with g(angle) >= 0 (g increasing): bracket, then bisection. (Regula
 * falsi stalled at the upper bracket end: g is a step-like function of the angle on the silhouette
 * grid, so the answers came out as 3 / 6 / 12 degrees, up to twice the need.)
 */
function solveAngle(g, max) {
  let a = 0;
  if (g(0) >= 0) return 0;
  let b = 3 * DEG, fb = g(b);
  while (fb < 0 && b < max) { a = b; b = Math.min(max, b * 2); fb = g(b); }
  if (fb < 0) return max;
  for (let it = 0; it < 7 && b - a > 0.05 * DEG; it++) {
    const x = 0.5 * (a + b);
    if (g(x) < 0) a = x; else b = x;
  }
  return b;
}

export class ArmFit {
  /** @param {object} animData  the Animator constructor data (clips, hipsRest, names, sourceLocal) */
  constructor(animData, c = ARM_FIT) {
    this.data = animData;
    this.c = c;
    this.cache = new WeakMap(); // mesh -> prepared sampler + vertex sets
    this.grids = [];
    this.last = null;           // QA: { clip: { deg, gapCm0, gapCm } }
  }

  /** Per mesh: sampler skeleton (same bone order) and the arm / obstacle vertex sets. */
  _prepare(mesh, skel) {
    let p = this.cache.get(mesh);
    if (p) return p;
    const src = mesh.skeleton.bones;
    const bones = src.map((b) => Object.assign(new THREE.Bone(), { name: b.name }));
    const root = new THREE.Group();
    src.forEach((b, i) => {
      const parent = src.indexOf(b.parent);
      (parent >= 0 ? bones[parent] : root).add(bones[i]);
    });
    const inv = src.map(() => new THREE.Matrix4());
    const sampler = new Animator(this.data);
    sampler.attach({ skeleton: { bones } });
    const names = src.map((b) => b.name);
    const si = mesh.geometry.attributes.skinIndex;
    const sw = mesh.geometry.attributes.skinWeight;
    const base = mesh.geometry.attributes.position;
    const sides = {};
    const obst = [];
    const isChain = (n) => /^(Left|Right)(Shoulder|Arm|ForeArm|Hand)/.test(n) || n === 'Neck' || n === 'Head';
    for (const side of ['Left', 'Right']) {
      const head = (n) => skel.heads[skel.index.get(side + n)];
      const sh = head('Arm');
      const el = head('ForeArm');
      const upper = Math.hypot(el[0] - sh[0], el[1] - sh[1], el[2] - sh[2]);
      const arm = [];
      const low = [];
      for (let i = 0; i < base.count; i++) {
        let armW = 0, lowW = 0;
        for (let k = 0; k < 4; k++) {
          const n = names[si.getComponent(i, k)];
          const w = sw.getComponent(i, k);
          if (n === `${side}Arm`) armW += w;
          else if (n.startsWith(`${side}ForeArm`) || n.startsWith(`${side}Hand`)) lowW += w;
        }
        if (armW + lowW < 0.98) continue;
        const d = Math.hypot(base.getX(i) - sh[0], base.getY(i) - sh[1], base.getZ(i) - sh[2]);
        if (lowW >= 0.5 || d >= this.c.midUpperArm * upper) { arm.push(i); low.push(lowW >= 0.5 ? 1 : 0); }
      }
      sides[side] = { idx: Int32Array.from(arm), low: Uint8Array.from(low) };
    }
    for (let i = 0; i < base.count; i++) {
      let chain = 0;
      for (let k = 0; k < 4; k++) if (isChain(names[si.getComponent(i, k)])) chain += sw.getComponent(i, k);
      if (chain < 0.05) obst.push(i);
    }
    p = { bones, root, inv, sampler, sides, obst: Int32Array.from(obst), si, sw,
      mats: new Float64Array(16 * bones.length), idx: new Map(names.map((n, i) => [n, i])) };
    this.cache.set(mesh, p);
    return p;
  }

  /** Skin vertex i of `rest` with the current sampler matrices into out[0..2]. */
  static _skin(p, rest, i, out) {
    const x = rest[3 * i], y = rest[3 * i + 1], z = rest[3 * i + 2];
    out[0] = 0; out[1] = 0; out[2] = 0;
    for (let k = 0; k < 4; k++) {
      const w = p.sw.getComponent(i, k);
      if (!w) continue;
      const m = p.mats;
      const o = 16 * p.si.getComponent(i, k);
      out[0] += w * (m[o] * x + m[o + 4] * y + m[o + 8] * z + m[o + 12]);
      out[1] += w * (m[o + 1] * x + m[o + 5] * y + m[o + 9] * z + m[o + 13]);
      out[2] += w * (m[o + 2] * x + m[o + 6] * y + m[o + 10] * z + m[o + 14]);
    }
    return out;
  }

  /** Pose the sampler at clip time t and refresh the skinning matrices. */
  _pose(p, id, t) {
    p.sampler.seek(id, t);
    p.root.updateMatrixWorld(true);
    const m = new THREE.Matrix4();
    p.bones.forEach((b, j) => {
      m.multiplyMatrices(b.matrixWorld, p.inv[j]);
      p.mats.set(m.elements, 16 * j);
    });
  }

  /**
   * Fit the outward arm angle of every clip for the current body: per arm, the need at each sampled
   * phase, and the largest of them as that arm's steady angle for the clip (a constant offset adds
   * no motion of its own; the animator fades it out as the arm rises).
   * @param {string[]|null} clips  clip names to fit (default all; the viewer passes the current sex's)
   * @returns {Record<string, { duration: number, sides: number[] }>} clip name -> [left, right] radians
   */
  fit({ mesh, skel, rest, heads, leg, scale, clips = null }) {
    const p = this._prepare(mesh, skel);
    applyJoints({ skeleton: { bones: p.bones, boneInverses: p.inv } }, skel, heads);
    const hips = heads[skel.index.get('Hips')];
    const gap = [this.c.upperGapCm / 100 / scale, this.c.gapCm / 100 / scale]; // [upper arm, forearm + hand]
    const max = this.c.maxDeg * DEG;
    const out = {};
    this.last = {};
    for (const id of clips ?? Object.keys(p.sampler.clips)) { // only the shown body's clips
      const duration = p.sampler.clips[id].duration;
      const n = this.c.samples;
      const need = [[], []]; // [left, right] per sampled phase
      const at = [[], []];
      for (let f = 0; f < n; f++) {
        const t = (f / n) * duration;
        p.sampler.setBody(hips, { arm: 0, leg }, { blend: false });
        const grid = this._obstacle(p, rest, id, t, 0);
        for (let s = 0; s < 2; s++) {
          const g = (th) => this._minGap(p, rest, id, [t], [grid], hips, leg, th, gap, s);
          need[s].push(solveAngle(g, max));
          at[s].push(this.arg);
        }
      }
      // one steady angle per clip and arm: the largest the clip needs anywhere. A curve over the clip
      // time (the old fit) dipped and recovered every stride: motion the clip does not have.
      const sides = need.map((a) => Math.max(...a));
      out[id] = { duration, sides };
      const deg = (r) => Math.round((r / DEG) * 100) / 100;
      this.last[id] = { maxDeg: deg(Math.max(...sides)), sides: sides.map(deg), need: need.map((a) => a.map(deg)), at };
    }
    p.sampler.setBody(hips, { arm: 0, leg }, { blend: false });
    return out;
  }

  /** Outermost torso |x| per (y, z) cell and side for frame f (dilated by one cell). */
  _obstacle(p, rest, id, t, f) {
    this._pose(p, id, t);
    const cell = this.c.cellM;
    const grid = this.grids[f] ?? (this.grids[f] = [new Float32Array(NY * NZ), new Float32Array(NY * NZ), new Float32Array(NY * NZ)]);
    const [L, R, tmp] = grid;
    L.fill(-1); R.fill(-1);
    const v = [0, 0, 0];
    const sY = Math.min(p.bones[p.idx.get('LeftArm')].getWorldPosition(new THREE.Vector3()).y,
      p.bones[p.idx.get('RightArm')].getWorldPosition(new THREE.Vector3()).y) - 0.06;
    for (const i of p.obst) {
      ArmFit._skin(p, rest, i, v);
      if (v[1] > sY) continue;
      const iy = Math.floor((v[1] - Y0) / cell), iz = Math.floor((v[2] - Z0) / cell);
      if (iy < 0 || iy >= NY || iz < 0 || iz >= NZ) continue;
      const c = iy * NZ + iz;
      if (v[0] > 0.01 && v[0] > L[c]) L[c] = v[0];
      if (v[0] < -0.01 && -v[0] > R[c]) R[c] = -v[0];
    }
    for (const g of [L, R]) {
      tmp.set(g);
      for (let iy = 1; iy < NY - 1; iy++) {
        for (let iz = 1; iz < NZ - 1; iz++) {
          let m = -1;
          for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) m = Math.max(m, tmp[(iy + dy) * NZ + iz + dz]);
          g[iy * NZ + iz] = m;
        }
      }
    }
    return [L, R];
  }

  /** Smallest (arm |x| - silhouette |x| - target gap) over the arm vertices of both sides (or side `only`: 0 left, 1 right) and phases. */
  _minGap(p, rest, id, times, grids, hips, leg, theta, gap, only = -1) {
    p.sampler.setBody(hips, { arm: theta, leg }, { blend: false });
    const cell = this.c.cellM;
    const v = [0, 0, 0];
    let min = Infinity;
    times.forEach((t, f) => {
      this._pose(p, id, t);
      for (const [s, side] of [[0, 'Left'], [1, 'Right']]) {
        if (only >= 0 && s !== only) continue;
        const g = grids[f][s];
        const sign = s === 0 ? 1 : -1;
        const { idx, low } = p.sides[side];
        for (let a = 0; a < idx.length; a++) {
          const i = idx[a];
          ArmFit._skin(p, rest, i, v);
          const iy = Math.floor((v[1] - Y0) / cell), iz = Math.floor((v[2] - Z0) / cell);
          if (iy < 0 || iy >= NY || iz < 0 || iz >= NZ) continue;
          const o = g[iy * NZ + iz];
          if (o < 0) continue;
          const gp = sign * v[0] - o - gap[low[a]];
          if (gp < min) { min = gp; this.arg = { i, side, t, lower: low[a], y: v[1], z: v[2], gapCm: (gp + gap[low[a]]) * 100 }; }
        }
      }
    });
    return min;
  }
}
