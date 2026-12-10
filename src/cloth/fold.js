// Body self-contact corrective (2026-12-01): armpit, and the thigh against the lower belly.
// The rig has no pose correctives: with the arm hanging, the inner upper arm and the flank pass
// 2-4 cm through each other, and a raised thigh cuts into the lower belly, where real tissue
// flattens against itself. Cloth caught there is held on the interface between the two volumes
// (collider.js), i.e. under both skins.
// This computes the flattening: every skin vertex of one part that lies inside the other part (upper
// arm or thigh in the torso; flank in that side's upper arm, lower belly / groin in that side's thigh)
// is moved out along the other part's normal: arm and flank by half the depth each (the two skins
// meet on the interface, less half a small gap), the belly by all of it (it comes to lie on the firm thigh). The displacement is returned in the vertex's REST space (inverse
// of its blended skin matrix), so the page adds it before skinning and it turns with the bones during
// the frame or two it is old. It uses the same part fields as the cloth collision through a second
// query (Object.create: own slot arrays, shared grids / clusters / pose), so the drawn skin and the
// surface the cloth collides with agree. It runs for the body at all times (bodyFold.js), garment or not.

import { sample } from './partSdf.js';

export const FOLD = {
  gapCm: 0.3,      // room left between the two flattened skins
  onsetCm: 0.3,    // the gap share fades in over this depth (vertices on the shared crease skin are not moved)
  maxCm: 5,        // largest displacement (a field error must not throw a vertex)
  maxLegCm: 12,    // ... of the belly off a raised thigh
  softCm: 2.5,     // range of the soft push of the belly near a thigh (cm)
  nearArmCm: 24,   // candidates: skin within this distance of the shoulder joint (rest)
  nearLegCm: 30,   // ... or of the hip joint (the thigh against the lower belly, the groin)
  mixed: 0.2,      // ... with less than this skin weight on the other part's bones
  mixedLeg: 0.45,  // ... (belly against the thigh: the groin crease itself, half thigh by weight, stays)
  midline: true,   // a thigh pushes only skin on its own side of the body's midline (compute; false: as before 2026-12-10)
};

