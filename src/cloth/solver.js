// XPBD cloth solver (WP20). Pure typed arrays, deterministic (fixed order, fixed timestep, no
// randomness). "Small steps" XPBD: many substeps, one Gauss-Seidel pass per substep, Lagrange
// multipliers reset every substep. Units: cm, g, s.
// Constraints: stretch (every mesh edge, rest length from the flat pattern), bending (distance
// between the two far vertices of each pair of adjacent triangles, flat rest; also across seams),
// seams (pull pairs together under a shrinking maximum length, then weld: the members of a seam
// group become one particle), body collision against the SDF with a skin offset and Coulomb-like
// position friction, optional pins. Self-collision: see selfcollide.js.

import { sdfAt, sdfNormal } from './sdf.js';
import { edgeFields } from './fields.js';

export const CLOTH = {
  density: 0.016,    // g / cm^2 (cotton single jersey ~160 g/m^2)
  stretch: 2e-7,     // compliance of the edge constraints (cm / dyn): nearly inextensible
  bend: 3e-4,        // compliance of the bending constraints (jersey; softer crumples at 2 cm element scale)
  seamBend: 2e-4,    // bending across seams (a sewn seam is a little stiffer)
  thickness: 0.3,    // skin offset (cm)
  friction: 0.45,    // body friction (static = kinetic, position based)
  ribWidth: 2.2, ribBend: 0.12, // neckline rib band: bending compliance x 0.12 within 2.2 cm
  hemWidth: 2.2, hemBend: 0.35, // turned-up hems
};

const edgeKey = (a, b) => (a < b ? a * 1048576 + b : b * 1048576 + a);

/** Build the cloth from the garment pattern (buildGarmentPattern) and placed positions X (cm). */
export function buildCloth(G, X, opt = {}) {
  const m = G.mesh, n = m.vertexCount, V = m.vertices, T = m.triangles;
  const P = { ...CLOTH, ...opt };
  const x = Float64Array.from(X), p = Float64Array.from(X), v = new Float64Array(3 * n);
  const mass = new Float64Array(n);
  const triInv = new Float64Array(4 * (T.length / 3)), triArea = new Float64Array(T.length / 3);
  // edges with their triangles
  const emap = new Map();
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t], b = T[t + 1], c = T[t + 2];
    const e1 = [V[2 * b] - V[2 * a], V[2 * b + 1] - V[2 * a + 1]], e2 = [V[2 * c] - V[2 * a], V[2 * c + 1] - V[2 * a + 1]];
    const det = e1[0] * e2[1] - e1[1] * e2[0];
    const area = 0.5 * Math.abs(det);
    triArea[t / 3] = area;
    triInv.set([e2[1] / det, -e2[0] / det, -e1[1] / det, e1[0] / det], 4 * (t / 3)); // inverse of [e1 e2]
    for (const q of [a, b, c]) mass[q] += (P.density * area) / 3;
    for (const [i, j, o] of [[a, b, c], [b, c, a], [c, a, b]]) {
      const k = edgeKey(i, j);
      const e = emap.get(k);
      if (e) e.opp.push(o); else emap.set(k, { i, j, opp: [o] });
    }
  }
  const rest2 = (i, j) => Math.hypot(V[2 * i] - V[2 * j], V[2 * i + 1] - V[2 * j + 1]);
  const E = [], ER = [], BE = [], BR = [], BC = [], SB = [], SR = [];
  // the rib band (neckline) and the turned-up hems are double layers: stiffer in bending
  const F = edgeFields(G);
  const bandK = (i) => (F[4 * i] < P.ribWidth ? P.ribBend : Math.min(F[4 * i + 1], F[4 * i + 2]) < P.hemWidth ? P.hemBend : 1);
  for (const e of emap.values()) {
    E.push(e.i, e.j); ER.push(rest2(e.i, e.j));
    if (e.opp.length === 2) { BE.push(e.opp[0], e.opp[1]); BR.push(rest2(e.opp[0], e.opp[1])); BC.push(P.bend * Math.min(bandK(e.opp[0]), bandK(e.opp[1]), bandK(e.i), bandK(e.j))); }
  }
  // bending across seams: opposite vertices of the two boundary triangles of each seam segment, flat rest
  const oppOf = (i, j) => emap.get(edgeKey(i, j))?.opp[0];
  for (const s of m.seams) {
    if (s.hinge) continue; // a hinge seam (hood to neckline) folds freely
    for (let k = 0; k + 1 < s.pairs.length; k++) {
      const [a0, b0] = s.pairs[k], [a1, b1] = s.pairs[k + 1];
      const c = oppOf(a0, a1), d = oppOf(b0, b1);
      if (c === undefined || d === undefined) continue;
      const fl = (i0, i1, q) => { // along / across coordinates of q relative to the edge i0 -> i1
        const ex = V[2 * i1] - V[2 * i0], ey = V[2 * i1 + 1] - V[2 * i0 + 1], L = Math.hypot(ex, ey) || 1;
        const qx = V[2 * q] - V[2 * i0], qy = V[2 * q + 1] - V[2 * i0 + 1];
        return [(qx * ex + qy * ey) / L, Math.abs(qx * ey - qy * ex) / L, L];
      };
      const [sc, hc, La] = fl(a0, a1, c), [sd, hd, Lb] = fl(b0, b1, d);
      SB.push(c, d); SR.push(Math.hypot(sc - (sd * La) / Lb, hc + hd));
    }
  }
  // seam groups (union-find over all pairs; corners join several seams)
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const pairs = [];
  for (const s of m.seams) for (const [a, b] of s.pairs) { pairs.push(a, b); const ra = find(a), rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); }
  const rep = Int32Array.from({ length: n }, (_, i) => find(i));
  const w = Float64Array.from(mass, (q) => 1 / q);
  const pairArr = Int32Array.from(pairs);
  const pairL0 = new Float64Array(pairArr.length / 2);
  for (let k = 0; k < pairL0.length; k++) { const a = pairArr[2 * k], b = pairArr[2 * k + 1]; pairL0[k] = Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]); }
  return {
    n, x, p, v, mass, w, P, tris: T, triInv, triArea, rest2D: V,
    edges: Int32Array.from(E), edgeRest: Float64Array.from(ER),
    bends: Int32Array.from(BE), bendRest: Float64Array.from(BR), bendComp: Float64Array.from(BC),
    seamBends: Int32Array.from(SB), seamBendRest: Float64Array.from(SR),
    pairs: pairArr, pairL0, rep, welded: false, contact: new Uint8Array(n), cn: new Float64Array(3 * n), pen: new Float64Array(n), pins: null,
  };
}

