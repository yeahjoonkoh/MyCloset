// Narrow-band signed distance grid of one body part (WP21 live collision), in the body's rest
// space (cm). Same grid format as sdf.js (o, h, nx, ny, nz, band, d) plus:
// - cid: Uint16 per cell, the skin cluster of the closest surface vertex, propagated `reach` cm
//   beyond the band (used to map a posed point back into rest space, see collider.js);
// - cells whose closest surface feature lies on the part's open boundary (where the part was cut
//   out of the body: shoulder, hip, neck) are NaN: the sign there is meaningless, and another part
//   overlapping the cut covers that region;
// - every open boundary loop is capped with a fan (invalid cells) so the inside does not leak out;
// - the inside is extended `inner` cells past the band (d = -band - k h) so particles that got deeper
//   than the band still have a gradient that points out; with opt.body (the drape's whole-body rest
//   SDF) values are clamped / invalidated where the part is not the nearest surface (see below).
// sample(g, x, y, z, grad) returns the trilinear distance and its exact gradient (one cell lookup).

import { closest, sdfAt } from './sdf.js';

export const NONE = 65535;
const ekey = (a, b) => (a < b ? a * 1048576 + b : b * 1048576 + a);

/**
 * @param {Float32Array} P  rest positions (cm)  @param {Float32Array} N  unit vertex normals
 * @param {Uint32Array|number[]} tris  the part's triangles  @param {Uint16Array} vclu  cluster per vertex
 */