export class SkinFold {
  /**
   * @param {import('./collider.js').Collider} coll  @param {Float32Array} bodyPos  rest positions (cm)
   * @param {{ index, weight }} skin  4 bones per body vertex  @param {string[]} names  bone names
   * @param {ArrayLike<number>} heads  rest joint heads (cm, 3 per bone)
   */
  constructor(coll, bodyPos, skin, names, heads, opt = {}) {
    const C = (this.C = { ...FOLD, ...opt });
    const nv = bodyPos.length / 3, cand = [], only = [], share = [], taper = [];
    const upper = names.map((n) => /^(Left|Right)Arm$/.test(n)), arm = names.map((n) => /^(Left|Right)(Arm|ForeArm)/.test(n));
    const thigh = names.map((n) => /^(Left|Right)UpLeg$/.test(n));
    const torso = names.map((n) => /^(Hips|Spine|Spine1|Spine2|LeftShoulder|RightShoulder)$/.test(n));
    const head = (n) => { const b = names.indexOf(n); return b < 0 ? null : [heads[3 * b], heads[3 * b + 1], heads[3 * b + 2]]; };
    const JA = [head('LeftArm'), head('RightArm')], JL = [head('LeftUpLeg'), head('RightUpLeg')];
    const dist = (x, y, z, j) => (j ? Math.hypot(x - j[0], y - j[1], z - j[2]) : Infinity);
    for (let v = 0; v < nv; v++) {
      const x = bodyPos[3 * v], y = bodyPos[3 * v + 1], z = bodyPos[3 * v + 2], s = x > 0 ? 0 : 1;
      const dA = dist(x, y, z, JA[s]), dL = dist(x, y, z, JL[s]);
      if (dA > C.nearArmCm && dL > C.nearLegCm) continue;
      let uw = 0, aw = 0, tw = 0, lw = 0;
      for (let k = 0; k < 4; k++) { const w = skin.weight[4 * v + k], b = skin.index[4 * v + k]; if (upper[b]) uw += w; if (arm[b]) aw += w; else if (thigh[b]) lw += w; else if (torso[b]) tw += w; }
      // arm and flank are both soft: each gives way by half the overlap. A thigh is firm and the belly
      // is not: the belly gives way completely and comes to lie on the raised thigh (share 1), the
      // thigh is not moved (meeting half way left the thigh's top inside the belly: it looked as if the
      // leg passed through the stomach)
      if (aw > 0.5 && tw < C.mixed && dA <= C.nearArmCm) { cand.push(v); only.push(0); share.push(0.5); taper.push(1); }       // arm skin against the torso
      else if (tw > 0.5) {
        const armSide = dA / C.nearArmCm < dL / C.nearLegCm;
        if (armSide && uw < C.mixed && dA <= C.nearArmCm && y < JA[s][1]) { cand.push(v); only.push(s === 0 ? 1 : 2); share.push(0.5); taper.push(1); } // flank against the upper arm
        else if (!armSide && lw < C.mixedLeg && dL <= C.nearLegCm) { cand.push(v); only.push(s === 0 ? 3 : 4); share.push(1); taper.push(Math.min(1, (C.mixedLeg - lw) / 0.3)); } // lower belly / groin against the thigh (fading out towards the crease, which belongs to both)
      }
    }
    this.idx = Int32Array.from(cand);
    this.share = Float32Array.from(share);
    this.taper = Float32Array.from(taper);
    this.bodyPos = bodyPos; this.skin = skin;
    this.q = Object.create(coll);
    this.q.attach(cand.length, null, Int8Array.from(only), null);
    this.x = new Float64Array(3 * cand.length); this.w = new Float64Array(cand.length).fill(1);
    this.m = new Float64Array(9 * cand.length);
    this.n = new Float64Array(3); this.g3 = new Float64Array(3);
    this.legBone = [names.indexOf('LeftUpLeg'), names.indexOf('RightUpLeg')];
    this.legAxis = ['Left', 'Right'].map((sd) => { const a = head(`${sd}UpLeg`) ?? [0, 0, 0], b = head(`${sd}Leg`) ?? [0, -40, 0]; const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; return [...a, ...d, d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1]; });
    // the same soft push in the rest pose (subtracted in compute): the standing body is not changed
    this.rest = new Float32Array(cand.length);
    // 1 where the rest pose has a distance to the thigh. Where it has none (the vertex lies past the
    // thigh field at the hip) there is no baseline for the soft push near the surface: such a vertex
    // moves only for real overlap. With the soft part it jumped 1 cm between frames, as its posed
    // distance flickered between "none" and "about 0" at the edge of the field.
    this.known = new Uint8Array(cand.length);
    for (let c = 0; c < cand.length; c++) {
      if (only[c] < 3) continue;
      const v = cand[c], rho = this._rho(coll.parts[only[c]].grid, this.legAxis[only[c] - 3], bodyPos[3 * v], bodyPos[3 * v + 1], bodyPos[3 * v + 2], this.n);
      this.rest[c] = rho < 90 ? 0.5 * (-rho + Math.sqrt(rho * rho + C.softCm * C.softCm)) + (rho < 0 ? C.gapCm * Math.min(1, -rho / C.onsetCm) : 0) : 0;
      this.known[c] = rho < 90 ? 1 : 0;
    }
    this.moved = 0; this.maxCm = 0;
  }

