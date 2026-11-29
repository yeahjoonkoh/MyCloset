// After the drape (WP20): what the page needs to show the settled cloth.
// - bind: each cloth vertex -> closest body triangle + barycentric weights (the page interpolates
//   the body's skin / soft-motion weights from it: the cloth follows the body by skinning while a
//   clip plays; stopgap until the cloth is simulated in motion, step 3)
// - cover: per body vertex, how far (cm) inside the garment the skin is (> margin -> hidden)
// - fit: per cloth vertex strain (largest principal stretch - 1 of the adjacent triangles) and
//   clearance to the body (cm), for the real-tension fit map; per-region maxima.
// Pure; uses a uniform hash grid over the body triangles / cloth vertices.

import { sdfAt } from './sdf.js';
import { triangleStrain } from './solver.js';

function hashGrid(points, count, cell) {
  const map = new Map();
  const key = (i, j, k) => (i * 73856093) ^ (j * 19349663) ^ (k * 83492791);
  for (let p = 0; p < count; p++) {
    const [x, y, z] = points(p);
    const k = key(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell));
    let a = map.get(k);
    if (!a) map.set(k, (a = []));
    a.push(p);
  }
  return { map, key, cell };
}

function nearbyEach(H, x, y, z, r, fn) {
  const c = H.cell, i0 = Math.floor((x - r) / c), i1 = Math.floor((x + r) / c), j0 = Math.floor((y - r) / c), j1 = Math.floor((y + r) / c), k0 = Math.floor((z - r) / c), k1 = Math.floor((z + r) / c);
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) {
    const a = H.map.get(H.key(i, j, k));
    if (a) for (const p of a) fn(p);
  }
}

/** Closest point on triangle -> barycentric (u, v, w) and squared distance. */
function baryClosest(p, A, B, C) {
  const ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], ac = [C[0] - A[0], C[1] - A[1], C[2] - A[2]], ap = [p[0] - A[0], p[1] - A[1], p[2] - A[2]];
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const d00 = dot(ab, ab), d01 = dot(ab, ac), d11 = dot(ac, ac), d20 = dot(ap, ab), d21 = dot(ap, ac);
  const den = d00 * d11 - d01 * d01 || 1e-12;
  let v = (d11 * d20 - d01 * d21) / den, w = (d00 * d21 - d01 * d20) / den;
  // clamp into the triangle (project onto the closest edge if outside)
  if (v < 0 || w < 0 || v + w > 1) {
    const seg = (P, Q) => { const d = [Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]]; const t = Math.min(1, Math.max(0, dot([p[0] - P[0], p[1] - P[1], p[2] - P[2]], d) / (dot(d, d) || 1e-12))); return t; };
    const cands = [];
    let t = seg(A, B); cands.push([1 - t, t, 0]);
    t = seg(A, C); cands.push([1 - t, 0, t]);
    t = seg(B, C); cands.push([0, 1 - t, t]);
    let best = null, bd = Infinity;
    for (const c of cands) {
      const q = [0, 1, 2].map((k) => c[0] * A[k] + c[1] * B[k] + c[2] * C[k]);
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
      if (d < bd) { bd = d; best = c; }
    }
    return [best[0], best[1], best[2], bd];
  }
  const u = 1 - v - w, q = [0, 1, 2].map((k) => u * A[k] + v * B[k] + w * C[k]);
  return [u, v, w, (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2];
}

/**
 * Closest body triangle of every cloth vertex: { tri (start index in `tris`), bary (x3), dist (cm) }.
 * Body pieces only bind to the torso / legs (never to an arm hanging next to them), sleeves to
 * anything but the forearm / hand (`allow(vertex, triangleClass)`).
 */
export function bindCloth(x, n, bodyPos, tris, allow = () => true, triClass = null) {
  const P = (i) => [bodyPos[3 * i], bodyPos[3 * i + 1], bodyPos[3 * i + 2]];
  const nt = tris.length / 3;
  const H = hashGrid((t) => { const a = P(tris[3 * t]), b = P(tris[3 * t + 1]), c = P(tris[3 * t + 2]); return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3]; }, nt, 3);
  const tri = new Int32Array(n), bary = new Float32Array(3 * n), dist = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = [x[3 * i], x[3 * i + 1], x[3 * i + 2]];
    let best = -1, bd = Infinity, bb = null;
    for (let r = 4; best < 0 && r <= 64; r *= 2) {
      nearbyEach(H, p[0], p[1], p[2], r, (t) => {
        if (triClass && !allow(i, triClass[t])) return;
        const res = baryClosest(p, P(tris[3 * t]), P(tris[3 * t + 1]), P(tris[3 * t + 2]));
        if (res[3] < bd) { bd = res[3]; best = t; bb = res; }
      });
    }
    tri[i] = Math.max(0, best) * 3;
    dist[i] = Math.sqrt(bd);
    if (bb) bary.set([bb[0], bb[1], bb[2]], 3 * i); else bary.set([1, 0, 0], 3 * i);
  }
  return { tri, bary, dist };
}

