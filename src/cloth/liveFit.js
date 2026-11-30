// Live fit map (WP21), recomputed a few times per second while the cloth moves.
// Non-allocating after construction (typed buffers reused).
// - strain: right Cauchy-Green tensor per triangle in the pattern frame, averaged per vertex,
//   smoothed `passes` times, largest principal stretch - 1, averaged over weld groups (as bind.js
//   clothFit, the static fit map of WP20);

export class LiveFit {
  /**
   * @param {object} c  cloth (solver.js)  @param {Float32Array} edgeDist  free-edge distance per cloth vertex (cm)
   * @param {Float32Array} bodyPos  body rest positions (cm)
   */
  constructor(c, edgeDist, bodyPos, skin, opt = {}) {
    this.c = c; this.edgeDist = edgeDist; this.bodyPos = bodyPos; this.skin = skin;
    this.passes = opt.passes ?? 3;
    const n = c.n, nt = c.tris.length / 3;
    this.cg = new Float64Array(3 * nt);
    this.ten = new Float64Array(3 * n); this.acc = new Float64Array(3 * n); this.cnt = new Float64Array(n);
    this.gs = new Float64Array(n); this.gn = new Float64Array(n);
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


}
