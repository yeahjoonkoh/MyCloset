// Cloth self-collision (WP20): particle-particle repulsion through a spatial hash. Pairs closer
// than `dist` are pushed apart unless they are neighbours in the material (same weld group, or
// the same piece and less than `skip` cm apart on the flat pattern). With a 2 cm mesh this does not
// stop every triangle crossing, but it keeps folds from collapsing into each other and keeps the
// sleeve and the torso side, and the front and back, from passing through each other.

export const SELF = { dist: 0.7, skip: 3.2, every: 2 };
// cloth-on-cloth friction (c.P.selfFriction, per fabric): the sliding of two touching layers during the
// substep (positions vs cl.selfPrev, the substep start) is reduced by mu x the push that separates them

export function makeSelfCollision(c, G, opt = {}) {
  const { dist, skip, every } = { ...SELF, ...opt };
  const n = c.n, V = G.mesh.vertices, piece = G.mesh.vertexPiece;
  const cell = dist, inv = 1 / cell;
  const head = new Int32Array(4096 * 4).fill(-1), mask = head.length - 1, next = new Int32Array(n);
  const hash = (i, j, k) => ((i * 92837111) ^ (j * 689287499) ^ (k * 283923481)) & mask;
  const d2 = dist * dist, s2 = skip * skip;
  let tick = 0;
  return (cl) => {
    if (!cl.welded || (tick++ % every)) return;
    const x = cl.x, w = cl.w, rep = cl.rep, mu = cl.P?.selfFriction ?? 0, pv = mu > 0 ? cl.selfPrev : null;
    head.fill(-1);
    for (let i = 0; i < n; i++) {
      if (w[i] === 0) continue;
      const h = hash(Math.floor(x[3 * i] * inv), Math.floor(x[3 * i + 1] * inv), Math.floor(x[3 * i + 2] * inv));
      next[i] = head[h]; head[h] = i;
    }
    for (let i = 0; i < n; i++) {
      if (w[i] === 0) continue;
      const ci = Math.floor(x[3 * i] * inv), cj = Math.floor(x[3 * i + 1] * inv), ck = Math.floor(x[3 * i + 2] * inv);
      // own cell (j > i) + the 13 cells "ahead" (a pair in two different cells is met once, from the cell behind)
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) {
        const fwd = a > 0 || (a === 0 && (b > 0 || (b === 0 && e > 0))), own = a === 0 && b === 0 && e === 0;
        if (!fwd && !own) continue;
        for (let j = head[hash(ci + a, cj + b, ck + e)]; j >= 0; j = next[j]) {
          if (own ? j <= i : j === i) continue;
          const dx = x[3 * j] - x[3 * i], dy = x[3 * j + 1] - x[3 * i + 1], dz = x[3 * j + 2] - x[3 * i + 2];
          const l2 = dx * dx + dy * dy + dz * dz;
          if (l2 >= d2 || l2 < 1e-12) continue;
          if (rep[i] === rep[j]) continue;
          if (piece[i] === piece[j] && (V[2 * i] - V[2 * j]) ** 2 + (V[2 * i + 1] - V[2 * j + 1]) ** 2 < s2) continue;
          const l = Math.sqrt(l2), ws = w[i] + w[j], k = (dist - l) / l / ws;
          x[3 * i] -= w[i] * k * dx; x[3 * i + 1] -= w[i] * k * dy; x[3 * i + 2] -= w[i] * k * dz;
          x[3 * j] += w[j] * k * dx; x[3 * j + 1] += w[j] * k * dy; x[3 * j + 2] += w[j] * k * dz;
          if (pv) { // static friction between the two layers, limited by mu x the normal correction
            const nx = dx / l, ny = dy / l, nz = dz / l, corr = dist - l;
            const rx = (x[3 * j] - pv[3 * j]) - (x[3 * i] - pv[3 * i]), ry = (x[3 * j + 1] - pv[3 * j + 1]) - (x[3 * i + 1] - pv[3 * i + 1]), rz = (x[3 * j + 2] - pv[3 * j + 2]) - (x[3 * i + 2] - pv[3 * i + 2]);
            const rn = rx * nx + ry * ny + rz * nz, tx = rx - rn * nx, ty = ry - rn * ny, tz = rz - rn * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
            if (tl > 1e-12) {
              const f = Math.min(1, (mu * corr) / tl) / ws;
              x[3 * i] += w[i] * f * tx; x[3 * i + 1] += w[i] * f * ty; x[3 * i + 2] += w[i] * f * tz;
              x[3 * j] -= w[j] * f * tx; x[3 * j + 1] -= w[j] * f * ty; x[3 * j + 2] -= w[j] * f * tz;
            }
          }
        }
      }
    }
  };
}