export function buildPartGrid(P0, N, tris0, vclu0, opt = {}) {
  const h = opt.cell ?? 0.5, band = opt.band ?? 1.5, reach = opt.reach ?? 4, inner = opt.inner ?? 10;
  const pad = band + reach + h;
  const { P, tris, vclu, capFrom } = capped(P0, tris0, vclu0);
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  const ecount = new Map();
  for (let t = 0; t < tris.length; t += 3) {
    for (let q = 0; q < 3; q++) {
      const i = 3 * tris[t + q];
      x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]); y0 = Math.min(y0, P[i + 1]); y1 = Math.max(y1, P[i + 1]); z0 = Math.min(z0, P[i + 2]); z1 = Math.max(z1, P[i + 2]);
      const k = ekey(tris[t + q], tris[t + ((q + 1) % 3)]);
      ecount.set(k, (ecount.get(k) ?? 0) + 1);
    }
  }
  const vOpen = new Set();
  for (let t = 0; t < tris.length; t += 3) for (let q = 0; q < 3; q++) {
    const a = tris[t + q], b = tris[t + ((q + 1) % 3)];
    if (ecount.get(ekey(a, b)) === 1) { vOpen.add(a); vOpen.add(b); }
  }
  x0 -= pad; y0 -= pad; z0 -= pad;
  const nx = Math.ceil((x1 + pad - x0) / h) + 1, ny = Math.ceil((y1 + pad - y0) / h) + 1, nz = Math.ceil((z1 + pad - z0) / h) + 1;
  const nxy = nx * ny, cells = nxy * nz;
  const d = new Float32Array(cells), best = new Float32Array(cells).fill(Infinity);
  const st = new Uint8Array(cells); // 0 unknown, 1 band, 2 open boundary, 3 filled
  const cid = new Uint16Array(cells).fill(NONE);
  const vid = new Int32Array(cells).fill(-1); // closest surface vertex (soft-tissue weights are looked up there, collider.js)
  const bc = new Float64Array(3), b2 = band * band;
  for (let t = 0; t < tris.length; t += 3) {
    const va = tris[t], vb = tris[t + 1], vc = tris[t + 2], ia = 3 * va, ib = 3 * vb, ic = 3 * vc;
    const cap = t >= capFrom; // fan over a cut: blocks the inside, never collides
    // open features of this triangle: edges ab, bc, ca and vertices
    const oab = ecount.get(ekey(va, vb)) === 1, obc = ecount.get(ekey(vb, vc)) === 1, oca = ecount.get(ekey(vc, va)) === 1;
    const oa = vOpen.has(va), ob = vOpen.has(vb), oc = vOpen.has(vc);
    const lo = (q) => Math.min(P[ia + q], P[ib + q], P[ic + q]) - band, hi = (q) => Math.max(P[ia + q], P[ib + q], P[ic + q]) + band;
    const i0 = Math.max(0, Math.ceil((lo(0) - x0) / h)), i1 = Math.min(nx - 1, Math.floor((hi(0) - x0) / h));
    const j0 = Math.max(0, Math.ceil((lo(1) - y0) / h)), j1 = Math.min(ny - 1, Math.floor((hi(1) - y0) / h));
    const k0 = Math.max(0, Math.ceil((lo(2) - z0) / h)), k1 = Math.min(nz - 1, Math.floor((hi(2) - z0) / h));
    for (let k = k0; k <= k1; k++) {
      const pz = z0 + k * h;
      for (let j = j0; j <= j1; j++) {
        const py = y0 + j * h;
        let c = k * nxy + j * nx + i0;
        for (let i = i0; i <= i1; i++, c++) {
          const px = x0 + i * h;
          closest(px, py, pz, P, ia, ib, ic, bc);
          const ex = px - (bc[0] * P[ia] + bc[1] * P[ib] + bc[2] * P[ic]);
          const ey = py - (bc[0] * P[ia + 1] + bc[1] * P[ib + 1] + bc[2] * P[ic + 1]);
          const ez = pz - (bc[0] * P[ia + 2] + bc[1] * P[ib + 2] + bc[2] * P[ic + 2]);
          const e2 = ex * ex + ey * ey + ez * ez;
          if (e2 >= b2 || e2 >= best[c]) continue;
          best[c] = e2;
          const e = Math.sqrt(e2);
          if (cap) { d[c] = e; st[c] = 2; cid[c] = vclu[bc[1] >= bc[2] ? vb : vc]; vid[c] = -1; continue; }
          const sx = bc[0] * N[ia] + bc[1] * N[ib] + bc[2] * N[ic], sy = bc[0] * N[ia + 1] + bc[1] * N[ib + 1] + bc[2] * N[ic + 1], sz = bc[0] * N[ia + 2] + bc[1] * N[ib + 2] + bc[2] * N[ic + 2];
          d[c] = ex * sx + ey * sy + ez * sz >= 0 ? e : -e;
          const za = bc[0] < 1e-7, zb = bc[1] < 1e-7, zc = bc[2] < 1e-7;
          const open = za && zb ? oc : zb && zc ? oa : za && zc ? ob : za ? obc : zb ? oca : zc ? oab : false;
          st[c] = open && e > 0.05 ? 2 : 1;
          vid[c] = bc[0] >= bc[1] && bc[0] >= bc[2] ? va : bc[1] >= bc[2] ? vb : vc;
          cid[c] = vclu[vid[c]];
        }
      }
    }
  }
  // sign + deeper interior: breadth first from the band cells (6-neighbourhood). The cells nearest
  // to a cut (cap fan / open rim, st 2) are sources too: a cell they reach first lies nearer to the
  // cut than to the part's real surface and is invalid (st 4). Without this the filled inside ran
  // on behind the cap as a stump end; carried rigidly by the limb it swung out through the skin of
  // the neighbouring part (a raised arm's stump end in front of the chest / in the armpit) and cloth
  // that touched it was "3 cm inside the arm" from one substep to the next.
  const queue = new Int32Array(cells), layer = new Uint8Array(cells);
  let qh = 0, qt = 0;
  for (let c = 0; c < cells; c++) if (st[c] === 1 || st[c] === 2) queue[qt++] = c;
  const nbr = (c, f) => {
    const i = c % nx, j = ((c - i) / nx) % ny, k = (c / nxy) | 0;
    if (i > 0) f(c - 1); if (i < nx - 1) f(c + 1); if (j > 0) f(c - nx); if (j < ny - 1) f(c + nx); if (k > 0) f(c - nxy); if (k < nz - 1) f(c + nxy);
  };
  let neg = false, L = 0;
  const fill = (q) => {
    if (st[q] !== 0) return;
    st[q] = 3;
    if (neg) { layer[q] = L + 1; d[q] = -band - (L + 1) * h; } else d[q] = band;
    queue[qt++] = q;
  };
  const fillCut = (q) => { if (st[q] !== 0) return; st[q] = 4; layer[q] = L + 1; queue[qt++] = q; };
  const cutReach = inner + Math.ceil(band / h);
  while (qh < qt) {
    const c = queue[qh++];
    L = layer[c];
    if (st[c] === 2 || st[c] === 4) { if (L < cutReach) nbr(c, fillCut); continue; }
    neg = d[c] < 0;
    if (neg && L >= inner) continue;
    nbr(c, fill);
  }
  for (let c = 0; c < cells; c++) { if (st[c] === 0) d[c] = band; else if (st[c] === 2 || st[c] === 4) d[c] = NaN; }
  // ownership against the whole body (opt.body: the drape's rest SDF, same rest space): outside the
  // body a part is never nearer than the body itself (clamp), and a value is kept only where this
  // part is (within `own` cm) the nearest surface, or the body is deep inside. This removes the
  // inside values that leak past the rim of a cut and the steep seams between parts.
  const W = opt.body, own = opt.own ?? 0.4;
  if (W) for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
    let v = d[c];
    if (!(v < band)) continue;
    const bd = sdfAt(W, x0 + i * h, y0 + j * h, z0 + k * h);
    if (st[c] === 3 && v < 0) {
      // filled inside (layer depth, not a true distance: the 6-neighbourhood overestimates it by up
      // to sqrt 3). The nearest-surface test below, without slack for that, cut a
      // shell of invalid cells just under the band (depth 1.5-2.5 cm): a particle that deep had no
      // contact at all, and 3 cm of push-out one cell further in
      // (elsewhere near the rest surface the test stays, with that slack: a fill that leaked into
      // a neighbouring part is far deeper by layers than the body is deep there)
      if (bd > 0 || (bd > -W.band + 1e-3 && -v > -bd + own + 1.2)) v = NaN;
      d[c] = v;
      continue;
    }
    if (bd > 0 && v < bd) v = bd;
    if (bd > -W.band + 1e-3 && Math.abs(v) > Math.abs(bd) + own) v = NaN;
    d[c] = v;
  }
  // cluster ids `reach` cm past the band (6-neighbourhood breadth first)
  const R = Math.ceil(reach / h);
  qh = 0; qt = 0;
  layer.fill(0);
  for (let c = 0; c < cells; c++) if (cid[c] !== NONE) queue[qt++] = c;
  let src = 0;
  const grow = (q) => { if (cid[q] !== NONE) return; cid[q] = cid[src]; vid[q] = vid[src]; layer[q] = layer[src] + 1; queue[qt++] = q; };
  while (qh < qt) {
    src = queue[qh++];
    if (layer[src] >= R) continue;
    nbr(src, grow);
  }
  return { o: [x0, y0, z0], h, nx, ny, nz, band, d, cid, vid, cells };
}

