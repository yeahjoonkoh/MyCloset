// Depth of a point under the DRAWN skin (a posed triangle mesh), for the live-cloth tests.
// Inside = the generalised winding number of the posed body mesh at the point is above 1/2 (the drawn
// surface encloses it); depth = distance to the nearest posed triangle. Where two body volumes overlap (the
// rig's thighs pressing into each other, the calf in the thigh behind a deeply bent knee: the skinned mesh
// passes through itself) the winding number is 2: the point is inside two volumes at once (`overlap`).
//
// Why not the nearest vertex and its normal (test/pants-live.test.mjs until 2026-12-10): the posed normal of a
// vertex is its rest normal turned by the blended bone rotation, and at a bent hip or knee that is not the
// normal of the drawn triangles round it. A point beside the vertex was judged against the wrong plane: in the
// run of pants M on female 163/68, 279 of 457 "under the skin" counts (over 100 sampled frames) had a winding
// number of 0 (outside the drawn body) or lay less than 0.3 cm from its surface.
//
// The winding number (all triangles) is only computed where the nearby triangles give a reason (the nearest
// triangle, or the nearest one of a body group, faces away from the point); elsewhere the point is outside.

export class SkinDepth {
  /** @param {ArrayLike<number>} tris  body triangles (3 vertex indices each)  @param {number} nv  vertices  @param {Int8Array} group  body group per vertex (0 .. 7) */
  constructor(tris, nv, group, cell = 2) {
    this.T = Uint32Array.from(tris); this.nv = nv; this.group = group; this.cell = cell;
    const nt = this.T.length / 3;
    this.tg = new Int8Array(nt);
    for (let t = 0; t < nt; t++) { const g = group[this.T[3 * t]]; this.tg[t] = g === group[this.T[3 * t + 1]] && g === group[this.T[3 * t + 2]] ? g : -1; }
    // vertex -> triangles
    const cnt = new Int32Array(nv + 1);
    for (const v of this.T) cnt[v + 1]++;
    for (let v = 0; v < nv; v++) cnt[v + 1] += cnt[v];
    this.vtS = cnt; this.vt = new Int32Array(this.T.length);
    const fill = cnt.slice(0, nv);
    for (let k = 0; k < this.T.length; k++) this.vt[fill[this.T[k]]++] = (k / 3) | 0;
    this.stamp = new Int32Array(nt); this.st = 0;
    this.hd = new Int32Array(1 << 16); this.nx = new Int32Array(nv);
    this.gd = new Float64Array(8); this.gs = new Float64Array(8);
    this.q = new Float64Array(3);
  }

  /** Posed vertex positions (3 per vertex, cm). */
  pose(P) {
    this.P = P;
    const { hd, nx, cell } = this;
    hd.fill(-1);
    for (let v = 0; v < this.nv; v++) { const h = this._h(Math.floor(P[3 * v] / cell), Math.floor(P[3 * v + 1] / cell), Math.floor(P[3 * v + 2] / cell)); nx[v] = hd[h]; hd[h] = v; }
  }

  _h(i, j, k) { return ((i * 92837111) ^ (j * 689287499) ^ (k * 283923481)) & (this.hd.length - 1); }