/** Distance constraints (XPBD, lambda = 0 each substep). */
export function solveDistances(x, w, idx, rest, comp, compArr, dt2) {
  for (let k = 0, q = 0; q < idx.length; k++, q += 2) {
    const a = idx[q], b = idx[q + 1];
    const wa = w[a], wb = w[b], ws = wa + wb;
    if (ws === 0) continue;
    const ax = 3 * a, bx = 3 * b;
    const dx = x[ax] - x[bx], dy = x[ax + 1] - x[bx + 1], dz = x[ax + 2] - x[bx + 2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-9) continue;
    const alpha = (compArr ? compArr[k] : comp) / dt2;
    const dl = -(L - rest[k]) / (ws + alpha) / L;
    x[ax] += wa * dl * dx; x[ax + 1] += wa * dl * dy; x[ax + 2] += wa * dl * dz;
    x[bx] -= wb * dl * dx; x[bx + 1] -= wb * dl * dy; x[bx + 2] -= wb * dl * dz;
  }
}

/** Seam pull: each pair may be at most maxLen apart (unilateral, soft). */
function solveSeams(c, frac, dt2) {
  const { x, w, pairs, pairL0 } = c;
  const alpha = frac > 0 ? 1e-5 / dt2 : 0; // rigid once the pull has reached zero length
  for (let k = 0, q = 0; q < pairs.length; k++, q += 2) {
    const a = pairs[q], b = pairs[q + 1], ws = w[a] + w[b];
    const dx = x[3 * a] - x[3 * b], dy = x[3 * a + 1] - x[3 * b + 1], dz = x[3 * a + 2] - x[3 * b + 2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz), lim = pairL0[k] * frac;
    if (L <= lim || L < 1e-9 || ws === 0) continue;
    const dl = -(L - lim) / (ws + alpha) / L;
    x[3 * a] += w[a] * dl * dx; x[3 * a + 1] += w[a] * dl * dy; x[3 * a + 2] += w[a] * dl * dz;
    x[3 * b] -= w[b] * dl * dx; x[3 * b + 1] -= w[b] * dl * dy; x[3 * b + 2] -= w[b] * dl * dz;
  }
}

