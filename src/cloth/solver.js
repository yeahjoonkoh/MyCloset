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
  // physical bending (optional, per fabric): bending rigidity in dyn*cm (= gf*cm^2/cm x 980.665).
  // When set, the distance-based bending above is replaced by the isometric bending energy
  // E = B/2 x^T Q x (Bergou et al. 2006, cotangent weights from the flat pattern): mesh independent,
  // exact for inextensible cloth, so fold size and crease radius follow from B and the weight.
  bendRigidity: 0, bandRigidity: 1, // bandRigidity: multiplier in the rib / hem bands
  antiFold: 3e-4,    // compliance of the wing-distance term kept with the isometric bending (anti fold-over)
  ribStretch: 0,     // stretch compliance (cm / dyn) of the edges inside rib bands (0 = as the body fabric): rib knit is elastic
  selfFriction: 0,   // cloth-on-cloth friction coefficient (selfcollide.js), per fabric
  zipHalfWidth: 0, zipRigidity: 1, // centre-front zip (tape + teeth): a strip |x| < half width on the front, bending x zipRigidity
  // optional (a bottom, WP25): limbHemWidth / waistWidth split the hem bands (default hemWidth for both);
  // limbRib / waistRib false = that band is a plain (non-elastic) hem
};

/** Cotangent weights K (4) and the area term 3 / (A0 + A1) of a hinge x0-x1 with wings x2, x3 (2D points). */
export function hingeWeights(p0, p1, p2, p3) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const cot = (a, b) => { const cr = Math.abs(a[0] * b[1] - a[1] * b[0]); return (a[0] * b[0] + a[1] * b[1]) / Math.max(cr, 1e-9); };
  const e0 = sub(p1, p0), e1 = sub(p2, p0), e2 = sub(p3, p0), e3 = sub(p2, p1), e4 = sub(p3, p1), m0 = [-e0[0], -e0[1]];
  const c01 = cot(e0, e1), c02 = cot(e0, e2), c03 = cot(m0, e3), c04 = cot(m0, e4);
  const A0 = 0.5 * Math.abs(e0[0] * e1[1] - e0[1] * e1[0]), A1 = 0.5 * Math.abs(e0[0] * e2[1] - e0[1] * e2[0]);
  return { K: [c03 + c04, c01 + c02, -c01 - c03, -c02 - c04], a: 3 / Math.max(A0 + A1, 1e-9) };
}

/**
 * Isometric bending forces (explicit, before the position update): v += dt * w * (-B Q x) for every
 * hinge (4 indices, 4 weights, 1 coefficient = B * 3 / (A0 + A1)). Seam hinges only once sewn.
 */
export function bendForces(c, dt) {
  const { x, v, w } = c;
  const hx = wasmOf.get(x);
  if (hx && c.wasm === hx.W) {
    const p = (a) => wasmOf.get(a).ptr;
    if (c.isoC.length) hx.W.bend_forces(hx.ptr, p(v), p(w), p(c.isoI), p(c.isoK), p(c.isoC), c.isoC.length, dt);
    if (c.welded && c.isoSC.length) hx.W.bend_forces(hx.ptr, p(v), p(w), p(c.isoSI), p(c.isoSK), p(c.isoSC), c.isoSC.length, dt);
    return;
  }
  const run = (I, K, C) => {
    for (let h = 0, q = 0; h < C.length; h++, q += 4) {
      const i0 = 3 * I[q], i1 = 3 * I[q + 1], i2 = 3 * I[q + 2], i3 = 3 * I[q + 3];
      const k0 = K[q], k1 = K[q + 1], k2 = K[q + 2], k3 = K[q + 3];
      const sx = k0 * x[i0] + k1 * x[i1] + k2 * x[i2] + k3 * x[i3];
      const sy = k0 * x[i0 + 1] + k1 * x[i1 + 1] + k2 * x[i2 + 1] + k3 * x[i3 + 1];
      const sz = k0 * x[i0 + 2] + k1 * x[i1 + 2] + k2 * x[i2 + 2] + k3 * x[i3 + 2];
      const f = -C[h] * dt;
      let s = f * k0 * w[i0 / 3]; v[i0] += s * sx; v[i0 + 1] += s * sy; v[i0 + 2] += s * sz;
      s = f * k1 * w[i1 / 3]; v[i1] += s * sx; v[i1 + 1] += s * sy; v[i1 + 2] += s * sz;
      s = f * k2 * w[i2 / 3]; v[i2] += s * sx; v[i2 + 1] += s * sy; v[i2 + 2] += s * sz;
      s = f * k3 * w[i3 / 3]; v[i3] += s * sx; v[i3 + 1] += s * sy; v[i3 + 2] += s * sz;
    }
  };
  if (c.isoC.length) run(c.isoI, c.isoK, c.isoC);
  if (c.welded && c.isoSC.length) run(c.isoSI, c.isoSK, c.isoSC);
}