  /**
   * Signed distance (cm) from the thigh-rest-space point (rx, ry, rz) to the thigh's surface along
   * the ray from the thigh's axis through the point (negative inside); the unit ray direction into
   * u[0..2]. 99 when no surface is found within reach (far away, or no field data).
   */
  _rho(grid, A, rx, ry, rz, u) {
    const g3 = this.g3;
    const t = Math.min(1, Math.max(0, ((rx - A[0]) * A[3] + (ry - A[1]) * A[4] + (rz - A[2]) * A[5]) / A[6]));
    let ux = rx - (A[0] + t * A[3]), uy = ry - (A[1] + t * A[4]), uz = rz - (A[2] + t * A[5]);
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    u[0] = ux; u[1] = uy; u[2] = uz;
    if (!grid) return 99;
    const v0 = sample(grid, rx, ry, rz, g3);
    if (v0 === v0 && v0 >= 0) {
      if (v0 < grid.band - 1e-3) return v0;        // near the surface: the field's own distance
      // further out: back towards the axis until the surface (first sample inside)
      let prev = v0;
      for (let k = 1; k <= 18 && 0.5 * k < ul; k++) {
        const v = sample(grid, rx - 0.5 * k * ux, ry - 0.5 * k * uy, rz - 0.5 * k * uz, g3);
        if (!(v === v)) return 99;
        if (v < 0) return 0.5 * (k - 1) + 0.5 * (prev / (prev - v));
        prev = v;
      }
      return 99;
    }
    // inside (or no data next to the cut at the hip): outwards until the surface
    // (from a point without data only the stretch through known thigh counts, and the thigh must
    // begin within 3 cm: the region past the cut at the hip belongs to the torso, and counting it
    // threw single groin vertices 8 cm)
    // The depth along the ray is also held to 2.5 x the field's own (shortest) depth where the thigh
    // is entered: a ray that runs along just under the surface gave single vertices 5 cm.
    let prev = v0, inside = v0 < 0, k0 = inside ? 0 : -1, vIn = inside ? v0 : 0;
    for (let k = 1; k <= 28; k++) {
      const v = sample(grid, rx + 0.5 * k * ux, ry + 0.5 * k * uy, rz + 0.5 * k * uz, g3);
      if (!(v === v)) { if (k0 < 0 && k > 6) return 99; continue; }
      if (v < 0) { if (k0 < 0) { k0 = k; vIn = v; } inside = true; prev = v; continue; }
      if (!inside) return 99;                      // the first thing known along the ray is outside: not in the thigh
      return -Math.min(0.5 * (k - 1 - k0) + (prev < 0 ? -prev / (v - prev) : 0), 2.5 * -vIn + 0.5);
    }
    return 99;
  }

