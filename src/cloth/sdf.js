// Narrow-band signed distance grid of the body (WP20 cloth collision). Pure typed arrays, no DOM.
// Built once per body state from the morphed rest mesh (real cm): every triangle writes the exact
// point-triangle distance into the cells within `band` of it (sign from the interpolated vertex
// normal at the closest point), then the sign of the remaining cells is propagated outward from the
// band by a breadth-first pass, so deep cells read -band (inside) or +band (outside).
// Queries: trilinear distance and a central-difference gradient (unit outward normal).

/** Closest point on triangle (a, b, c) to p (Ericson): returns barycentric weights [u, v, w] in out. */
export function closest(px, py, pz, P, ia, ib, ic, out) {
  const ax = P[ia], ay = P[ia + 1], az = P[ia + 2];
  const abx = P[ib] - ax, aby = P[ib + 1] - ay, abz = P[ib + 2] - az;
  const acx = P[ic] - ax, acy = P[ic + 1] - ay, acz = P[ic + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = 1; out[1] = 0; out[2] = 0; return; }
  const bpx = px - P[ib], bpy = py - P[ib + 1], bpz = pz - P[ib + 2];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = 0; out[1] = 1; out[2] = 0; return; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); out[0] = 1 - v; out[1] = v; out[2] = 0; return; }
  const cpx = px - P[ic], cpy = py - P[ic + 1], cpz = pz - P[ic + 2];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = 0; out[1] = 0; out[2] = 1; return; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); out[0] = 1 - w; out[1] = 0; out[2] = w; return; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); out[0] = 0; out[1] = 1 - w; out[2] = w; return; }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  out[0] = 1 - v - w; out[1] = v; out[2] = w;
}

/**
 * @param {Float32Array|Float64Array} P  vertex positions (cm, xyz)
 * @param {Float32Array|Float64Array} N  unit vertex normals
 * @param {Uint32Array|Int32Array} tris  triangles to include (vertex indices)
 * @param {{cell?: number, band?: number, pad?: number}} opt
 */
export function buildSdf(P, N, tris, opt = {}) {
  const h = opt.cell ?? 0.5, band = opt.band ?? 1.5, pad = (opt.pad ?? 2) + band;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let t = 0; t < tris.length; t++) {
    const i = 3 * tris[t];
    x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]);
    y0 = Math.min(y0, P[i + 1]); y1 = Math.max(y1, P[i + 1]);
    z0 = Math.min(z0, P[i + 2]); z1 = Math.max(z1, P[i + 2]);
  }
  x0 -= pad; y0 -= pad; z0 -= pad;
  const nx = Math.ceil((x1 + pad - x0) / h) + 1, ny = Math.ceil((y1 + pad - y0) / h) + 1, nz = Math.ceil((z1 + pad - z0) / h) + 1;
  const nxy = nx * ny, cells = nxy * nz;
  const d = new Float32Array(cells).fill(NaN);
  const bc = new Float64Array(3);
  const b2 = band * band;
  for (let t = 0; t < tris.length; t += 3) {
    const ia = 3 * tris[t], ib = 3 * tris[t + 1], ic = 3 * tris[t + 2];
    const lo = (q) => Math.min(P[ia + q], P[ib + q], P[ic + q]) - band;
    const hi = (q) => Math.max(P[ia + q], P[ib + q], P[ic + q]) + band;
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
          const qx = bc[0] * P[ia] + bc[1] * P[ib] + bc[2] * P[ic];
          const qy = bc[0] * P[ia + 1] + bc[1] * P[ib + 1] + bc[2] * P[ic + 1];
          const qz = bc[0] * P[ia + 2] + bc[1] * P[ib + 2] + bc[2] * P[ic + 2];
          const ex = px - qx, ey = py - qy, ez = pz - qz;
          const e2 = ex * ex + ey * ey + ez * ez;
          if (e2 >= b2) continue;
          const cur = d[c];
          if (cur === cur && e2 >= cur * cur) continue; // not NaN and not closer
          const sx = bc[0] * N[ia] + bc[1] * N[ib] + bc[2] * N[ic];
          const sy = bc[0] * N[ia + 1] + bc[1] * N[ib + 1] + bc[2] * N[ic + 1];
          const sz = bc[0] * N[ia + 2] + bc[1] * N[ib + 2] + bc[2] * N[ic + 2];
          const e = Math.sqrt(e2);
          d[c] = ex * sx + ey * sy + ez * sz >= 0 ? e : -e;
        }
      }
    }
  }
  // sign propagation: breadth-first from the band cells into the unknown ones
  const queue = new Int32Array(cells);
  let qh = 0, qt = 0;
  for (let c = 0; c < cells; c++) if (d[c] === d[c]) queue[qt++] = c;
  while (qh < qt) {
    const c = queue[qh++];
    const v = d[c] < 0 ? -band : band;
    const i = c % nx, j = ((c - i) / nx) % ny, k = Math.floor(c / nxy);
    const nb = [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, j > 0 ? c - nx : -1, j < ny - 1 ? c + nx : -1, k > 0 ? c - nxy : -1, k < nz - 1 ? c + nxy : -1];
    for (const q of nb) if (q >= 0 && d[q] !== d[q]) { d[q] = v; queue[qt++] = q; }
  }
  for (let c = 0; c < cells; c++) if (d[c] !== d[c]) d[c] = band;
  return { o: [x0, y0, z0], h, nx, ny, nz, band, d };
}

/** Trilinear signed distance (cm) at (x, y, z); outside the grid: +band. */
export function sdfAt(g, x, y, z) {
  const fx = (x - g.o[0]) / g.h, fy = (y - g.o[1]) / g.h, fz = (z - g.o[2]) / g.h;
  if (!(fx >= 0 && fy >= 0 && fz >= 0 && fx < g.nx - 1 && fy < g.ny - 1 && fz < g.nz - 1)) return g.band;
  const i = fx | 0, j = fy | 0, k = fz | 0;
  const tx = fx - i, ty = fy - j, tz = fz - k;
  const nx = g.nx, nxy = nx * g.ny, D = g.d;
  const c = k * nxy + j * nx + i;
  const a = D[c] + (D[c + 1] - D[c]) * tx, b = D[c + nx] + (D[c + nx + 1] - D[c + nx]) * tx;
  const e = D[c + nxy] + (D[c + nxy + 1] - D[c + nxy]) * tx, f = D[c + nxy + nx] + (D[c + nxy + nx + 1] - D[c + nxy + nx]) * tx;
  const lo = a + (b - a) * ty, hi = e + (f - e) * ty;
  return lo + (hi - lo) * tz;
}

/** Unit outward normal (central differences of the trilinear field) into out[0..2]; returns its length before normalising. */
export function sdfNormal(g, x, y, z, out) {
  const e = 0.5 * g.h;
  const gx = sdfAt(g, x + e, y, z) - sdfAt(g, x - e, y, z);
  const gy = sdfAt(g, x, y + e, z) - sdfAt(g, x, y - e, z);
  const gz = sdfAt(g, x, y, z + e) - sdfAt(g, x, y, z - e);
  const l = Math.hypot(gx, gy, gz);
  if (l < 1e-9) { out[0] = 0; out[1] = 1; out[2] = 0; return 0; }
  out[0] = gx / l; out[1] = gy / l; out[2] = gz / l;
  return l / (2 * e);
}