/**
 * Isometric bending as XPBD constraints (WP25b; the drape of a bottom, substep option bendImplicit):
 * the same energy E = C/2 |sum k_j x_j|^2 per hinge as bendForces, solved in the position pass with
 * compliance 1 / C (lambda reset every substep, one Gauss-Seidel pass), so a fold whose bending
 * pressure is held by the nearly inextensible edges reaches a static balance inside the same pass
 * instead of getting a velocity kick every substep that the stretch pass only partly takes back.
 */
export function bendProject(c, dt2) {
  const { x, w } = c;
  const run = (I, K, C) => {
    for (let h = 0, q = 0; h < C.length; h++, q += 4) {
      if (!(C[h] > 0)) continue;
      const i0 = 3 * I[q], i1 = 3 * I[q + 1], i2 = 3 * I[q + 2], i3 = 3 * I[q + 3];
      const k0 = K[q], k1 = K[q + 1], k2 = K[q + 2], k3 = K[q + 3];
      const w0 = w[i0 / 3], w1 = w[i1 / 3], w2 = w[i2 / 3], w3 = w[i3 / 3];
      const den = w0 * k0 * k0 + w1 * k1 * k1 + w2 * k2 * k2 + w3 * k3 * k3 + 1 / (C[h] * dt2);
      const sx = k0 * x[i0] + k1 * x[i1] + k2 * x[i2] + k3 * x[i3];
      const sy = k0 * x[i0 + 1] + k1 * x[i1 + 1] + k2 * x[i2 + 1] + k3 * x[i3 + 1];
      const sz = k0 * x[i0 + 2] + k1 * x[i1 + 2] + k2 * x[i2 + 2] + k3 * x[i3 + 2];
      const f = -1 / den;
      let s = f * k0 * w0; x[i0] += s * sx; x[i0 + 1] += s * sy; x[i0 + 2] += s * sz;
      s = f * k1 * w1; x[i1] += s * sx; x[i1 + 1] += s * sy; x[i1 + 2] += s * sz;
      s = f * k2 * w2; x[i2] += s * sx; x[i2 + 1] += s * sy; x[i2 + 2] += s * sz;
      s = f * k3 * w3; x[i3] += s * sx; x[i3 + 1] += s * sy; x[i3 + 2] += s * sz;
    }
  };
  if (c.isoC.length) run(c.isoI, c.isoK, c.isoC);
  if (c.welded && c.isoSC.length) run(c.isoSI, c.isoSK, c.isoSC);
}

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
  // band widths: limb hems (slot 1) and body hem / waistband (slot 2); both hemWidth unless the fabric
  // sets them apart (a bottom: elastic waistband, plain or rib leg hems)
  const wLimb = P.limbHemWidth ?? P.hemWidth, wBody = P.waistWidth ?? P.hemWidth;
  const hemBand = (i) => F[4 * i + 1] < wLimb || F[4 * i + 2] < wBody;
  const bandK = (i) => (F[4 * i] < P.ribWidth ? P.ribBend : hemBand(i) ? P.hemBend : 1);
  const inBand = (i) => F[4 * i] < P.ribWidth || hemBand(i);
  const front = m.pieceOrder?.indexOf('front') ?? -1;
  const inZip = (i) => P.zipHalfWidth > 0 && m.vertexPiece[i] === front && Math.abs(V[2 * i]) < P.zipHalfWidth;
  const iso = P.bendRigidity > 0, II = [], IK = [], IC = [], SI = [], SK = [], SC = [];
  const pt = (i) => [V[2 * i], V[2 * i + 1]];
  const EC = [];
  // a gathered elastic waistband (WP25b, opt waistGather > 1: a bottom whose panels' top edge, the casing,
  // is waistGather x the relaxed elastic): inside the waistband the fabric is gathered onto the elastic,
  // so every distance in the band is shortened along the waist edge by 1 / waistGather (across the band
  // unchanged): the band's rest length round the body is the relaxed elastic. Below the band the gathers
  // fade out over waistGatherFade cm (to the hip line, where the panel is as wide as the hip): the 2 cm
  // mesh cannot fold mm-scale gathers, and an abrupt 1 : waistGather step under the band buckles into
  // 2 cm bulges that hold the band off the skin (only ~10 % of the band's particles touched the body,
  // too little friction: pull-on shorts slid off the hips). Off (tee, hoodie, a fixed waistband): the flat
  // pattern distances.
  const gather = P.waistGather > 1 ? P.waistGather : 0, fade = gather ? (P.waistGatherFade ?? 0) : 0;
  const gTan = gather ? waistTangents(G, wBody + fade, F) : null;
  // along-waist scale of the rest metric at a vertex: 1 / gather in the band, back to 1 over `fade` cm below it
  const gScale = (i) => { const d = F[4 * i + 2]; return d < wBody ? 1 / gather : d < wBody + fade ? 1 / gather + (1 - 1 / gather) * (d - wBody) / fade : 1; };
  const restOf = (i, j) => {
    const L = rest2(i, j), k = 0.5 * (gScale(i) + gScale(j));
    if (k === 1 || (fade === 0 && (gScale(i) === 1 || gScale(j) === 1))) return L;
    let tx = gTan[2 * i] + gTan[2 * j], ty = gTan[2 * i + 1] + gTan[2 * j + 1];
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const dx = V[2 * j] - V[2 * i], dy = V[2 * j + 1] - V[2 * i + 1];
    return Math.hypot((dx * tx + dy * ty) * k, -dx * ty + dy * tx);
  };
  for (const e of emap.values()) {
    const L0 = rest2(e.i, e.j), Lg = gather ? restOf(e.i, e.j) : L0;
    E.push(e.i, e.j); ER.push(Lg);
    // elastic rib: the cuff and waistband bands (the hood opening is a fabric facing: stiff in bending, not elastic)
    const inRib = (i) => ((P.limbRib !== false && F[4 * i + 1] < wLimb) || (P.waistRib !== false && F[4 * i + 2] < wBody)) && !inZip(i);
    // (a gathered edge keeps the elastic's force per unit strain: compliance scaled with the rest length)
    if (P.ribStretch) EC.push(inRib(e.i) && inRib(e.j) ? P.ribStretch * (Lg / L0) : P.stretch);
    if (e.opp.length !== 2) continue;
    if (iso) {
      const { K, a } = hingeWeights(pt(e.i), pt(e.j), pt(e.opp[0]), pt(e.opp[1]));
      const hinge = [e.i, e.j, e.opp[0], e.opp[1]];
      const band = hinge.some(inZip) ? P.zipRigidity : hinge.every(inBand) ? P.bandRigidity : 1;
      II.push(e.i, e.j, e.opp[0], e.opp[1]); IK.push(...K); IC.push(P.bendRigidity * band * a);
      // + the wing-distance constraint as an anti-fold term: its distance changes with the square of
      // a small dihedral angle (negligible there), but it resists a hinge folding flat onto itself,
      // which the quadratic isometric energy makes too cheap (single-triangle spikes in bunched cloth)
      BE.push(e.opp[0], e.opp[1]); BR.push(gather ? restOf(e.opp[0], e.opp[1]) : rest2(e.opp[0], e.opp[1])); BC.push(P.antiFold);
    } else { BE.push(e.opp[0], e.opp[1]); BR.push(gather ? restOf(e.opp[0], e.opp[1]) : rest2(e.opp[0], e.opp[1])); BC.push(P.bend * Math.min(bandK(e.opp[0]), bandK(e.opp[1]), bandK(e.i), bandK(e.j))); }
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
      if (iso) { // the seam unfolded flat: a0 -> a1 along x, c above, d below
        const { K, a } = hingeWeights([0, 0], [La, 0], [sc, hc], [(sd * La) / Lb, -hd]);
        SI.push(a0, a1, c, d); SK.push(...K); SC.push(P.bendRigidity * a);
        continue;
      }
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
    edges: Int32Array.from(E), edgeRest: Float64Array.from(ER), edgeComp: EC.length ? Float64Array.from(EC) : null,
    bends: Int32Array.from(BE), bendRest: Float64Array.from(BR), bendComp: Float64Array.from(BC),
    seamBends: Int32Array.from(SB), seamBendRest: Float64Array.from(SR),
    isoI: Int32Array.from(II), isoK: Float64Array.from(IK), isoC: Float64Array.from(IC),
    isoSI: Int32Array.from(SI), isoSK: Float64Array.from(SK), isoSC: Float64Array.from(SC),
    pairs: pairArr, pairL0, rep, welded: false, contact: new Uint8Array(n), cn: new Float64Array(3 * n), pen: new Float64Array(n), pins: null,
  };
}