/**
 * Close every open boundary loop of the part with a fan from the loop's centroid (appended
 * vertex): cells nearest to a fan are invalid, and the fan stops the inside sign from leaking out
 * through the cut. Returns the extended positions / triangles / clusters and the first fan triangle.
 */
function capped(P0, tris0, vclu0) {
  const ecount = new Map(), next = new Map();
  for (let t = 0; t < tris0.length; t += 3) for (let q = 0; q < 3; q++) { const k = ekey(tris0[t + q], tris0[t + ((q + 1) % 3)]); ecount.set(k, (ecount.get(k) ?? 0) + 1); }
  for (let t = 0; t < tris0.length; t += 3) for (let q = 0; q < 3; q++) {
    const a = tris0[t + q], b = tris0[t + ((q + 1) % 3)];
    if (ecount.get(ekey(a, b)) === 1 && !next.has(a)) next.set(a, b);
  }
  const loops = [], seen = new Set();
  for (const s0 of next.keys()) {
    if (seen.has(s0)) continue;
    const loop = [];
    for (let v = s0; v !== undefined && !seen.has(v); v = next.get(v)) { seen.add(v); loop.push(v); }
    if (loop.length >= 3) loops.push(loop);
  }
  const nv = P0.length / 3;
  const P = new Float32Array(P0.length + 3 * loops.length);
  P.set(P0);
  const vclu = new Uint16Array(nv + loops.length);
  vclu.set(vclu0);
  const tris = Array.from(tris0);
  const capFrom = tris.length;
  loops.forEach((loop, k) => {
    const c = nv + k;
    for (const v of loop) for (let q = 0; q < 3; q++) P[3 * c + q] += P0[3 * v + q] / loop.length;
    vclu[c] = vclu0[loop[0]];
    for (let i = 0; i < loop.length; i++) tris.push(c, loop[i], loop[(i + 1) % loop.length]);
  });
  return { P, tris, vclu, capFrom };
}