  /** Rest-space displacement (cm) of every candidate for pose B (cm 3x4 per bone) into out (Float32 3 per candidate). */
  compute(B, out) {
    const { idx, bodyPos, x, q, m, n, C } = this, SI = this.skin.index, SW = this.skin.weight;
    for (let s = 0; s < idx.length; s++) {
      const v = idx[s], px = bodyPos[3 * v], py = bodyPos[3 * v + 1], pz = bodyPos[3 * v + 2];
      let a = 0, b = 0, c = 0;
      const o9 = 9 * s;
      for (let e = 0; e < 9; e++) m[o9 + e] = 0;
      for (let k = 0; k < 4; k++) {
        const w = SW[4 * v + k];
        if (!(w > 0)) continue;
        const o = 12 * SI[4 * v + k];
        a += w * (B[o] * px + B[o + 1] * py + B[o + 2] * pz + B[o + 3]);
        b += w * (B[o + 4] * px + B[o + 5] * py + B[o + 6] * pz + B[o + 7]);
        c += w * (B[o + 8] * px + B[o + 9] * py + B[o + 10] * pz + B[o + 11]);
        for (let r = 0; r < 3; r++) for (let e = 0; e < 3; e++) m[o9 + 3 * r + e] += w * B[o + 4 * r + e];
      }
      x[3 * s] = a; x[3 * s + 1] = b; x[3 * s + 2] = c;
    }
    q.discover(x, this.w);
    let moved = 0, mx = 0;
    const only = q.only, parts = q.parts, g3 = this.g3;
    for (let s = 0; s < idx.length; s++) {
      let d, legPush = -1;
      if (only[s] >= 3 && this.legBone[only[s] - 3] >= 0) {
        // against a thigh: the thigh is one rigid bone, so the point is taken into its rest space with
        // that bone alone (the cluster search of the collider drops points near the hip, where the
        // weights blend, and those are exactly the belly vertices the thigh hits first)
        const side = only[s] - 3, o = 12 * this.legBone[side], dx = x[3 * s] - B[o + 3], dy = x[3 * s + 1] - B[o + 7], dz = x[3 * s + 2] - B[o + 11];
        const rx = B[o] * dx + B[o + 4] * dy + B[o + 8] * dz, ry = B[o + 1] * dx + B[o + 5] * dy + B[o + 9] * dz, rz = B[o + 2] * dx + B[o + 6] * dy + B[o + 10] * dz;
        // (only on its own side of the body's midline, x = 0 in the thigh's rest space: the thigh part is closed by a
        // cap over the cut at the hip, and with the thigh swung back in the run the lower back / sacrum maps past the
        // midline into that capped interior. It was pushed 2 - 4 cm sideways and back while its mirror vertex 2 cm away
        // was not moved: a step in the drawn skin over the sacrum, through the seat of the trousers (2026-12-10, 178/75 M
        // run). Faded out over 1 cm either side of the midline, so a vertex crossing it does not jump.)
        const mid = C.midline ? Math.min(1, Math.max(0, 0.5 + (side === 0 ? rx : -rx) / 2)) : 1;
        const rho = mid > 0 ? this._rho(parts[only[s]].grid, this.legAxis[side], rx, ry, rz, n) : 99;
        d = 9;
        if (rho < 90) {
          // soft tissue against a firm thigh: the belly is pushed straight away from the thigh's axis.
          // Inside the thigh it is taken out completely; near it the push fades smoothly with the
          // distance (the belly bulges over the thigh instead of being cut by it). What the same
          // rule gives in the rest pose is subtracted: the standing body is unchanged.
          const e = C.softCm, gap = rho < 0 ? C.gapCm * Math.min(1, -rho / C.onsetCm) : 0, soft = this.known[s] ? 0.5 * (-rho + Math.sqrt(rho * rho + e * e)) + gap : (rho < 0 ? -rho + gap : 0);
          legPush = Math.min(C.maxLegCm, (soft - this.rest[s]) * this.taper[s] * mid);
          if (legPush > 0.02) { d = -legPush; const ux = n[0], uy = n[1], uz = n[2]; n[0] = B[o] * ux + B[o + 1] * uy + B[o + 2] * uz; n[1] = B[o + 4] * ux + B[o + 5] * uy + B[o + 6] * uz; n[2] = B[o + 8] * ux + B[o + 9] * uy + B[o + 10] * uz; } else legPush = -1;
        }
      } else d = q.probe(s, x, n);
      if (!(d < 0)) { out[3 * s] = 0; out[3 * s + 1] = 0; out[3 * s + 2] = 0; continue; }
      const sh = this.share[s];
      const push = legPush > 0 ? Math.min(C.maxLegCm, legPush) : Math.min(C.maxCm, sh * -d + sh * C.gapCm * Math.min(1, -d / C.onsetCm));
      // rest displacement = (blended 3x3)^-1 x posed displacement
      const o = 9 * s, a = m[o], b = m[o + 1], c = m[o + 2], d1 = m[o + 3], e = m[o + 4], f = m[o + 5], g = m[o + 6], h = m[o + 7], i = m[o + 8];
      const A = e * i - f * h, Bq = -(d1 * i - f * g), Cq = d1 * h - e * g, det = a * A + b * Bq + c * Cq;
      if (!(Math.abs(det) > 1e-6)) { out[3 * s] = 0; out[3 * s + 1] = 0; out[3 * s + 2] = 0; continue; }
      const vx = push * n[0], vy = push * n[1], vz = push * n[2], id = 1 / det;
      out[3 * s] = (A * vx + (c * h - b * i) * vy + (b * f - c * e) * vz) * id;
      out[3 * s + 1] = (Bq * vx + (a * i - c * g) * vy + (c * d1 - a * f) * vz) * id;
      out[3 * s + 2] = (Cq * vx + (b * g - a * h) * vy + (a * e - b * d1) * vz) * id;
      moved++; if (push > mx) mx = push;
    }
    this.moved = moved; this.maxCm = mx;
    return out;
  }
}
