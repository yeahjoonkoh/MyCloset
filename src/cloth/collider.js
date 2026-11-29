// Collision with the ANIMATED body (WP21). Pure typed arrays.
// The morphed rest mesh is split into overlapping parts by skin weight (torso incl. hips, neck and
// shoulders; each upper arm; each forearm with the hand; each upper leg). Each part has its own rest-space
// signed distance grid (partSdf.js), so a raised arm never leaves a phantom arm in the torso's
// field. A posed point x is mapped back into rest space by inverse linear blend skinning: start from
// the inverse of the nearest bone of the part, look up the skin cluster of the closest rest surface
// vertex there, map x with that cluster's inverse blended matrix, repeat until the cluster is stable
// (fixed point of LBS(r) = x). That gives the exact skinned body surface (as rendered, minus soft
// motion) in the part's grid, also across the blended joints. Discovery (which part / cluster each
// particle is near) runs a few times per frame; the per-substep projection only costs one inverse
// transform and one grid sample per (particle, part). Collider surface velocity = the cluster
// matrix change over the substep (friction carries the cloth with the body).

import { ClusterSet, boneRemap, xform } from './clusters.js';
import { buildPartGrid, cidAt, sample, NONE } from './partSdf.js';

export const COLLIDE = {
  cell: 0.5, band: 1.5, reach: 4, inner: 10, // grid (cm)
  partWeight: 0.3,  // a triangle belongs to a part if one of its vertices has >= this weight on it
  slots: 3,         // parts tracked per particle
  hops: 5,          // inverse-skinning iterations
};
export const PARTS = [ // index order matters: live.js prefers 0 (torso) for body pieces, 1 / 2 for the sleeves
  { name: 'torso', bones: ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftShoulder', 'RightShoulder'] },
  // arms: a loose (long) sleeve hangs up to ~10 cm from the skin; within that reach the arm part is
  // always tracked, or a fast arm (dance) crosses the sleeve between two discoveries (tunnelling)
  { name: 'armL', bones: ['LeftArm'], reach: 10 },
  { name: 'armR', bones: ['RightArm'], reach: 10 },
  { name: 'legL', bones: ['LeftUpLeg', 'LeftLeg'] },
  { name: 'legR', bones: ['RightUpLeg', 'RightLeg'] },
  // forearms + hands apart from the upper arms: a bent elbow is then a crease between two parts
  // (handled like the armpit), not a fold inside one field
  { name: 'foreL', bones: ['LeftForeArm', 'LeftHand'], reach: 10 },
  { name: 'foreR', bones: ['RightForeArm', 'RightHand'], reach: 10 },
];
const ARMS = new Set([1, 2, 5, 6]); // upper arms, forearms (PARTS indices)
const SAME_LIMB = { 1: 5, 5: 1, 2: 6, 6: 2 }; // upper arm <-> forearm of the same arm (the elbow crease)
const ORDER_ALL = PARTS.map((_, k) => k);
const ORDER = PARTS.map((_, p) => { const first = [p, ...(SAME_LIMB[p] !== undefined ? [SAME_LIMB[p]] : [])]; return [...first, ...ORDER_ALL.filter((k) => !first.includes(k))]; });
const NEXT = { Hips: 'Spine', Spine: 'Spine1', Spine1: 'Spine2', Spine2: 'Neck', Neck: 'Head', LeftShoulder: 'LeftArm', RightShoulder: 'RightArm',
  LeftArm: 'LeftForeArm', RightArm: 'RightForeArm', LeftForeArm: 'LeftHand', RightForeArm: 'RightHand', LeftUpLeg: 'LeftLeg', RightUpLeg: 'RightLeg' };

const _r = new Float64Array(3), _q = new Float64Array(3), _g = new Float64Array(3);

export class Collider {
  /**
   * @param {{ pos: Float32Array, nrm: Float32Array, tris: Uint32Array }} body  rest mesh (cm)
   * @param {{ index: ArrayLike<number>, weight: ArrayLike<number> }} skin  4 bones per body vertex
   * @param {string[]} names  bone names (skin index order)  @param {ArrayLike<number>} heads  rest joint heads (cm, 3 per bone)
   * @param {{ sdf?: object }} opt  sdf: the whole-body rest SDF of the drape (clamps the parts outside the body)
   */
  constructor(body, skin, names, heads, opt = {}) {
    const C = { ...COLLIDE, ...opt };
    this.C = C;
    const t0 = now();
    const nv = body.pos.length / 3, nb = names.length;
    const remap = boneRemap(names);
    const at = new Map(names.map((n, i) => [n, i]));
    const partOf = new Int8Array(nb).fill(-1);
    PARTS.forEach((p, k) => p.bones.forEach((n) => { if (at.has(n)) partOf[at.get(n)] = k; }));
    for (let b = 0; b < nb; b++) partOf[b] = partOf[remap[b]];
    // clusters and part weights per vertex
    this.clusters = new ClusterSet();
    const vclu = new Uint16Array(nv), pw = new Float32Array(PARTS.length * nv), dom = new Int16Array(nv).fill(-1);
    for (let v = 0; v < nv; v++) {
      vclu[v] = this.clusters.add(skin.index, skin.weight, 4 * v, remap);
      let bw = 0;
      for (let k = 0; k < 4; k++) {
        const w = skin.weight[4 * v + k], b = skin.index[4 * v + k];
        if (!(w > 0) || partOf[b] < 0) continue;
        pw[partOf[b] * nv + v] += w;
        if (w > bw) { bw = w; dom[v] = remap[b]; }
      }
    }
    this.clusters.finalize();
    if (this.clusters.count >= NONE) throw new Error('too many skin clusters');
    // part triangles (overlapping at the joints) and grids
    this.parts = PARTS.map((p, k) => {
      const tris = [];
      for (let t = 0; t < body.tris.length; t += 3) {
        const a = body.tris[t], b = body.tris[t + 1], c = body.tris[t + 2], o = k * nv;
        if (Math.max(pw[o + a], pw[o + b], pw[o + c]) >= C.partWeight) tris.push(a, b, c);
      }
      const reach = p.reach ?? C.reach;
      const grid = tris.length ? buildPartGrid(body.pos, body.nrm, tris, vclu, { ...C, reach, body: opt.sdf }) : null;
      return { name: p.name, reach, grid, bones: p.bones.map((n) => at.get(n)).filter((b) => b !== undefined), tris: tris.length / 3 };
    });
    // rest capsules per part bone (segment head -> next head, radius over its dominant vertices)
    this.cap = new Float64Array(7 * nb); // ax ay az bx by bz r (rest)
    for (const p of this.parts) for (const b of p.bones) {
      const a = [heads[3 * b], heads[3 * b + 1], heads[3 * b + 2]];
      const nn = NEXT[names[b]] && at.get(NEXT[names[b]]);
      let e = nn !== undefined ? [heads[3 * nn], heads[3 * nn + 1], heads[3 * nn + 2]] : null;
      let far = null, fd = 0;
      for (let v = 0; v < nv; v++) if (dom[v] === b) { const dd = (body.pos[3 * v] - a[0]) ** 2 + (body.pos[3 * v + 1] - a[1]) ** 2 + (body.pos[3 * v + 2] - a[2]) ** 2; if (dd > fd) { fd = dd; far = v; } }
      if (!e) e = far === null ? a.slice() : [0, 1, 2].map((q) => a[q] + 0.8 * (body.pos[3 * far + q] - a[q]));
      let rad = 0;
      const seg = [...a, ...e];
      for (let v = 0; v < nv; v++) if (dom[v] === b) rad = Math.max(rad, segDist(body.pos[3 * v], body.pos[3 * v + 1], body.pos[3 * v + 2], seg, 0));
      this.cap.set([...a, ...e, rad], 7 * b);
    }
    this.posed = new Float64Array(7 * nb);
    this.nb = nb;
    this.ms = now() - t0;
  }

  /**
   * Bind to a cloth of n particles (slot arrays). pref: preferred part per particle (sleeve -> its
   * arm, body pieces -> torso): projected first, and it wins where two parts pinch the cloth.
   */
  attach(n, pref = null, only = null, junction = null) {
    const S = this.C.slots;
    this.n = n;
    this.pref = pref;
    this.only = only; // per particle: -1 any part, else the only part it collides with (the hood: the torso)
    this.junction = junction; // per particle: 1 on the armhole seam (sleeve and body welded): squeezed out of a pinch, no own-part rule
    this.slotP = new Int8Array(S * n).fill(-1);
    this.slotC = new Int32Array(S * n);
    this.dmin = new Float32Array(n).fill(9);
    // contact of the last projection (deepest part): normal, depth, surface velocity
    this.contact = new Uint8Array(n);
    this.cn = new Float64Array(3 * n);
    this.cpen = new Float64Array(n);
    this.cpart = new Int8Array(n); // part of the deepest contact (to tell an elbow crease from an armpit)
    this.cvs = new Float64Array(3 * n);
  }

  /** New pose B (cm 3x4 per bone). reset = no motion since the last pose (teleport). */
  setPose(B, reset = false) {
    this.B = B;
    this.clusters.update(B, reset);
  }

  /** Which part / cluster each free particle is near (call a few times per frame). */
  discover(x, w) {
    const { B, cap, posed, parts, C } = this, S = C.slots, reach = C.reach;
    for (const p of parts) for (const b of p.bones) {
      const o = 7 * b, m = 12 * b;
      xform(B, m, cap[o], cap[o + 1], cap[o + 2], posed, o);
      xform(B, m, cap[o + 3], cap[o + 4], cap[o + 5], posed, o + 3);
      posed[o + 6] = cap[o + 6];
    }
    const Mi = this.clusters.Mi;
    for (let i = 0; i < this.n; i++) {
      const s0 = S * i;
      for (let s = 0; s < S; s++) this.slotP[s0 + s] = -1;
      if (w[i] === 0) continue;
      const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
      let used = 0;
      const only = this.only ? this.only[i] : -1;
      // search order: the particle's own part, the other part of the same arm (a sleeve's upper arm /
      // forearm), then the rest. In index order the slots could fill up with the torso, the upper arm
      // and a leg before the forearm inside a long sleeve was ever looked at (it then passed through)
      const order = this.pref ? ORDER[this.pref[i]] : ORDER_ALL;
      for (let q = 0; q < order.length && used < S; q++) {
        const k = order[q];
        const g = parts[k].grid;
        if (!g || (only >= 0 && k !== only)) continue;
        let bb = -1, bd = parts[k].reach ?? reach;
        for (const b of parts[k].bones) {
          const o = 7 * b, dd = segDist(px, py, pz, posed, o) - posed[o + 6];
          if (dd < bd) { bd = dd; bb = b; }
        }
        if (bb < 0) continue;
        // rigid inverse of the start bone, then inverse-skinning hops
        const m = 12 * bb, dx = px - B[m + 3], dy = py - B[m + 7], dz = pz - B[m + 11];
        _r[0] = B[m] * dx + B[m + 4] * dy + B[m + 8] * dz; _r[1] = B[m + 1] * dx + B[m + 5] * dy + B[m + 9] * dz; _r[2] = B[m + 2] * dx + B[m + 6] * dy + B[m + 10] * dz;
        let c = cidAt(g, _r[0], _r[1], _r[2]), ok = -1;
        for (let hop = 0; hop < C.hops && c !== NONE; hop++) {
          xform(Mi, 12 * c, px, py, pz, _q);
          const c2 = cidAt(g, _q[0], _q[1], _q[2]);
          const moved = (_q[0] - _r[0]) ** 2 + (_q[1] - _r[1]) ** 2 + (_q[2] - _r[2]) ** 2;
          if (c2 === c || (c2 !== NONE && moved < 0.04)) { ok = c2; break; }
          _r[0] = _q[0]; _r[1] = _q[1]; _r[2] = _q[2];
          c = c2;
        }
        if (ok < 0) continue;
        this.slotP[s0 + used] = k; // the preferred part (searched first) is in slot 0 when found
        this.slotC[s0 + used] = ok;
        used++;
      }
    }
  }

  /**
   * Push particles out of the body to `thick` (cm) and apply position friction relative to the
   * moving surface (mu x depth). p = positions at the start of the substep.
   */
  project(x, p, w, thick, mu, dt) {
    const { parts, slotP, slotC, contact, cn, cpen, cvs } = this, S = this.C.slots;
    const { M, Mi, Mp } = this.clusters;
    this.pinched = 0;
    for (let i = 0; i < this.n; i++) {
      contact[i] = 0;
      if (w[i] === 0) continue;
      const ix = 3 * i;
      for (let s = 0; s < S; s++) {
        const k = slotP[S * i + s];
        if (k < 0) break;
        const o = 12 * slotC[S * i + s];
        xform(Mi, o, x[ix], x[ix + 1], x[ix + 2], _r);
        const dr = sample(parts[k].grid, _r[0], _r[1], _r[2], _g);
        if (!(dr < 1.5 * thick + 0.3)) continue;
        const gl = Math.sqrt(_g[0] * _g[0] + _g[1] * _g[1] + _g[2] * _g[2]);
        if (!(gl > 1e-6)) continue;
        const gx = _g[0] / gl, gy = _g[1] / gl, gz = _g[2] / gl;
        // posed gradient = (blended matrix)^-T x rest gradient; blend skinning stretches / squashes
        // space near a bent joint, so the posed distance is the rest distance / |posed gradient|
        let nx = Mi[o] * gx + Mi[o + 4] * gy + Mi[o + 8] * gz, ny = Mi[o + 1] * gx + Mi[o + 5] * gy + Mi[o + 9] * gz, nz = Mi[o + 2] * gx + Mi[o + 6] * gy + Mi[o + 10] * gz;
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        const d = dr / nl;
        if (!(d < thick)) continue;
        const pen = thick - d;
        // pinched between two parts pushing in opposite directions (armpit, crotch): pushing out of
        // one into the other would tear the cloth apart; squeeze it out of the crease instead, along
        // the bisector of the two normals (the opening of the crease)
        if (contact[i] && nx * cn[ix] + ny * cn[ix + 1] + nz * cn[ix + 2] < -0.2) {
          this.pinched++;
          // between an arm and the torso the particle's own part wins (a sleeve stays under the arm,
          // the body piece on the chest: squeezing it out of the gap lets the arm pierce the sleeve)
          // ... but in an elbow crease (upper arm vs forearm of one arm) the cloth is squeezed out of the
          // crease like anywhere else: skipping the forearm there let it pop through the sleeve
          // ... and on the armhole seam itself (sleeve + body welded) the cloth belongs to both sides:
          // squeezed out of the armpit crease too, or a raised arm pushed through the underarm corner
          if (this.pref && !this.junction?.[i] && SAME_LIMB[k] !== this.cpart[i] && (ARMS.has(k) || ARMS.has(this.pref[i]))) continue;
          let bx = nx + cn[ix], by = ny + cn[ix + 1], bz = nz + cn[ix + 2];
          const bl = Math.sqrt(bx * bx + by * by + bz * bz);
          if (bl > 0.15) { bx /= bl; by /= bl; bz /= bl; x[ix] += pen * bx; x[ix + 1] += pen * by; x[ix + 2] += pen * bz; }
          continue;
        }
        x[ix] += pen * nx; x[ix + 1] += pen * ny; x[ix + 2] += pen * nz;
        // surface displacement over this substep at the contact point (rest point r + pen * n_rest)
        const rx = _r[0] + pen * nl * gx, ry = _r[1] + pen * nl * gy, rz = _r[2] + pen * nl * gz;
        xform(M, o, rx, ry, rz, _q);
        const sx = _q[0], sy = _q[1], sz = _q[2];
        xform(Mp, o, rx, ry, rz, _q);
        const ux = sx - _q[0], uy = sy - _q[1], uz = sz - _q[2];
        if (mu > 0) {
          const ex = x[ix] - p[ix] - ux, ey = x[ix + 1] - p[ix + 1] - uy, ez = x[ix + 2] - p[ix + 2] - uz;
          const en = ex * nx + ey * ny + ez * nz;
          const tx = ex - en * nx, ty = ey - en * ny, tz = ez - en * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
          if (tl > 1e-12) { const f = Math.min(1, (mu * pen) / tl); x[ix] -= f * tx; x[ix + 1] -= f * ty; x[ix + 2] -= f * tz; }
        }
        if (pen > cpen[i] || !contact[i]) {
          contact[i] = 1; cpen[i] = pen; this.cpart[i] = k;
          cn[ix] = nx; cn[ix + 1] = ny; cn[ix + 2] = nz;
          cvs[ix] = ux / dt; cvs[ix + 1] = uy / dt; cvs[ix + 2] = uz / dt;
        }
      }
      if (!contact[i]) cpen[i] = 0;
    }
  }

  /** Contact velocities (after the velocity update): no restitution, Coulomb friction relative to the surface. */
  friction(v, dt, mu) {
    const { contact, cn, cpen, cvs } = this;
    for (let i = 0; i < this.n; i++) {
      if (!contact[i]) continue;
      const ix = 3 * i, nx = cn[ix], ny = cn[ix + 1], nz = cn[ix + 2];
      let rx = v[ix] - cvs[ix], ry = v[ix + 1] - cvs[ix + 1], rz = v[ix + 2] - cvs[ix + 2];
      const rn = rx * nx + ry * ny + rz * nz;
      if (rn > 0) { // no restitution: the push-out moves the cloth with the surface, it does not throw it off
        v[ix] -= rn * nx; v[ix + 1] -= rn * ny; v[ix + 2] -= rn * nz;
        rx -= rn * nx; ry -= rn * ny; rz -= rn * nz;
      }
      const tx = rx - Math.min(rn, 0) * nx, ty = ry - Math.min(rn, 0) * ny, tz = rz - Math.min(rn, 0) * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl < 1e-12) continue;
      const f = Math.min(1, (mu * cpen[i]) / dt / tl);
      v[ix] -= f * tx; v[ix + 1] -= f * ty; v[ix + 2] -= f * tz;
    }
  }

  /** Signed distance of every particle to the skin (min over its parts; 9 = nothing near) -> dmin. */
  measure(x, w) {
    const { parts, slotP, slotC, dmin } = this, S = this.C.slots, Mi = this.clusters.Mi;
    let worst = 9, inside = 0;
    for (let i = 0; i < this.n; i++) {
      let dm = 9;
      if (w[i] !== 0) for (let s = 0; s < S; s++) {
        const k = slotP[S * i + s];
        if (k < 0) break;
        xform(Mi, 12 * slotC[S * i + s], x[3 * i], x[3 * i + 1], x[3 * i + 2], _r);
        const o = 12 * slotC[S * i + s];
        let d = sample(parts[k].grid, _r[0], _r[1], _r[2], _g);
        const gl = Math.sqrt(_g[0] * _g[0] + _g[1] * _g[1] + _g[2] * _g[2]);
        if (gl > 1e-6 && d < 3) {
          const nx = Mi[o] * _g[0] + Mi[o + 4] * _g[1] + Mi[o + 8] * _g[2], ny = Mi[o + 1] * _g[0] + Mi[o + 5] * _g[1] + Mi[o + 9] * _g[2], nz = Mi[o + 2] * _g[0] + Mi[o + 6] * _g[1] + Mi[o + 10] * _g[2];
          d *= gl / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
        }
        if (d < dm) dm = d;
      }
      dmin[i] = dm;
      if (dm < worst) worst = dm;
      if (dm < -0.1) inside++;
    }
    return { minD: worst, inside };
  }
}

/** Distance from p to the segment S[o..o+2] -> S[o+3..o+5]. */
function segDist(px, py, pz, S, o) {
  const ax = S[o], ay = S[o + 1], az = S[o + 2], abx = S[o + 3] - ax, aby = S[o + 4] - ay, abz = S[o + 5] - az;
  const l2 = abx * abx + aby * aby + abz * abz;
  let t = l2 > 0 ? ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - ax - t * abx, ey = py - ay - t * aby, ez = pz - az - t * abz;
  return Math.sqrt(ex * ex + ey * ey + ez * ez);
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