/** Cluster id at the cell nearest to (x, y, z), or NONE. */
export function cidAt(g, x, y, z) {
  const i = Math.round((x - g.o[0]) / g.h), j = Math.round((y - g.o[1]) / g.h), k = Math.round((z - g.o[2]) / g.h);
  if (i < 0 || j < 0 || k < 0 || i >= g.nx || j >= g.ny || k >= g.nz) return NONE;
  return g.cid[k * g.nx * g.ny + j * g.nx + i];
}

/** Closest surface vertex at the cell nearest to (x, y, z), or -1. */
export function vidAt(g, x, y, z) {
  const i = Math.round((x - g.o[0]) / g.h), j = Math.round((y - g.o[1]) / g.h), k = Math.round((z - g.o[2]) / g.h);
  if (i < 0 || j < 0 || k < 0 || i >= g.nx || j >= g.ny || k >= g.nz) return -1;
  return g.vid[k * g.nx * g.ny + j * g.nx + i];
}

/**
 * A per-vertex vector field f (3 per body vertex) at (x, y, z) into out[0..2]: trilinear over the eight
 * cells around the point, each with the value of its closest surface vertex (cells without one: 0).
 * Continuous in space, unlike the value of the nearest cell alone (a point moving past a cell border
 * saw the field jump by the difference between two vertices and was thrown).
 */
export function fieldAt(g, f, x, y, z, out) {
  const inv = 1 / g.h, fx = (x - g.o[0]) * inv, fy = (y - g.o[1]) * inv, fz = (z - g.o[2]) * inv;
  out[0] = 0; out[1] = 0; out[2] = 0;
  if (!(fx >= 0 && fy >= 0 && fz >= 0 && fx < g.nx - 1 && fy < g.ny - 1 && fz < g.nz - 1)) return;
  const i = fx | 0, j = fy | 0, k = fz | 0, tx = fx - i, ty = fy - j, tz = fz - k, nx = g.nx, nxy = nx * g.ny, c = k * nxy + j * nx + i, V = g.vid;
  for (let q = 0; q < 8; q++) {
    const v = V[c + (q & 1) + (q & 2 ? nx : 0) + (q & 4 ? nxy : 0)];
    if (v < 0) continue;
    const w = (q & 1 ? tx : 1 - tx) * (q & 2 ? ty : 1 - ty) * (q & 4 ? tz : 1 - tz);
    out[0] += w * f[3 * v]; out[1] += w * f[3 * v + 1]; out[2] += w * f[3 * v + 2];
  }
}