/** Weld every seam group into its representative: mass merged, constraints re-indexed. Returns the max gap before. */
export function weld(c) {
  const { n, x, p, v, mass, rep } = c;
  let gap = 0;
  for (let q = 0; q < c.pairs.length; q += 2) {
    const a = c.pairs[q], b = c.pairs[q + 1];
    gap = Math.max(gap, Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]));
  }
  const acc = new Float64Array(7 * n);
  for (let i = 0; i < n; i++) {
    const r = rep[i], mi = mass[i];
    for (let q = 0; q < 3; q++) { acc[7 * r + q] += mi * x[3 * i + q]; acc[7 * r + 3 + q] += mi * v[3 * i + q]; }
    acc[7 * r + 6] += mi;
  }
  for (let i = 0; i < n; i++) {
    const r = rep[i], M = acc[7 * r + 6];
    for (let q = 0; q < 3; q++) { x[3 * i + q] = acc[7 * r + q] / M; p[3 * i + q] = x[3 * i + q]; v[3 * i + q] = acc[7 * r + 3 + q] / M; }
    c.w[i] = r === i ? 1 / M : 0;
    if (c.pins?.[i]) c.w[i] = 0;
  }
  const remap = (arr) => { for (let q = 0; q < arr.length; q++) arr[q] = rep[arr[q]]; };
  remap(c.edges); remap(c.bends); remap(c.seamBends);
  c.welded = true;
  return gap;
}

/** Copy representative positions to the welded members. */
export function syncWelded(c) {
  if (!c.welded) return;
  const { n, x, rep } = c;
  for (let i = 0; i < n; i++) { const r = rep[i]; if (r !== i) { x[3 * i] = x[3 * r]; x[3 * i + 1] = x[3 * r + 1]; x[3 * i + 2] = x[3 * r + 2]; } }
}

const _n = new Float64Array(3);

/** Body collision: push out to the skin offset; remember depth + normal for the friction. */
function collide(c, sdf, posMu) {
  const { n, x, p, w, contact, cn, P } = c;
  const r0 = P.thickness;
  for (let i = 0; i < n; i++) {
    contact[i] = 0;
    if (w[i] === 0) continue;
    const ix = 3 * i;
    const d = sdfAt(sdf, x[ix], x[ix + 1], x[ix + 2]);
    if (d >= r0) continue;
    sdfNormal(sdf, x[ix], x[ix + 1], x[ix + 2], _n);
    const pen = r0 - d;
    x[ix] += pen * _n[0]; x[ix + 1] += pen * _n[1]; x[ix + 2] += pen * _n[2];
    contact[i] = Math.min(255, Math.ceil(pen * 1000));
    cn[ix] = _n[0]; cn[ix + 1] = _n[1]; cn[ix + 2] = _n[2]; c.pen[i] = pen;
    if (posMu > 0) { // static (position) friction: hold the contact point where the substep started
      const dx = x[ix] - p[ix], dy = x[ix + 1] - p[ix + 1], dz = x[ix + 2] - p[ix + 2];
      const dn = dx * _n[0] + dy * _n[1] + dz * _n[2];
      const tx = dx - dn * _n[0], ty = dy - dn * _n[1], tz = dz - dn * _n[2];
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl > 1e-12) { const k = Math.min(1, (posMu * pen) / tl); x[ix] -= k * tx; x[ix + 1] -= k * ty; x[ix + 2] -= k * tz; }
    }
  }
}

/**
 * Coulomb friction on velocities (after the position solve): a particle in contact loses up to
 * mu * (normal correction / dt) of its tangential speed. Constraint corrections are not undone,
 * so friction holds the cloth without freezing in-plane distortion.
 */
function friction(c, dt, mu) {
  const { n, v, contact, cn, pen } = c;
  for (let i = 0; i < n; i++) {
    if (!contact[i]) continue;
    const ix = 3 * i, nx = cn[ix], ny = cn[ix + 1], nz = cn[ix + 2];
    const vn = v[ix] * nx + v[ix + 1] * ny + v[ix + 2] * nz;
    const tx = v[ix] - vn * nx, ty = v[ix + 1] - vn * ny, tz = v[ix + 2] - vn * nz;
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tl < 1e-12) continue;
    const k = Math.min(1, (mu * pen[i]) / dt / tl);
    v[ix] -= k * tx; v[ix + 1] -= k * ty; v[ix + 2] -= k * tz;
  }
}

/**
 * One substep. s = { dt, gravity (cm/s^2), damping (1/s), seamFrac (null = no pull), friction, self }.
 */
