// Live fit map and body cover (WP21), recomputed a few times per second while the cloth moves.
// Non-allocating after construction (typed buffers reused).
// - strain: right Cauchy-Green tensor per triangle in the pattern frame, averaged per vertex,
//   smoothed `passes` times, largest principal stretch - 1, averaged over weld groups (as bind.js
//   clothFit, the static fit map of WP20);
// - cover: the body vertices that were under the settled cloth take the free-edge distance of the
//   nearest cloth vertex, both in the CURRENT POSE (body vertices skinned here; a rest-space test is
//   wrong across a rotated joint and opened see-through holes at a raised arm's armpit); everything
//   else -100 (shown).

export class LiveFit {
  /**
   * @param {object} c  cloth (solver.js)  @param {Float32Array} edgeDist  free-edge distance per cloth vertex (cm)
   * @param {Float32Array} bodyPos  body rest positions (cm)  @param {Int32Array} coverIdx  candidate body vertices
   */
  constructor(c, edgeDist, bodyPos, coverIdx, skin, opt = {}) {
    this.c = c; this.edgeDist = edgeDist; this.bodyPos = bodyPos; this.coverIdx = coverIdx; this.skin = skin;
    this.posed = new Float64Array(3 * coverIdx.length);
    this.passes = opt.passes ?? 3; this.reach = opt.reach ?? 4;
    const n = c.n, nt = c.tris.length / 3;
    this.cg = new Float64Array(3 * nt);
    this.ten = new Float64Array(3 * n); this.acc = new Float64Array(3 * n); this.cnt = new Float64Array(n);
    this.gs = new Float64Array(n); this.gn = new Float64Array(n);
    // uniform grid over the cloth (cell = reach), linked lists
    this.cell = this.reach;
    this.head = new Int32Array(1 << 14); this.next = new Int32Array(n);
  }

  /** Per-vertex strain (fraction) into out (Float32Array n). Returns the max. */
  strain(out) {
    const { c, cg, cnt } = this, x = c.x, T = c.tris, Ti = c.triInv, n = c.n, rep = c.rep;
    let ten = this.ten, acc = this.acc;
    for (let t = 0, k = 0; t < T.length; t += 3, k++) {
      const a = 3 * T[t], b = 3 * T[t + 1], d = 3 * T[t + 2];
      const i00 = Ti[4 * k], i01 = Ti[4 * k + 1], i10 = Ti[4 * k + 2], i11 = Ti[4 * k + 3];
      let A = 0, B = 0, C = 0;
      for (let q = 0; q < 3; q++) {
        const e1 = x[b + q] - x[a + q], e2 = x[d + q] - x[a + q];
        const f0 = e1 * i00 + e2 * i10, f1 = e1 * i01 + e2 * i11;
        A += f0 * f0; B += f0 * f1; C += f1 * f1;
      }
      cg[3 * k] = A; cg[3 * k + 1] = B; cg[3 * k + 2] = C;
    }
    ten.fill(0); cnt.fill(0);
    for (let t = 0, k = 0; t < T.length; t += 3, k++) for (let q = 0; q < 3; q++) {
      const v = T[t + q];
      ten[3 * v] += cg[3 * k]; ten[3 * v + 1] += cg[3 * k + 1]; ten[3 * v + 2] += cg[3 * k + 2]; cnt[v]++;
    }
    for (let i = 0; i < n; i++) { const w = cnt[i] || 1; ten[3 * i] /= w; ten[3 * i + 1] /= w; ten[3 * i + 2] /= w; }
    for (let p = 0; p < this.passes; p++) {
      acc.fill(0);
      for (let t = 0; t < T.length; t += 3) {
        const a = T[t], b = T[t + 1], d = T[t + 2];
        for (let q = 0; q < 3; q++) {
          const m = (ten[3 * a + q] + ten[3 * b + q] + ten[3 * d + q]) / 3;
          acc[3 * a + q] += m; acc[3 * b + q] += m; acc[3 * d + q] += m;
        }
      }
      for (let i = 0; i < 3 * n; i++) { const w = cnt[(i / 3) | 0]; acc[i] = w ? 0.5 * ten[i] + (0.5 * acc[i]) / w : ten[i]; }
      const s = ten; ten = acc; acc = s;
    }
    this.ten = ten; this.acc = acc;
    const { gs, gn } = this;
    gs.fill(0); gn.fill(0);
    for (let i = 0; i < n; i++) {
      const A = ten[3 * i], B = ten[3 * i + 1], C = ten[3 * i + 2];
      const tr = 0.5 * (A + C), det = Math.sqrt(Math.max(0, 0.25 * (A - C) ** 2 + B * B));
      gs[rep[i]] += Math.sqrt(Math.max(0, tr + det)) - 1; gn[rep[i]]++;
    }
    let mx = 0;
    for (let i = 0; i < n; i++) { const e = gs[rep[i]] / gn[rep[i]]; out[i] = e; if (e > mx) mx = e; }
    return mx;
  }

  /** Body cover (cm to the nearest free edge, -100 = shown) from the posed cloth x and pose B (cm 3x4 per bone). */
  cover(x, B, out) {
    const { head, next, cell, reach, edgeDist, bodyPos, coverIdx, posed } = this, n = this.c.n, mask = head.length - 1;
    const SI = this.skin.index, SW = this.skin.weight;
    const hash = (i, j, k) => ((i * 92837111) ^ (j * 689287499) ^ (k * 283923481)) & mask;
    head.fill(-1);
    for (let q = 0; q < n; q++) {
      const h = hash(Math.floor(x[3 * q] / cell), Math.floor(x[3 * q + 1] / cell), Math.floor(x[3 * q + 2] / cell));
      next[q] = head[h]; head[h] = q;
    }
    for (let s = 0; s < coverIdx.length; s++) { // skin the candidate body vertices
      const v = coverIdx[s], px = bodyPos[3 * v], py = bodyPos[3 * v + 1], pz = bodyPos[3 * v + 2];
      let a = 0, b = 0, c = 0;
      for (let k = 0; k < 4; k++) {
        const w = SW[4 * v + k];
        if (!(w > 0)) continue;
        const o = 12 * SI[4 * v + k];
        a += w * (B[o] * px + B[o + 1] * py + B[o + 2] * pz + B[o + 3]);
        b += w * (B[o + 4] * px + B[o + 5] * py + B[o + 6] * pz + B[o + 7]);
        c += w * (B[o + 8] * px + B[o + 9] * py + B[o + 10] * pz + B[o + 11]);
      }
      posed[3 * s] = a; posed[3 * s + 1] = b; posed[3 * s + 2] = c;
    }
    out.fill(-100);
    const r2 = reach * reach;
    for (let s = 0; s < coverIdx.length; s++) {
      const px = posed[3 * s], py = posed[3 * s + 1], pz = posed[3 * s + 2];
      const ci = Math.floor(px / cell), cj = Math.floor(py / cell), ck = Math.floor(pz / cell);
      let bd = r2, best = -1;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) {
        for (let q = head[hash(ci + a, cj + b, ck + e)]; q >= 0; q = next[q]) {
          const d = (x[3 * q] - px) ** 2 + (x[3 * q + 1] - py) ** 2 + (x[3 * q + 2] - pz) ** 2;
          if (d < bd) { bd = d; best = q; }
        }
      }
      if (best >= 0) out[coverIdx[s]] = edgeDist[best];
    }
    return out;
  }
}
