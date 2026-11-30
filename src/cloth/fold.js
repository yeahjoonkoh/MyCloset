// Armpit corrective (2026-12-01). The rig has no pose correctives: with the arm hanging, the inner
// upper arm and the flank pass 2-4 cm through each other, where real tissue flattens against
// itself. Cloth caught there is held on the interface between the two volumes (collider.js), i.e.
// under both skins, so the skin was drawn over it.
// This computes the flattening: every skin vertex of one part that lies inside the other part (upper
// arm in the torso, flank in that side's upper arm) is moved out along the other part's normal by
// half its depth, so the two skins meet on the interface, less half a gap for the fabric held
// between them. The displacement is returned in the vertex's REST space (inverse of its blended
// skin matrix), so the page adds it before skinning and it turns with the bones during the frame
// or two it is old. It uses the live collider's own part fields through a second query
// (Object.create: own slot arrays, shared grids / clusters / pose), so the drawn skin and the
// surface the cloth collides with agree.

export const FOLD = {
  gapCm: 0.5,      // room left between the two flattened skins (fabric held in the armpit)
  onsetCm: 0.3,    // the gap share fades in over this depth (vertices on the shared armpit skin are not moved)
  maxCm: 3.5,      // largest displacement (a field error must not throw a vertex)
  nearCm: 24,      // candidates: skin within this distance of the shoulder joint (rest)
  mixed: 0.2,      // ... with less than this skin weight on the other part's bones
};

export class SkinFold {
  /**
   * @param {import('./collider.js').Collider} coll  @param {Float32Array} bodyPos  rest positions (cm)
   * @param {{ index, weight }} skin  4 bones per body vertex  @param {string[]} names  bone names
   * @param {ArrayLike<number>} heads  rest joint heads (cm, 3 per bone)
   */
  constructor(coll, bodyPos, skin, names, heads, opt = {}) {
    const C = (this.C = { ...FOLD, ...opt });
    const nv = bodyPos.length / 3, cand = [], only = [];
    const upper = names.map((n) => /^(Left|Right)Arm$/.test(n)), arm = names.map((n) => /^(Left|Right)(Arm|ForeArm)/.test(n));
    const torso = names.map((n) => /^(Hips|Spine|Spine1|Spine2|LeftShoulder|RightShoulder)$/.test(n));
    const J = ['LeftArm', 'RightArm'].map((n) => { const b = names.indexOf(n); return b < 0 ? null : [heads[3 * b], heads[3 * b + 1], heads[3 * b + 2]]; });
    for (let v = 0; v < nv; v++) {
      const x = bodyPos[3 * v], y = bodyPos[3 * v + 1], z = bodyPos[3 * v + 2], j = J[x > 0 ? 0 : 1];
      if (!j || Math.hypot(x - j[0], y - j[1], z - j[2]) > C.nearCm) continue;
      let uw = 0, aw = 0, tw = 0;
      for (let k = 0; k < 4; k++) { const w = skin.weight[4 * v + k], b = skin.index[4 * v + k]; if (upper[b]) uw += w; if (arm[b]) aw += w; else if (torso[b]) tw += w; }
      if (aw > 0.5 && tw < C.mixed) { cand.push(v); only.push(0); } // arm skin against the torso
      else if (tw > 0.5 && uw < C.mixed && y < j[1]) { cand.push(v); only.push(x > 0 ? 1 : 2); } // flank against that side's upper arm
    }
    this.idx = Int32Array.from(cand);
    this.bodyPos = bodyPos; this.skin = skin;
    this.q = Object.create(coll);
    this.q.attach(cand.length, null, Int8Array.from(only), null);
    this.x = new Float64Array(3 * cand.length); this.w = new Float64Array(cand.length).fill(1);
    this.m = new Float64Array(9 * cand.length);
    this.n = new Float64Array(3);
    this.moved = 0; this.maxCm = 0;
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
    for (let s = 0; s < idx.length; s++) {
      const d = q.probe(s, x, n);
      if (!(d < 0)) { out[3 * s] = 0; out[3 * s + 1] = 0; out[3 * s + 2] = 0; continue; }
      const push = Math.min(C.maxCm, 0.5 * -d + 0.5 * C.gapCm * Math.min(1, -d / C.onsetCm));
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