  /**
   * Point (px, py, pz): sets this.d (distance to the nearest triangle within ~3 cm, Infinity if none),
   * this.inside, this.W (winding number, 0 when not computed). Returns this.inside.
   */
  query(px, py, pz) {
    const { P, T, hd, nx, cell, vt, vtS, stamp, tg, gd, gs } = this;
    const st = ++this.st;
    this.W = 0; this.inside = false; this.d = Infinity;
    gd.fill(Infinity); gs.fill(0);
    const ci = Math.floor(px / cell), cj = Math.floor(py / cell), ck = Math.floor(pz / cell);
    let bd = Infinity, sgn = 0, tie = 0, nxs = 0, nys = 0, nzs = 0, bqx = 0, bqy = 0, bqz = 0;
    const ties = this.ties ?? (this.ties = []);
    ties.length = 0;
    for (let a = -1; a <= 1; a++) for (let e = -1; e <= 1; e++) for (let g = -1; g <= 1; g++) for (let v = hd[this._h(ci + a, cj + e, ck + g)]; v >= 0; v = nx[v]) {
      if ((P[3 * v] - px) ** 2 + (P[3 * v + 1] - py) ** 2 + (P[3 * v + 2] - pz) ** 2 > 9) continue;
      for (let k = vtS[v]; k < vtS[v + 1]; k++) {
        const t = vt[k];
        if (stamp[t] === st) continue;
        stamp[t] = st;
        const d2 = this._cpt(px, py, pz, t);
        const q = this.q;
        // face normal (unnormalised -> unit)
        const a3 = 3 * T[3 * t], b3 = 3 * T[3 * t + 1], c3 = 3 * T[3 * t + 2];
        const ux = P[b3] - P[a3], uy = P[b3 + 1] - P[a3 + 1], uz = P[b3 + 2] - P[a3 + 2], wx = P[c3] - P[a3], wy = P[c3 + 1] - P[a3 + 1], wz = P[c3 + 2] - P[a3 + 2];
        let fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
        const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1; fx /= fl; fy /= fl; fz /= fl;
        const side = (px - q[0]) * fx + (py - q[1]) * fy + (pz - q[2]) * fz;
        const gi = tg[t];
        if (gi >= 0 && d2 < gd[gi]) { gd[gi] = d2; gs[gi] = side; }
        if (d2 < bd - 1e-9) { bd = d2; ties.length = 0; ties.push(t); bqx = q[0]; bqy = q[1]; bqz = q[2]; }
        else if (d2 < bd + 1e-9) ties.push(t);
      }
    }
    if (bd === Infinity) return false;
    this.d = Math.sqrt(bd);
    // pseudo-normal at the nearest point: angle-weighted over the triangles that share it (a vertex), mean (an edge), the face (inside a face)
    for (const t of ties) {
      const a3 = 3 * T[3 * t], b3 = 3 * T[3 * t + 1], c3 = 3 * T[3 * t + 2];
      const ux = P[b3] - P[a3], uy = P[b3 + 1] - P[a3 + 1], uz = P[b3 + 2] - P[a3 + 2], wx = P[c3] - P[a3], wy = P[c3 + 1] - P[a3 + 1], wz = P[c3 + 2] - P[a3 + 2];
      let fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
      const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1; fx /= fl; fy /= fl; fz /= fl;
      let wt = 1;
      if (ties.length > 2) { // a shared vertex: the triangle's angle there
        let k0 = a3, kd = Infinity;
        for (const o of [a3, b3, c3]) { const dd = (P[o] - bqx) ** 2 + (P[o + 1] - bqy) ** 2 + (P[o + 2] - bqz) ** 2; if (dd < kd) { kd = dd; k0 = o; } }
        const [o1, o2] = k0 === a3 ? [b3, c3] : k0 === b3 ? [c3, a3] : [a3, b3];
        const e1x = P[o1] - P[k0], e1y = P[o1 + 1] - P[k0 + 1], e1z = P[o1 + 2] - P[k0 + 2], e2x = P[o2] - P[k0], e2y = P[o2 + 1] - P[k0 + 1], e2z = P[o2 + 2] - P[k0 + 2];
        wt = Math.acos(Math.max(-1, Math.min(1, (e1x * e2x + e1y * e2y + e1z * e2z) / ((Math.hypot(e1x, e1y, e1z) * Math.hypot(e2x, e2y, e2z)) || 1))));
      }
      nxs += wt * fx; nys += wt * fy; nzs += wt * fz; tie++;
    }
    sgn = (px - bqx) * nxs + (py - bqy) * nys + (pz - bqz) * nzs;
    let reason = sgn < 0;
    for (let g = 0; g < gd.length && !reason; g++) if (gd[g] < Infinity && gs[g] < 0) reason = true;
    if (!reason) return false;
    this.W = this.winding(px, py, pz);
    this.inside = this.W > 0.5;
    return this.inside;
  }

  /** Generalised winding number of the posed mesh at p (sum of signed solid angles / 4 pi). */
  winding(px, py, pz) {
    const { P, T } = this;
    let W = 0;
    for (let t = 0; t < T.length; t += 3) {
      const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
      const ax = P[a] - px, ay = P[a + 1] - py, az = P[a + 2] - pz, bx = P[b] - px, by = P[b + 1] - py, bz = P[b + 2] - pz, cx = P[c] - px, cy = P[c + 1] - py, cz = P[c + 2] - pz;
      const la = Math.sqrt(ax * ax + ay * ay + az * az), lb = Math.sqrt(bx * bx + by * by + bz * bz), lc = Math.sqrt(cx * cx + cy * cy + cz * cz);
      const det = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
      const den = la * lb * lc + (ax * bx + ay * by + az * bz) * lc + (bx * cx + by * cy + bz * cz) * la + (cx * ax + cy * ay + cz * az) * lb;
      W += Math.atan2(det, den);
    }
    return W / (2 * Math.PI);
  }

  /** Squared distance from p to triangle t; the closest point into this.q (Ericson, Real-Time Collision Detection 5.1.5). */
  _cpt(px, py, pz, t) {
    const P = this.P, T = this.T, q = this.q;
    const a = 3 * T[3 * t], b = 3 * T[3 * t + 1], c = 3 * T[3 * t + 2];
    const ax = P[a], ay = P[a + 1], az = P[a + 2];
    const abx = P[b] - ax, aby = P[b + 1] - ay, abz = P[b + 2] - az, acx = P[c] - ax, acy = P[c + 1] - ay, acz = P[c + 2] - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    const set = (x, y, z) => { q[0] = x; q[1] = y; q[2] = z; return (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2; };
    if (d1 <= 0 && d2 <= 0) return set(ax, ay, az);
    const bpx = px - P[b], bpy = py - P[b + 1], bpz = pz - P[b + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return set(P[b], P[b + 1], P[b + 2]);
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return set(ax + v * abx, ay + v * aby, az + v * abz); }
    const cpx = px - P[c], cpy = py - P[c + 1], cpz = pz - P[c + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return set(P[c], P[c + 1], P[c + 2]);
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return set(ax + w * acx, ay + w * acy, az + w * acz); }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return set(P[b] + w * (P[c] - P[b]), P[b + 1] + w * (P[c + 1] - P[b + 1]), P[b + 2] + w * (P[c + 2] - P[b + 2])); }
    const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
    return set(ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
  }
}