/** Trilinear distance at (x, y, z) and its gradient into grad[0..2]; NaN near an open boundary; +band outside the grid. */
export function sample(g, x, y, z, grad) {
  const inv = 1 / g.h;
  const fx = (x - g.o[0]) * inv, fy = (y - g.o[1]) * inv, fz = (z - g.o[2]) * inv;
  if (!(fx >= 0 && fy >= 0 && fz >= 0 && fx < g.nx - 1 && fy < g.ny - 1 && fz < g.nz - 1)) { grad[0] = 0; grad[1] = 0; grad[2] = 0; return g.band; }
  const i = fx | 0, j = fy | 0, k = fz | 0;
  const tx = fx - i, ty = fy - j, tz = fz - k;
  const nx = g.nx, nxy = nx * g.ny, D = g.d, c = k * nxy + j * nx + i;
  const d000 = D[c], d100 = D[c + 1], d010 = D[c + nx], d110 = D[c + nx + 1];
  const d001 = D[c + nxy], d101 = D[c + nxy + 1], d011 = D[c + nxy + nx], d111 = D[c + nxy + nx + 1];
  const a0 = d000 + (d100 - d000) * tx, a1 = d010 + (d110 - d010) * tx, a2 = d001 + (d101 - d001) * tx, a3 = d011 + (d111 - d011) * tx;
  const b0 = a0 + (a1 - a0) * ty, b1 = a2 + (a3 - a2) * ty;
  const gx0 = (d100 - d000) + ((d110 - d010) - (d100 - d000)) * ty, gx1 = (d101 - d001) + ((d111 - d011) - (d101 - d001)) * ty;
  grad[0] = (gx0 + (gx1 - gx0) * tz) * inv;
  grad[1] = ((a1 - a0) + ((a3 - a2) - (a1 - a0)) * tz) * inv;
  grad[2] = (b1 - b0) * inv;
  return b0 + (b1 - b0) * tz;
}

/**
 * Fill the grid with the convex hull of the rest vertices `verts` (indices into P): d = min(d, hull
 * distance). The hull is the intersection of K half-spaces (support planes in K directions spread over
 * the sphere). Used for the hand (collider.js): the gaps between the fingers and between thumb and
 * palm become solid, so no part of it is thinner than the cloth's triangles.
 */
export function fillHull(g, P, verts, K = 256) {
  if (verts.length < 4) return;
  const N = new Float64Array(3 * K), H = new Float64Array(K).fill(-Infinity);
  for (let k = 0; k < K; k++) { const y = 1 - (2 * k + 1) / K, r = Math.sqrt(1 - y * y), a = k * 2.399963229728653; N[3 * k] = r * Math.cos(a); N[3 * k + 1] = y; N[3 * k + 2] = r * Math.sin(a); }
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const v of verts) {
    const x = P[3 * v], y = P[3 * v + 1], z = P[3 * v + 2];
    lo[0] = Math.min(lo[0], x); lo[1] = Math.min(lo[1], y); lo[2] = Math.min(lo[2], z); hi[0] = Math.max(hi[0], x); hi[1] = Math.max(hi[1], y); hi[2] = Math.max(hi[2], z);
    for (let k = 0; k < K; k++) { const s = N[3 * k] * x + N[3 * k + 1] * y + N[3 * k + 2] * z; if (s > H[k]) H[k] = s; }
  }
  const { h, nx, ny, nz, band, d } = g, ix = (q, v, n) => Math.max(0, Math.min(n - 1, Math.round((v - g.o[q]) / h)));
  for (let k2 = ix(2, lo[2] - band, nz); k2 <= ix(2, hi[2] + band, nz); k2++) for (let j = ix(1, lo[1] - band, ny); j <= ix(1, hi[1] + band, ny); j++) for (let i = ix(0, lo[0] - band, nx); i <= ix(0, hi[0] + band, nx); i++) {
    const c = k2 * nx * ny + j * nx + i;
    if (Number.isNaN(d[c])) continue;
    const x = g.o[0] + i * h, y = g.o[1] + j * h, z = g.o[2] + k2 * h;
    let m = -Infinity;
    for (let k = 0; k < K; k++) { const s = N[3 * k] * x + N[3 * k + 1] * y + N[3 * k + 2] * z - H[k]; if (s > m) { m = s; if (m >= d[c]) break; } }
    if (m < d[c]) d[c] = m;
  }
}
