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
  const pp = makeParticleContact(c, G, dist, skip, every);
  if (!opt.tri) return pp;
  const tri = makeTriangleContact(c, opt.tri); // (a bottom in motion, live.js: vertex-triangle contact as well)
  const both = (cl) => { pp(cl); tri(cl); };
  both.reset = tri.reset; both.tri = tri;
  return both;
}

function makeParticleContact(c, G, dist, skip, every) {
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

// Vertex-triangle cloth contact with side memory (WP26c, a bottom in motion: live.js).
// The particle repulsion above keeps particles 0.7 cm apart, but the triangles are 2 cm: where trousers
// fold tightly (the front of the hip under a lifted thigh, behind a bent knee, the back of the thigh in the
// run) a particle passed through the middle of another layer's triangle, whose corners were all further
// than 0.7 cm, and the fold went through itself. 200-500 cloth edges crossed cloth triangles in every frame
// of the run (0 in the settled drape); where such a fold opens toward the viewer its inside face shows (the
// orange lip at the groin and behind the knee). Here a particle that comes within `h` of a triangle's face
// (its projection inside the triangle, not one of its corners) is kept on the side it was on at the last
// pass, `h` from the face: position change split between the particle and the triangle's corners by mass
// and barycentric weight (PBD point-triangle constraint), with cloth-on-cloth friction (c.P.selfFriction)
// limited by mu x that push. The side is remembered from the positions after the last pass (`xs`), so a
// particle that moved through a face within one pass is put back; reset() takes the current state as the
// reference (dressing).
export function makeTriangleContact(c, opt = {}) {
  const h = opt.h ?? 0.4, cell = opt.cell ?? 2.5, every = opt.every ?? 1, maxDepth = opt.maxDepth ?? 1.2;
  // candidate pairs (particle, triangle) are found every `broadEvery` passes within `margin` cm more than h
  // (a spatial hash of the particles, each triangle's box); the passes in between test only those pairs
  const broadEvery = opt.broadEvery ?? 1, margin = opt.margin ?? 0;
  const n = c.n, rep = c.rep, T0 = c.tris, inv = 1 / cell;
  const tl = [];
  for (let t = 0; t < T0.length; t += 3) { const a = rep[T0[t]], b = rep[T0[t + 1]], e = rep[T0[t + 2]]; if (a !== b && b !== e && a !== e) tl.push(a, b, e); }
  const T = Int32Array.from(tl), nt = T.length / 3;
  const HS = 1 << 14, mask = HS - 1, head = new Int32Array(HS), next = new Int32Array(n), pkey = new Int32Array(n);
  const xs = new Float64Array(3 * n);
  const parts = Int32Array.from({ length: n }, (_, i) => i).filter((i) => rep[i] === i);
  let candI = new Int32Array(4096), candT = new Int32Array(4096), nc = 0;
  let tick = 0, ready = false, since = 0;
  const OFF = 4096; // (cells as positive integers: truncation is floor)
  const hash = (i, j, k) => (Math.imul(i, 92837111) ^ Math.imul(j, 689287499) ^ Math.imul(k, 283923481)) & mask;
  const key = (i, j, k) => ((i & 1023) << 20) | ((j & 1023) << 10) | (k & 1023); // exact cell (hash collisions are filtered)
  const stats = { passes: 0, broad: 0, pairs: 0, pushes: 0, ms: 0 };
  const broad = (x, w) => {
    const r = h + margin;
    head.fill(-1);
    for (let q = 0; q < parts.length; q++) {
      const i = parts[q], ci = (x[3 * i] * inv + OFF) | 0, cj = (x[3 * i + 1] * inv + OFF) | 0, ck = (x[3 * i + 2] * inv + OFF) | 0, hh = hash(ci, cj, ck);
      pkey[i] = key(ci, cj, ck); next[i] = head[hh]; head[hh] = i;
    }
    nc = 0;
    for (let t = 0; t < nt; t++) {
      const A = T[3 * t], B = T[3 * t + 1], E = T[3 * t + 2], a = 3 * A, b = 3 * B, e = 3 * E;
      const xa = x[a], xb = x[b], xe = x[e], ya = x[a + 1], yb = x[b + 1], ye = x[e + 1], za = x[a + 2], zb = x[b + 2], ze = x[e + 2];
      const x0 = (xa < xb ? (xa < xe ? xa : xe) : (xb < xe ? xb : xe)) - r, x1 = (xa > xb ? (xa > xe ? xa : xe) : (xb > xe ? xb : xe)) + r;
      const y0 = (ya < yb ? (ya < ye ? ya : ye) : (yb < ye ? yb : ye)) - r, y1 = (ya > yb ? (ya > ye ? ya : ye) : (yb > ye ? yb : ye)) + r;
      const z0 = (za < zb ? (za < ze ? za : ze) : (zb < ze ? zb : ze)) - r, z1 = (za > zb ? (za > ze ? za : ze) : (zb > ze ? zb : ze)) + r;
      const i0 = (x0 * inv + OFF) | 0, i1 = (x1 * inv + OFF) | 0, j0 = (y0 * inv + OFF) | 0, j1 = (y1 * inv + OFF) | 0, k0 = (z0 * inv + OFF) | 0, k1 = (z1 * inv + OFF) | 0;
      for (let ci = i0; ci <= i1; ci++) for (let cj = j0; cj <= j1; cj++) for (let ck = k0; ck <= k1; ck++) {
        const kk = key(ci, cj, ck);
        for (let i = head[hash(ci, cj, ck)]; i >= 0; i = next[i]) {
          if (pkey[i] !== kk || i === A || i === B || i === E || w[i] === 0) continue;
          const xi = x[3 * i], yi = x[3 * i + 1], zi = x[3 * i + 2];
          if (xi < x0 || xi > x1 || yi < y0 || yi > y1 || zi < z0 || zi > z1) continue;
          if (nc === candI.length) { const g = (Q) => { const N = new Int32Array(2 * Q.length); N.set(Q); return N; }; candI = g(candI); candT = g(candT); }
          candI[nc] = i; candT[nc] = t; nc++;
        }
      }
    }
    stats.broad++; stats.pairs += nc;
  };
  const narrow = (cl) => {
    const x = cl.x, w = cl.w, mu = cl.P?.selfFriction ?? 0, P = cl.selfPrev;
    let pushes = 0;
    for (let q = 0; q < nc; q++) {
      const i = candI[q], t = candT[q], A = T[3 * t], B = T[3 * t + 1], E = T[3 * t + 2], a = 3 * A, b = 3 * B, e = 3 * E, ix = 3 * i;
      const ux = x[b] - x[a], uy = x[b + 1] - x[a + 1], uz = x[b + 2] - x[a + 2], vx = x[e] - x[a], vy = x[e + 1] - x[a + 1], vz = x[e + 2] - x[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(nl > 1e-9)) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const px = x[ix] - x[a], py = x[ix + 1] - x[a + 1], pz = x[ix + 2] - x[a + 2], dp = px * nx + py * ny + pz * nz;
      if (dp >= h || dp <= -h - maxDepth) continue;
      // side at the last pass (the last state's plane; a face that turned over since keeps its own sense)
      const sux = xs[b] - xs[a], suy = xs[b + 1] - xs[a + 1], suz = xs[b + 2] - xs[a + 2], svx = xs[e] - xs[a], svy = xs[e + 1] - xs[a + 1], svz = xs[e + 2] - xs[a + 2];
      const mx = suy * svz - suz * svy, my = suz * svx - sux * svz, mz = sux * svy - suy * svx;
      let s = (xs[ix] - xs[a]) * mx + (xs[ix + 1] - xs[a + 1]) * my + (xs[ix + 2] - xs[a + 2]) * mz >= 0 ? 1 : -1;
      if (nx * mx + ny * my + nz * mz < 0) s = -s;
      const sd = s * dp;
      if (sd >= h || sd <= -maxDepth) continue;
      // projection inside the triangle
      const d00 = ux * ux + uy * uy + uz * uz, d01 = ux * vx + uy * vy + uz * vz, d11 = vx * vx + vy * vy + vz * vz, den = d00 * d11 - d01 * d01;
      if (!(den > 1e-12)) continue;
      const qx = px - dp * nx, qy = py - dp * ny, qz = pz - dp * nz, d20 = qx * ux + qy * uy + qz * uz, d21 = qx * vx + qy * vy + qz * vz;
      const b1 = (d11 * d20 - d01 * d21) / den, b2 = (d00 * d21 - d01 * d20) / den, b0 = 1 - b1 - b2;
      if (b0 < 0 || b1 < 0 || b2 < 0) continue;
      // C = s (x_i - sum b_k x_k) . n - h >= 0
      const wi = w[i], wa = w[A], wb = w[B], we = w[E], W = wi + b0 * b0 * wa + b1 * b1 * wb + b2 * b2 * we;
      if (!(W > 0)) continue;
      const lam = (h - sd) / W, gx = s * nx * lam, gy = s * ny * lam, gz = s * nz * lam;
      x[ix] += wi * gx; x[ix + 1] += wi * gy; x[ix + 2] += wi * gz;
      x[a] -= wa * b0 * gx; x[a + 1] -= wa * b0 * gy; x[a + 2] -= wa * b0 * gz;
      x[b] -= wb * b1 * gx; x[b + 1] -= wb * b1 * gy; x[b + 2] -= wb * b1 * gz;
      x[e] -= we * b2 * gx; x[e + 1] -= we * b2 * gy; x[e + 2] -= we * b2 * gz;
      pushes++;
      if (mu > 0 && P) { // friction: the particle's sliding over the face during the substep, limited by mu x the push
        const rx = (x[ix] - P[ix]) - (b0 * (x[a] - P[a]) + b1 * (x[b] - P[b]) + b2 * (x[e] - P[e])), ry = (x[ix + 1] - P[ix + 1]) - (b0 * (x[a + 1] - P[a + 1]) + b1 * (x[b + 1] - P[b + 1]) + b2 * (x[e + 1] - P[e + 1])), rz = (x[ix + 2] - P[ix + 2]) - (b0 * (x[a + 2] - P[a + 2]) + b1 * (x[b + 2] - P[b + 2]) + b2 * (x[e + 2] - P[e + 2]));
        const rn = rx * nx + ry * ny + rz * nz, tx = rx - rn * nx, ty = ry - rn * ny, tz = rz - rn * nz, tlen = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (tlen > 1e-12) {
          const f = Math.min(1, (mu * (h - sd)) / tlen) / W;
          x[ix] -= wi * f * tx; x[ix + 1] -= wi * f * ty; x[ix + 2] -= wi * f * tz;
          x[a] += wa * b0 * f * tx; x[a + 1] += wa * b0 * f * ty; x[a + 2] += wa * b0 * f * tz;
          x[b] += wb * b1 * f * tx; x[b + 1] += wb * b1 * f * ty; x[b + 2] += wb * b1 * f * tz;
          x[e] += we * b2 * f * tx; x[e + 1] += we * b2 * f * ty; x[e + 2] += we * b2 * f * tz;
        }
      }
    }
    stats.pushes += pushes;
  };
  const run = (cl) => {
    if (!cl.welded || (tick++ % every)) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    if (!ready) { xs.set(cl.x.subarray(0, 3 * n)); ready = true; since = 0; }
    if (since++ % broadEvery === 0) broad(cl.x, cl.w);
    narrow(cl);
    xs.set(cl.x.subarray(0, 3 * n));
    stats.passes++;
    if (t0) stats.ms += performance.now() - t0;
  };
  run.reset = () => { ready = false; };
  run.stats = stats;
  return run;
}

// Layered cloth contact for a bottom in motion (WP26g, live.js BOTTOM.layers): the vertex-triangle contact
// above with a cheap broad phase. Candidates (particle, triangle) come from particle pairs: every `every`
// substeps the particles are hashed in cells of `reach` cm; a pair closer than that which is not
// neighbouring in the material (as the particle repulsion: other weld group, other piece or `skip` cm apart
// on the pattern) gives each particle the other's triangles whose box (+ `margin`) holds it. A point within
// h of a triangle's face is within the triangle's corner distance (~1.2 cm on the 2 cm mesh) + h of one of
// its corners, so `reach` covers it with the motion until the next broad pass. The narrow pass runs every
// substep after the body contact, with the side memory of makeTriangleContact. The particle repulsion
// (dist) is applied to the same pairs.
export function makeLayerContact(c, G, opt = {}) {
  const { dist, skip } = { ...SELF, ...opt };
  const every = opt.every ?? 3, reach = opt.reach ?? 2.0, h = opt.h ?? 0.4, margin = opt.margin ?? 0.8, maxDepth = opt.maxDepth ?? 1.2;
  const n = c.n, rep = c.rep, T0 = c.tris, V = G.mesh.vertices, piece = G.mesh.vertexPiece, act = new Int32Array(n);
  // the particles this pass moved (run.moved, { at, n }): live.js applies the body contact to them again
  const moved = new Int32Array(n), seen = new Int32Array(n).fill(-1);
  let nm = 0, pass = 0;
  const mark = (k) => { if (seen[k] !== pass) { seen[k] = pass; moved[nm++] = k; } };
  const tl = [];
  for (let t = 0; t < T0.length; t += 3) { const a = rep[T0[t]], b = rep[T0[t + 1]], e = rep[T0[t + 2]]; if (a !== b && b !== e && a !== e) tl.push(a, b, e); }
  const T = Int32Array.from(tl), nt = T.length / 3;
  // triangles of each particle (CSR)
  const vtS = new Int32Array(n + 1);
  for (let q = 0; q < T.length; q++) vtS[T[q] + 1]++;
  for (let i = 0; i < n; i++) vtS[i + 1] += vtS[i];
  const vt = new Int32Array(T.length), fill = vtS.slice(0, n);
  for (let q = 0; q < T.length; q++) vt[fill[T[q]]++] = (q / 3) | 0;
  const parts = Int32Array.from({ length: n }, (_, i) => i).filter((i) => rep[i] === i);
  const inv = 1 / reach, next = new Int32Array(n), cell = new Int32Array(n), ahead = new Int32Array(13);
  let grid = new Int32Array(1 << 16);
  let pa = new Int32Array(4096), pb = new Int32Array(4096), np = 0;
  const deg = new Int32Array(n + 1), adj = { a: new Int32Array(8192) };
  const stamp = new Int32Array(nt).fill(-1);
  let candI = new Int32Array(4096), candT = new Int32Array(4096), nc = 0;
  const xs = new Float64Array(3 * n);
  const d2 = dist * dist, s2 = skip * skip, r2 = reach * reach;
  let tick = 0, ready = false;
  const stats = { passes: 0, broad: 0, pairs: 0, cand: 0, pushes: 0 };
  const grow = (A) => { const N = new Int32Array(2 * A.length); N.set(A); return N; };
  const addCand = (i, t) => { if (nc === candI.length) { candI = grow(candI); candT = grow(candT); } candI[nc] = i; candT[nc] = t; nc++; };
  const broad = (cl) => {
    const x = cl.x, w = cl.w, mu = cl.P?.selfFriction ?? 0, pv = mu > 0 ? cl.selfPrev : null;
    // particles in a dense grid of reach-cm cells over their bounding box (+ one empty cell all round)
    let na = 0, x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let q = 0; q < parts.length; q++) {
      const i = parts[q];
      if (w[i] === 0) continue;
      act[na++] = i;
      const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; if (pz < z0) z0 = pz; if (pz > z1) z1 = pz;
    }
    if (!na) { np = 0; nc = 0; return; }
    const gx = Math.floor((x1 - x0) * inv) + 3, gy = Math.floor((y1 - y0) * inv) + 3, gz = Math.floor((z1 - z0) * inv) + 3, gxy = gx * gy, ncell = gxy * gz;
    if (grid.length < ncell) grid = new Int32Array(ncell);
    grid.fill(-1, 0, ncell);
    for (let q = 0; q < na; q++) {
      const i = act[q], cc = (((x[3 * i] - x0) * inv) | 0) + 1 + gx * ((((x[3 * i + 1] - y0) * inv) | 0) + 1) + gxy * ((((x[3 * i + 2] - z0) * inv) | 0) + 1);
      cell[i] = cc; next[i] = grid[cc]; grid[cc] = i;
    }
    // own cell (j after i in its list) + the 13 cells "ahead": every pair once
    for (let k = 0, e = 0; e < 3; e++) for (let b2 = 0; b2 < 3; b2++) for (let a2 = 0; a2 < 3; a2++) { const dz = e - 1, dy = b2 - 1, dx = a2 - 1; if (dz > 0 || (dz === 0 && (dy > 0 || (dy === 0 && dx > 0)))) ahead[k++] = dx + gx * dy + gxy * dz; }
    np = 0;
    for (let q = 0; q < na; q++) {
      const i = act[q], cc = cell[i], pix = x[3 * i], piy = x[3 * i + 1], piz = x[3 * i + 2], pci = piece[i], ui = V[2 * i], vi = V[2 * i + 1];
      for (let k = -1; k < 13; k++) {
        let j = k < 0 ? next[i] : grid[cc + ahead[k]];
        for (; j >= 0; j = next[j]) {
          const dx = x[3 * j] - pix, dy = x[3 * j + 1] - piy, dz = x[3 * j + 2] - piz;
          const l2 = dx * dx + dy * dy + dz * dz;
          if (l2 >= r2 || l2 < 1e-12) continue;
          if (pci === piece[j] && (ui - V[2 * j]) ** 2 + (vi - V[2 * j + 1]) ** 2 < s2) continue;
          if (np === pa.length) { pa = grow(pa); pb = grow(pb); }
          pa[np] = i; pb[np] = j; np++;
          if (l2 >= d2) continue;
          // particle repulsion (makeParticleContact)
          const l = Math.sqrt(l2), ws = w[i] + w[j], kk = (dist - l) / l / ws;
          x[3 * i] -= w[i] * kk * dx; x[3 * i + 1] -= w[i] * kk * dy; x[3 * i + 2] -= w[i] * kk * dz;
          x[3 * j] += w[j] * kk * dx; x[3 * j + 1] += w[j] * kk * dy; x[3 * j + 2] += w[j] * kk * dz;
          if (pv) {
            const nx = dx / l, ny = dy / l, nz = dz / l, corr = dist - l;
            const rx = (x[3 * j] - pv[3 * j]) - (x[3 * i] - pv[3 * i]), ry = (x[3 * j + 1] - pv[3 * j + 1]) - (x[3 * i + 1] - pv[3 * i + 1]), rz = (x[3 * j + 2] - pv[3 * j + 2]) - (x[3 * i + 2] - pv[3 * i + 2]);
            const rn = rx * nx + ry * ny + rz * nz, tx = rx - rn * nx, ty = ry - rn * ny, tz = rz - rn * nz, tlen = Math.sqrt(tx * tx + ty * ty + tz * tz);
            if (tlen > 1e-12) {
              const f = Math.min(1, (mu * corr) / tlen) / ws;
              x[3 * i] += w[i] * f * tx; x[3 * i + 1] += w[i] * f * ty; x[3 * i + 2] += w[i] * f * tz;
              x[3 * j] -= w[j] * f * tx; x[3 * j + 1] -= w[j] * f * ty; x[3 * j + 2] -= w[j] * f * tz;
            }
          }
        }
      }
    }
    // partners per particle (CSR), then each particle's candidate triangles: its partners' triangles whose box + margin holds it
    deg.fill(0);
    for (let q = 0; q < np; q++) { deg[pa[q] + 1]++; deg[pb[q] + 1]++; }
    for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
    if (adj.a.length < 2 * np) adj.a = new Int32Array(4 * np);
    const A = adj.a, at = fill; at.set(deg.subarray(0, n));
    for (let q = 0; q < np; q++) { A[at[pa[q]]++] = pb[q]; A[at[pb[q]]++] = pa[q]; }
    nc = 0;
    const r = h + margin;
    for (let i = 0; i < n; i++) {
      if (deg[i] === deg[i + 1]) continue;
      const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
      for (let s = deg[i]; s < deg[i + 1]; s++) {
        const j = A[s];
        for (let u = vtS[j]; u < vtS[j + 1]; u++) {
          const t = vt[u];
          if (stamp[t] === i) continue;
          stamp[t] = i;
          const ta = 3 * T[3 * t], tb = 3 * T[3 * t + 1], te = 3 * T[3 * t + 2];
          if (ta === 3 * i || tb === 3 * i || te === 3 * i) continue;
          const xa = x[ta], xb = x[tb], xe = x[te];
          if ((px < xa - r && px < xb - r && px < xe - r) || (px > xa + r && px > xb + r && px > xe + r)) continue;
          const ya = x[ta + 1], yb = x[tb + 1], ye = x[te + 1];
          if ((py < ya - r && py < yb - r && py < ye - r) || (py > ya + r && py > yb + r && py > ye + r)) continue;
          const za = x[ta + 2], zb = x[tb + 2], ze = x[te + 2];
          if ((pz < za - r && pz < zb - r && pz < ze - r) || (pz > za + r && pz > zb + r && pz > ze + r)) continue;
          addCand(i, t);
        }
      }
    }
    stats.broad++; stats.pairs += np; stats.cand += nc;
  };
  const narrow = (cl) => {
    const x = cl.x, w = cl.w, mu = cl.P?.selfFriction ?? 0, P = cl.selfPrev;
    let pushes = 0;
    nm = 0;
    for (let q = 0; q < nc; q++) {
      const i = candI[q], t = candT[q], A = T[3 * t], B = T[3 * t + 1], E = T[3 * t + 2], a = 3 * A, b = 3 * B, e = 3 * E, ix = 3 * i;
      const ux = x[b] - x[a], uy = x[b + 1] - x[a + 1], uz = x[b + 2] - x[a + 2], vx = x[e] - x[a], vy = x[e + 1] - x[a + 1], vz = x[e + 2] - x[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(nl > 1e-9)) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const px = x[ix] - x[a], py = x[ix + 1] - x[a + 1], pz = x[ix + 2] - x[a + 2], dp = px * nx + py * ny + pz * nz;
      if (dp >= h || dp <= -h - maxDepth) continue;
      const sux = xs[b] - xs[a], suy = xs[b + 1] - xs[a + 1], suz = xs[b + 2] - xs[a + 2], svx = xs[e] - xs[a], svy = xs[e + 1] - xs[a + 1], svz = xs[e + 2] - xs[a + 2];
      const mx = suy * svz - suz * svy, my = suz * svx - sux * svz, mz = sux * svy - suy * svx;
      let s = (xs[ix] - xs[a]) * mx + (xs[ix + 1] - xs[a + 1]) * my + (xs[ix + 2] - xs[a + 2]) * mz >= 0 ? 1 : -1;
      if (nx * mx + ny * my + nz * mz < 0) s = -s;
      const sd = s * dp;
      if (sd >= h || sd <= -maxDepth) continue;
      const d00 = ux * ux + uy * uy + uz * uz, d01 = ux * vx + uy * vy + uz * vz, d11 = vx * vx + vy * vy + vz * vz, den = d00 * d11 - d01 * d01;
      if (!(den > 1e-12)) continue;
      const qx = px - dp * nx, qy = py - dp * ny, qz = pz - dp * nz, d20 = qx * ux + qy * uy + qz * uz, d21 = qx * vx + qy * vy + qz * vz;
      const b1 = (d11 * d20 - d01 * d21) / den, b2 = (d00 * d21 - d01 * d20) / den, b0 = 1 - b1 - b2;
      if (b0 < 0 || b1 < 0 || b2 < 0) continue;
      const wi = w[i], wa = w[A], wb = w[B], we = w[E], W = wi + b0 * b0 * wa + b1 * b1 * wb + b2 * b2 * we;
      if (!(W > 0)) continue;
      const lam = (h - sd) / W;
      const gx = s * nx * lam, gy = s * ny * lam, gz = s * nz * lam;
      x[ix] += wi * gx; x[ix + 1] += wi * gy; x[ix + 2] += wi * gz;
      x[a] -= wa * b0 * gx; x[a + 1] -= wa * b0 * gy; x[a + 2] -= wa * b0 * gz;
      x[b] -= wb * b1 * gx; x[b + 1] -= wb * b1 * gy; x[b + 2] -= wb * b1 * gz;
      x[e] -= we * b2 * gx; x[e + 1] -= we * b2 * gy; x[e + 2] -= we * b2 * gz;
      pushes++;
      mark(i); mark(A); mark(B); mark(E);
      if (mu > 0 && P) {
        const rx = (x[ix] - P[ix]) - (b0 * (x[a] - P[a]) + b1 * (x[b] - P[b]) + b2 * (x[e] - P[e])), ry = (x[ix + 1] - P[ix + 1]) - (b0 * (x[a + 1] - P[a + 1]) + b1 * (x[b + 1] - P[b + 1]) + b2 * (x[e + 1] - P[e + 1])), rz = (x[ix + 2] - P[ix + 2]) - (b0 * (x[a + 2] - P[a + 2]) + b1 * (x[b + 2] - P[b + 2]) + b2 * (x[e + 2] - P[e + 2]));
        const rn = rx * nx + ry * ny + rz * nz, tx = rx - rn * nx, ty = ry - rn * ny, tz = rz - rn * nz, tlen = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (tlen > 1e-12) {
          const f = Math.min(1, (mu * (h - sd)) / tlen) / W;
          x[ix] -= wi * f * tx; x[ix + 1] -= wi * f * ty; x[ix + 2] -= wi * f * tz;
          x[a] += wa * b0 * f * tx; x[a + 1] += wa * b0 * f * ty; x[a + 2] += wa * b0 * f * tz;
          x[b] += wb * b1 * f * tx; x[b + 1] += wb * b1 * f * ty; x[b + 2] += wb * b1 * f * tz;
          x[e] += we * b2 * f * tx; x[e + 1] += we * b2 * f * ty; x[e + 2] += we * b2 * f * tz;
        }
      }
    }
    stats.pushes += pushes;
  };
  const run = (cl) => {
    if (!cl.welded) return;
    if (!ready) { xs.set(cl.x.subarray(0, 3 * n)); ready = true; tick = 0; }
    if (tick++ % every === 0) broad(cl);
    pass++;
    narrow(cl);
    run.moved = { at: moved, n: nm };
    xs.set(cl.x.subarray(0, 3 * n));
    stats.passes++;
  };
  run.reset = () => { ready = false; };
  run.stats = stats;
  run.tri = run;
  run.debug = () => ({ candI, candT, nc, xs, T });
  return run;
}