/**
 * Unit tangent (pattern frame, 2 per vertex) of the nearest point of the vertex's piece's waist edge, for
 * the vertices within `width` of it (F slot 2); 0 elsewhere. Used by a gathered waistband (buildCloth).
 */
function waistTangents(G, width, F) {
  const m = G.mesh, V = m.vertices, out = new Float64Array(2 * m.vertexCount);
  const lines = m.pieceOrder.map((id) => G.pattern.pieces[id]?.edges?.find((e) => e.kind === 'waist')?.points ?? null);
  for (let g = 0; g < m.vertexCount; g++) {
    if (!(F[4 * g + 2] < width)) continue;
    const pts = lines[m.vertexPiece[g]];
    if (!pts) continue;
    const px = V[2 * g], py = V[2 * g + 1];
    let best = Infinity;
    for (let k = 1; k < pts.length; k++) {
      const [ax, ay] = pts[k - 1], [bx, by] = pts[k], ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey;
      if (l2 < 1e-12) continue;
      const t = Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / l2));
      const d = (ax + t * ex - px) ** 2 + (ay + t * ey - py) ** 2;
      if (d < best) { best = d; const l = Math.sqrt(l2); out[2 * g] = ex / l; out[2 * g + 1] = ey / l; }
    }
  }
  return out;
}