export function substep(c, sdf, s) {
  const { n, x, p, v, w } = c, dt = s.dt, dt2 = dt * dt;
  const g = s.gravity, damp = Math.max(0, 1 - s.damping * dt);
  for (let i = 0; i < n; i++) {
    const ix = 3 * i;
    p[ix] = x[ix]; p[ix + 1] = x[ix + 1]; p[ix + 2] = x[ix + 2];
    if (w[i] === 0) continue;
    v[ix + 1] -= g * dt;
    v[ix] *= damp; v[ix + 1] *= damp; v[ix + 2] *= damp;
    x[ix] += v[ix] * dt; x[ix + 1] += v[ix + 1] * dt; x[ix + 2] += v[ix + 2] * dt;
  }
  solveDistances(x, w, c.edges, c.edgeRest, c.P.stretch, null, dt2);
  solveDistances(x, w, c.bends, c.bendRest, 0, c.bendComp, dt2);
  if (c.welded) solveDistances(x, w, c.seamBends, c.seamBendRest, c.P.seamBend, null, dt2); // seams bend once sewn
  if (!c.welded && s.seamFrac !== null && s.seamFrac !== undefined) solveSeams(c, s.seamFrac, dt2);
  if (s.self) s.self(c);
  if (s.hold) s.hold(c);
  collide(c, sdf, s.posFriction ?? 0);
  for (let i = 0; i < n; i++) {
    if (w[i] === 0) continue;
    const ix = 3 * i;
    v[ix] = (x[ix] - p[ix]) / dt; v[ix + 1] = (x[ix + 1] - p[ix + 1]) / dt; v[ix + 2] = (x[ix + 2] - p[ix + 2]) / dt;
    if (s.maxSpeed) {
      const sp = Math.sqrt(v[ix] * v[ix] + v[ix + 1] * v[ix + 1] + v[ix + 2] * v[ix + 2]);
      if (sp > s.maxSpeed) { const k = s.maxSpeed / sp; v[ix] *= k; v[ix + 1] *= k; v[ix + 2] *= k; }
    }
  }
  if (s.friction > 0) friction(c, dt, s.friction);
}

/** Max particle speed (cm/s) and kinetic energy (g cm^2 / s^2) over the free particles. */
export function motion(c) {
  let vmax = 0, ke = 0;
  for (let i = 0; i < c.n; i++) {
    if (c.w[i] === 0) continue;
    const a = c.v[3 * i], b = c.v[3 * i + 1], d = c.v[3 * i + 2], s2 = a * a + b * b + d * d;
    vmax = Math.max(vmax, s2); ke += 0.5 * (1 / c.w[i]) * s2;
  }
  return { vmax: Math.sqrt(vmax), ke };
}

/** Principal stretches per triangle (lambda max, lambda min) from the 3D shape vs the flat pattern. */
export function triangleStrain(c, out = new Float32Array(2 * (c.tris.length / 3)), cg = null) {
  const { x, tris: T, triInv: Ti } = c;
  for (let t = 0, k = 0; t < T.length; t += 3, k++) {
    const a = 3 * T[t], b = 3 * T[t + 1], d = 3 * T[t + 2];
    const e1 = [x[b] - x[a], x[b + 1] - x[a + 1], x[b + 2] - x[a + 2]], e2 = [x[d] - x[a], x[d + 1] - x[a + 1], x[d + 2] - x[a + 2]];
    const i00 = Ti[4 * k], i01 = Ti[4 * k + 1], i10 = Ti[4 * k + 2], i11 = Ti[4 * k + 3];
    // F = [e1 e2] * inv  (3 x 2): columns f0 = e1*i00 + e2*i10, f1 = e1*i01 + e2*i11
    const f0 = [0, 1, 2].map((q) => e1[q] * i00 + e2[q] * i10), f1 = [0, 1, 2].map((q) => e1[q] * i01 + e2[q] * i11);
    const A = f0[0] * f0[0] + f0[1] * f0[1] + f0[2] * f0[2], Bc = f0[0] * f1[0] + f0[1] * f1[1] + f0[2] * f1[2], C = f1[0] * f1[0] + f1[1] * f1[1] + f1[2] * f1[2];
    const tr = 0.5 * (A + C), det = Math.sqrt(Math.max(0, 0.25 * (A - C) ** 2 + Bc * Bc));
    out[2 * k] = Math.sqrt(tr + det); out[2 * k + 1] = Math.sqrt(Math.max(0, tr - det));
    if (cg) { cg[3 * k] = A; cg[3 * k + 1] = Bc; cg[3 * k + 2] = C; } // right Cauchy-Green tensor (pattern frame)
  }
  return out;
}