/**
 * Body vertices under the cloth: cover[i] = cm from the nearest cloth vertex to the nearest free
 * edge of the garment, if the cloth is within `reach` cm of the skin there; else -100.
 */
export function bodyCover(x, n, edgeDist, bodyPos, reach = 4) {
  const H = hashGrid((i) => [x[3 * i], x[3 * i + 1], x[3 * i + 2]], n, 2.5);
  const nb = bodyPos.length / 3, cover = new Float32Array(nb).fill(-100);
  for (let i = 0; i < nb; i++) {
    const px = bodyPos[3 * i], py = bodyPos[3 * i + 1], pz = bodyPos[3 * i + 2];
    let bd = reach * reach, best = -1;
    nearbyEach(H, px, py, pz, reach, (q) => {
      const d = (x[3 * q] - px) ** 2 + (x[3 * q + 1] - py) ** 2 + (x[3 * q + 2] - pz) ** 2;
      if (d < bd) { bd = d; best = q; }
    });
    if (best >= 0) cover[i] = edgeDist[best];
  }
  return cover;
}

/**
 * Per-vertex strain and clearance (cm) to the body. The right Cauchy-Green tensor of every
 * triangle (in its piece's pattern frame, so it is linear in the solver's noise) is averaged over
 * the incident triangles and smoothed over ~2 rings within the piece; strain = largest principal
 * stretch of the smoothed tensor - 1, averaged over weld groups. Single 2 cm triangles carry a few
 * % of solver noise; the fit map shows the fabric's tension, not that.
 */
export function clothFit(c, sdf, dist, passes = 4) {
  const nt = c.tris.length / 3, cg = new Float32Array(3 * nt);
  const st = triangleStrain(c, undefined, cg), T = c.tris, n = c.n, rep = c.rep;
  let ten = new Float64Array(3 * n);
  const cnt = new Float64Array(n);
  for (let t = 0, k = 0; t < T.length; t += 3, k++) for (let q = 0; q < 3; q++) {
    const v = T[t + q];
    ten[3 * v] += cg[3 * k]; ten[3 * v + 1] += cg[3 * k + 1]; ten[3 * v + 2] += cg[3 * k + 2]; cnt[v]++;
  }
  for (let i = 0; i < n; i++) for (let q = 0; q < 3; q++) ten[3 * i + q] /= cnt[i] || 1;
  for (let p = 0; p < passes; p++) {
    const acc = new Float64Array(3 * n), w = new Float64Array(n);
    for (let t = 0; t < T.length; t += 3) {
      const a = T[t], b = T[t + 1], d = T[t + 2];
      for (let q = 0; q < 3; q++) {
        const m = (ten[3 * a + q] + ten[3 * b + q] + ten[3 * d + q]) / 3;
        acc[3 * a + q] += m; acc[3 * b + q] += m; acc[3 * d + q] += m;
      }
      w[a]++; w[b]++; w[d]++;
    }
    for (let i = 0; i < 3 * n; i++) { const wi = w[(i / 3) | 0]; acc[i] = wi ? 0.5 * ten[i] + 0.5 * acc[i] / wi : ten[i]; }
    ten = acc;
  }
  const raw = new Float32Array(n), strain = new Float32Array(n), gs = new Float32Array(n), gn = new Float32Array(n), clear = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const A = ten[3 * i], B = ten[3 * i + 1], C = ten[3 * i + 2];
    const tr = 0.5 * (A + C), det = Math.sqrt(Math.max(0, 0.25 * (A - C) ** 2 + B * B));
    raw[i] = Math.sqrt(Math.max(0, tr + det)) - 1;
    gs[rep[i]] += raw[i]; gn[rep[i]]++;
  }
  for (let i = 0; i < n; i++) strain[i] = gs[rep[i]] / gn[rep[i]];
  for (let i = 0; i < n; i++) { const d = sdfAt(sdf, c.x[3 * i], c.x[3 * i + 1], c.x[3 * i + 2]); clear[i] = d < sdf.band - 0.01 ? d : Math.max(d, dist[i]); }
  return { strain, clear, tri: st };
}