// typed arrays living in a WebAssembly instance's memory (wasm.js homeCloth): array -> { W, ptr }
const wasmOf = new WeakMap();
export function registerWasm(view, W, ptr) { wasmOf.set(view, { W, ptr }); }
// compliance arrays -> { dt2, a: compliance / dt2 } (solveDistances); forgetCompliance after an array is changed in place
const alphaOf = new WeakMap();
export function forgetCompliance(a) { if (a) alphaOf.delete(a); }
/** a.subarray(start, end), registered with a's WebAssembly instance when a lives in one (the kernels then take it too). */
export function wasmSubarray(a, start, end = a.length) {
  const v = a.subarray(start, end), h = wasmOf.get(a);
  if (h) wasmOf.set(v, { W: h.W, ptr: h.ptr + start * a.BYTES_PER_ELEMENT });
  return v;
}

/** Distance constraints (XPBD, lambda = 0 each substep). */
export function solveDistances(x, w, idx, rest, comp, compArr, dt2) {
  const hx = wasmOf.get(x);
  if (hx) { // WebAssembly kernel when every array is in the same instance's memory
    const hw = wasmOf.get(w), hi = wasmOf.get(idx), hr = wasmOf.get(rest), hc = compArr ? wasmOf.get(compArr) : null;
    if (hw?.W === hx.W && hi?.W === hx.W && hr?.W === hx.W && (!compArr || hc?.W === hx.W)) {
      hx.W.solve_distances(hx.ptr, hw.ptr, hi.ptr, hr.ptr, idx.length >> 1, comp, hc ? hc.ptr : 0, dt2);
      return;
    }
  }
  // (the compliance / dt^2 of every constraint, computed once per compliance array and dt: the same
  // division as in the loop, so the results are unchanged)
  let A = null;
  if (compArr) {
    A = alphaOf.get(compArr);
    if (!A || A.dt2 !== dt2 || A.a.length !== compArr.length) { A = { dt2, a: new Float64Array(compArr.length) }; for (let k = 0; k < compArr.length; k++) A.a[k] = compArr[k] / dt2; alphaOf.set(compArr, A); }
    A = A.a;
  }
  const a0 = comp / dt2;
  for (let k = 0, q = 0; q < idx.length; k++, q += 2) {
    const a = idx[q], b = idx[q + 1];
    const wa = w[a], wb = w[b], ws = wa + wb;
    if (ws === 0) continue;
    const ax = 3 * a, bx = 3 * b;
    const dx = x[ax] - x[bx], dy = x[ax + 1] - x[bx + 1], dz = x[ax + 2] - x[bx + 2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-9) continue;
    const alpha = A ? A[k] : a0;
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
  remap(c.edges); remap(c.bends); remap(c.seamBends); remap(c.isoI); remap(c.isoSI);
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
function collide(c, sdf, posMu, edgeFric) {
  const { n, x, p, w, contact, cn, P } = c;
  const r0 = P.thickness, fy = c.floorY;
  for (let i = 0; i < n; i++) {
    contact[i] = 0;
    if (w[i] === 0) continue;
    const ix = 3 * i;
    if (fy !== undefined && x[ix + 1] < fy + r0) floorContact(c, i, fy + r0, posMu);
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
  // edge midpoints: a body part thinner than the cloth's 2 cm triangles (thumb, fingers, the edge of
  // the hand) passes between two particles that are both outside it. A cuff under tension then
  // closes around the palm with the thumb through the fabric and slides on over the hand.
  const E = c.edges;
  for (let e = 0; e < E.length; e += 2) {
    const a = 3 * E[e], b = 3 * E[e + 1], wa = w[E[e]], wb = w[E[e + 1]];
    if (wa + wb === 0) continue;
    const mx = 0.5 * (x[a] + x[b]), my = 0.5 * (x[a + 1] + x[b + 1]), mz = 0.5 * (x[a + 2] + x[b + 2]);
    const d = sdfAt(sdf, mx, my, mz);
    if (d >= r0) continue;
    sdfNormal(sdf, mx, my, mz, _n);
    const pen = r0 - d, ka = 2 * wa / (wa + wb) * pen, kb = 2 * wb / (wa + wb) * pen;
    x[a] += ka * _n[0]; x[a + 1] += ka * _n[1]; x[a + 2] += ka * _n[2];
    x[b] += kb * _n[0]; x[b + 1] += kb * _n[1]; x[b + 2] += kb * _n[2];
    // (opt edgeFriction, a bottom: the push-out is a normal force on both ends, so it carries friction.
    // A band stretched round the body touches it at its edges' midpoints, chords of a convex
    // surface; without this most of a waistband's normal force had no friction and it slid down)
    if (edgeFric) { edgeContact(c, E[e], ka, _n, posMu); edgeContact(c, E[e + 1], kb, _n, posMu); }
  }
}

/** A contact from an edge-midpoint push-out (collide, edgeFriction): keep the larger normal correction. */
function edgeContact(c, i, pen, nrm, posMu) {
  if (c.w[i] === 0) return;
  const { x, p } = c, ix = 3 * i;
  if (posMu > 0) { // static (position) friction as on a particle contact (collide)
    const dx = x[ix] - p[ix], dy = x[ix + 1] - p[ix + 1], dz = x[ix + 2] - p[ix + 2];
    const dn = dx * nrm[0] + dy * nrm[1] + dz * nrm[2];
    const tx = dx - dn * nrm[0], ty = dy - dn * nrm[1], tz = dz - dn * nrm[2];
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tl > 1e-12) { const k = Math.min(1, (posMu * pen) / tl); x[ix] -= k * tx; x[ix + 1] -= k * ty; x[ix + 2] -= k * tz; }
  }
  if (pen <= c.pen[i] && c.contact[i]) return;
  c.contact[i] = Math.max(1, Math.min(255, Math.ceil(pen * 1000)));
  c.cn[ix] = nrm[0]; c.cn[ix + 1] = nrm[1]; c.cn[ix + 2] = nrm[2]; c.pen[i] = pen;
}

/** The floor (c.floorY, a bottom: trousers can reach it): push up to the skin offset, contact + friction as on the body. */
function floorContact(c, i, y0, posMu) {
  const { x, p, cn } = c, ix = 3 * i, pen = y0 - x[ix + 1];
  x[ix + 1] = y0;
  c.contact[i] = Math.min(255, Math.ceil(pen * 1000));
  cn[ix] = 0; cn[ix + 1] = 1; cn[ix + 2] = 0; c.pen[i] = pen;
  if (posMu > 0) {
    const tx = x[ix] - p[ix], tz = x[ix + 2] - p[ix + 2], tl = Math.sqrt(tx * tx + tz * tz);
    if (tl > 1e-12) { const k = Math.min(1, (posMu * pen) / tl); x[ix] -= k * tx; x[ix + 2] -= k * tz; }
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
  const iso = c.isoC.length || c.isoSC.length;
  if (iso && !s.bendImplicit) bendForces(c, dt);
  for (let i = 0; i < n; i++) {
    const ix = 3 * i;
    p[ix] = x[ix]; p[ix + 1] = x[ix + 1]; p[ix + 2] = x[ix + 2];
    if (w[i] === 0) continue;
    v[ix + 1] -= g * dt;
    v[ix] *= damp; v[ix + 1] *= damp; v[ix + 2] *= damp;
    x[ix] += v[ix] * dt; x[ix + 1] += v[ix + 1] * dt; x[ix + 2] += v[ix + 2] * dt;
  }
  solveDistances(x, w, c.edges, c.edgeRest, c.P.stretch, c.edgeComp, dt2);
  if (iso && s.bendImplicit) bendProject(c, dt2);
  solveDistances(x, w, c.bends, c.bendRest, 0, c.bendComp, dt2);
  if (c.welded) solveDistances(x, w, c.seamBends, c.seamBendRest, c.P.seamBend, null, dt2); // seams bend once sewn
  if (!c.welded && s.seamFrac !== null && s.seamFrac !== undefined) solveSeams(c, s.seamFrac, dt2);
  c.selfPrev = p; if (s.self) s.self(c);
  if (s.hold) s.hold(c);
  collide(c, sdf, s.posFriction ?? 0, !!s.edgeFriction);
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
