// T-shirt geometry from the cloth solve (PLAN.md section 15, WP17). Pure arrays, no three.js.
// Two pieces share one cloth function, so they meet without a visible seam:
// - shell: the body's own vertices from the neck to 4 cm below the armpit and the upper arms (same
//   vertex ids -> same skin weights / soft-motion weights); each vertex is moved onto the torso
//   cloth (radially about the torso axis), the sleeve cloth (radially about the upper-arm axis) or,
//   where the surface faces up (shoulder tops), along its normal by the clearance; blended by
//   armness and the surface direction. Edges (neckline, sleeve hems, the cut 2 cm below the
//   overlap) are per-vertex distance fields, discarded in the fragment shader.
// - tube: a regular (angle x row) grid of the lower torso from 2 cm above that cut down to the
//   true hem, plus a turned-up hem; skin and soft-motion weights interpolated from the nearest
//   outer body vertices. A grid can hang below the crotch (long sizes) where the body has no surface.

import { prepareShape, smoothField, gridAt, torsoHull, torsoCloth, hemLevels, sleeveHull, sleeveCloth, armGirthAt, armMinGirth, NT, NS } from './garmentShape.js';
import { buildTube, polarNormal, TUBE_ROWS } from './garmentTube.js';
import { fitIndex, regionThresholds, regionFit, sizeSpec, convexHull, polygonPerimeter, regionFitBottom } from './garmentFit.js';
import { draftPattern } from './pattern.js';
import { bodyGirths } from './cloth/bodyInput.js';
import { BOTTOM } from './cloth/placement.js';

export { prepareShape, TUBE_ROWS };
const sstep = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Size-independent landmarks of the current body (model units): neck, shoulder top, armpit, arm axes, crotch. */
export function bodyLandmarks(S, rest, heads, scale) {
  const u = 0.01 / scale;
  const n = S.n;
  const nh = heads.Neck;
  let zmin = Infinity, zmax = -Infinity, half = 0;
  for (let i = 0; i < n; i++) {
    const y = rest[3 * i + 1];
    const z = rest[3 * i + 2], x = Math.abs(rest[3 * i]);
    // neck centre from the midline just below the neck joint (no chin there); width just above it
    if (S.head[i] < 0.3 && x < 1.5 * u && y > nh[1] - 2.5 * u && y < nh[1] - 0.5 * u) { zmin = Math.min(zmin, z); zmax = Math.max(zmax, z); }
    if (S.neck[i] > 0.5 && S.head[i] < 0.3 && y > nh[1] && y < nh[1] + 2 * u) half = Math.max(half, x);
  }
  const zn = Number.isFinite(zmin) ? 0.5 * (zmin + zmax) : nh[2];
  // shoulder top profile (left side; the body is symmetric): highest point per 0.5 cm column
  const ac = S.acromion.map((i) => [rest[3 * i], rest[3 * i + 1], rest[3 * i + 2]]);
  // Shoulder point for the garment: the MakeHuman acromion landmark sits ~2 cm inside the lateral
  // edge, so the body's shoulder width is measured to 1.5 cm outside the shoulder joint instead.
  const acX = heads.LeftArm[0] + 1.5 * u, acZ = 0.5 * (ac[0][2] + ac[1][2]);
  const step = 0.5 * u, ncol = Math.ceil((acX + 30 * u) / step);
  const top = new Float64Array(ncol).fill(-Infinity);
  const yMinTop = heads.LeftArm[1] - 25 * u;
  for (let i = 0; i < n; i++) {
    const x = Math.abs(rest[3 * i]), z = rest[3 * i + 2], y = rest[3 * i + 1];
    if (S.head[i] > 0.3 || Math.abs(z - acZ) > 4 * u || y < yMinTop) continue;
    // each vertex counts for the columns within 1 cm (the mesh is ~1 cm coarse)
    for (let c = Math.max(0, Math.floor((x - u) / step)); c <= Math.min(ncol - 1, Math.floor((x + u) / step)); c++) top[c] = Math.max(top[c], y);
  }
  for (let c = 0; c < ncol; c++) if (!Number.isFinite(top[c])) top[c] = c ? top[c - 1] : nh[1];
  for (let p = 0; p < 3; p++) for (let c = 1; c < ncol - 1; c++) top[c] = 0.25 * top[c - 1] + 0.5 * top[c] + 0.25 * top[c + 1];
  // armpit: lowest point of the arm / torso blend ring (left side, mirrored)
  let apY = Infinity, apP = null;
  for (let i = 0; i < n; i++) {
    const a = S.aL[i], y = rest[3 * i + 1];
    if (rest[3 * i] > 0 && a > 0.35 && a < 0.65 && y > heads.Hips[1] && y < apY) { apY = y; apP = [rest[3 * i], y, rest[3 * i + 2]]; }
  }
  const arm = [heads.LeftArm, heads.RightArm];
  const armLen = [], armDir = [[heads.LeftForeArm, heads.LeftArm], [heads.RightForeArm, heads.RightArm]].map(([e, a]) => {
    const d = [e[0] - a[0], e[1] - a[1], e[2] - a[2]], l = Math.hypot(...d);
    armLen.push(l);
    return d.map((x) => x / l);
  });
  const sArmpit = [0, 1].map((s) => { const p = mirror(apP, s); return dot([p[0] - arm[s][0], p[1] - arm[s][1], p[2] - arm[s][2]], armDir[s]); });
  return { u, zn, neckHalf: half, neckY: nh[1], top, step, acX, acZ, apY, arm, armDir, armLen, sArmpit,
    crotch: rest[3 * S.crotch + 1], zc: heads.Spine[2], hipsY: heads.Hips[1], yCut: apY - 4 * u };
}

const mirror = (p, side) => (side ? [-p[0], p[1], p[2]] : p);

/** Size-dependent landmarks: neckline (HPS, front / back drop), shoulder seam, sleeve start. */
export function sizeLandmarks(S, rest, B, spec) {
  const { u, zn, neckHalf: half, top, step, acX, acZ, arm, armDir } = B;
  const n = S.n;
  const neckA = Math.max(0.5 * spec.neckWidth * u, half + 1 * u);
  let hpsY = -Infinity, hpsZ = zn;
  for (let i = 0; i < n; i++) {
    if (S.head[i] > 0.3 || S.aL[i] > 0.3 || S.aR[i] > 0.3) continue;
    const x = rest[3 * i], y = rest[3 * i + 1], z = rest[3 * i + 2];
    if (Math.abs(Math.abs(x) - neckA) < 1.2 * u && Math.abs(z - zn) < 5 * u && y > arm[0][1] && y > hpsY) { hpsY = y; hpsZ = z; }
  }
  if (!Number.isFinite(hpsY)) hpsY = B.neckY;
  // front / back neck points on the midline at the drops below the HPS
  let bf = 0, bb = 0;
  const yf = hpsY - spec.neckDropFront * u, yb = hpsY - spec.neckDropBack * u;
  for (let i = 0; i < n; i++) {
    const x = rest[3 * i], y = rest[3 * i + 1], z = rest[3 * i + 2];
    if (Math.abs(x) > 1.5 * u || S.head[i] > 0.5) continue;
    if (z > zn && Math.abs(y - yf) < 1 * u) bf = Math.max(bf, z - zn);
    if (z < zn && Math.abs(y - yb) < 1 * u) bb = Math.max(bb, zn - z);
  }
  bf = Math.max(bf, neckA * 0.9); bb = Math.max(bb, half + 0.5 * u);
  // seam where half the shoulder width ends along the shoulder top (flat across the neck)
  let Ls = 0, seamX = null, seamY = null, Lac = null;
  const half2 = 0.5 * spec.shoulder * u, ncol = top.length;
  for (let c = 1; c < ncol; c++) {
    const ya = Math.min(top[c - 1], hpsY), yb2 = Math.min(top[c], hpsY);
    const d = Math.hypot(step, yb2 - ya);
    if (Lac === null && c * step >= acX) Lac = Ls + d * ((acX - (c - 1) * step) / step);
    if (seamX === null && Ls + d >= half2) { const t = (half2 - Ls) / d; seamX = (c - 1 + t) * step; seamY = lerp(ya, yb2, t); }
    Ls += d;
  }
  if (seamX === null) { seamX = ncol * step; seamY = Math.min(top[ncol - 1], hpsY); }
  const seam = [0, 1].map((s) => mirror([seamX, seamY, acZ], s));
  const sSeam = [0, 1].map((s) => dot([seam[s][0] - arm[s][0], seam[s][1] - arm[s][1], seam[s][2] - arm[s][2]], armDir[s]));
  return { ...B, neckA, hpsY, hpsZ, bf, bb, dropF: spec.neckDropFront, dropB: spec.neckDropBack, seam, sSeam, shoulderBodyCm: 2 * (Lac ?? Ls) / u };
}

/** Everything about the current body that does not depend on the size (recomputed per solve). */
export function prepareBodyFit(S, { rest, heads, scale }) {
  const B = bodyLandmarks(S, rest, heads, scale);
  const Th = torsoHull(S, rest, B);
  const Sh = [0, 1].map((s) => sleeveHull(S, rest, B, s));
  return { B, Th, Sh, bodyGrid: { ...Th, R: Th.hull } };
}

const garmentLevels = (garment, id) => ({ chest: garment.levels.chestBelowHps[id], waist: garment.levels.waistBelowHps[id] });

/**
 * Wrist girth (cm): perimeter of the convex outline of the body vertices in a 1.2 cm slice
 * perpendicular to the forearm, 1.5 cm above the wrist joint. null if the joints are missing.
 */
export function wristGirth(rest, heads, side, u) {
  const E = heads[`${side}ForeArm`], W = heads[`${side}Hand`];
  if (!E || !W) return null;
  let d = [W[0] - E[0], W[1] - E[1], W[2] - E[2]];
  const len = Math.hypot(...d);
  d = d.map((v) => v / len);
  const P0 = [0, 1, 2].map((q) => W[q] - 1.5 * u * d[q]);
  // in-plane basis
  const a = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let e1 = [a[1] * d[2] - a[2] * d[1], a[2] * d[0] - a[0] * d[2], a[0] * d[1] - a[1] * d[0]];
  const l1 = Math.hypot(...e1); e1 = e1.map((v) => v / l1);
  const e2 = [d[1] * e1[2] - d[2] * e1[1], d[2] * e1[0] - d[0] * e1[2], d[0] * e1[1] - d[1] * e1[0]];
  const pts = [];
  for (let i = 0; i < rest.length; i += 3) {
    const v = [rest[i] - P0[0], rest[i + 1] - P0[1], rest[i + 2] - P0[2]];
    const t = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
    if (Math.abs(t) > 0.6 * u) continue;
    const x = v[0] * e1[0] + v[1] * e1[1] + v[2] * e1[2], y = v[0] * e2[0] + v[1] * e2[1] + v[2] * e2[2];
    if (Math.hypot(x, y) > 6 * u) continue; // the forearm only (not the hip next to it)
    pts.push([x, y]);
  }
  if (pts.length < 6) return null;
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cr = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const lo = [], hi = [];
  for (const p of pts) { while (lo.length > 1 && cr(lo.at(-2), lo.at(-1), p) <= 0) lo.pop(); lo.push(p); }
  for (const p of pts.slice().reverse()) { while (hi.length > 1 && cr(hi.at(-2), hi.at(-1), p) <= 0) hi.pop(); hi.push(p); }
  const hull = lo.slice(0, -1).concat(hi.slice(0, -1));
  let per = 0;
  for (let k = 0; k < hull.length; k++) { const p = hull[k], q = hull[(k + 1) % hull.length]; per += Math.hypot(q[0] - p[0], q[1] - p[1]); }
  return per / u;
}

/**
 * Fit numbers for every size of the garment on the current body: lengths along the body outline
 * from the HPS (front / back), girths from the band hulls (hem) and the solver (chest = bust,
 * waist), shoulder path, arm girth at the sleeve end. Returns { sizeId: { regions, body, spec } }.
 */
export function fitSizes(S, F, inp) {
  const { garment, rest } = inp;
  const out = {};
  for (const s of garment.sizes) {
    const spec = { ...sizeSpec(garment, s.id), id: s.id };
    const L = sizeLandmarks(S, rest, F.B, spec);
    const H = hemLevels(F.bodyGrid, L, spec, garment, garmentLevels(garment, s.id));
    const u = L.u;
    const kOf = (y) => Math.min(F.Th.nb - 1, Math.max(0, Math.round((y - F.Th.y0) / F.Th.dh)));
    const sEnd = [0, 1].map((side) => L.sSeam[side] + spec.sleeve * u);
    // a long sleeve's cuff closes at the wrist (measured on the body just above the wrist joint), not
    // wherever the sleeve length would end (the arm hull of the short sleeves stops near the elbow)
    const arm = inp.bodyArmLengthCm, long = arm && spec.sleeve > 0.8 * arm && inp.heads;
    const wrist = long ? [wristGirth(rest, inp.heads, 'Left', u), wristGirth(rest, inp.heads, 'Right', u)] : null;
    const girth = (side) => (wrist?.[side] ?? armGirthAt(F.Sh[side], sEnd[side], u));
    const body = {
      chest: inp.bodyChestCm, waist: inp.bodyWaistCm, hem: F.Th.perim[kOf(H.yHem)] / u, shoulder: L.shoulderBodyCm,
      sleeve: 0.5 * (girth(0) + girth(1)), lengthIdeal: H.lengthIdeal,
    };
    out[s.id] = { regions: regionFit(garment, spec, body), body, spec,
      hemAboveCrotchCm: (H.yHem - L.crotch) / u, hemFrontBackCm: (H.hemFront - H.hemBack) / u };
  }
  return out;
}

/**
 * Neckline distance (cm, > 0 inside the garment). The neckline runs through the HPS on both sides
 * and the front / back neck points at the drops below it.
 */
function neckDist(L, x, y, z) {
  const dz = z - L.zn, rho = Math.hypot(x, dz) || 1e-9;
  const front = dz > 0, p = front ? 2.0 : 3;
  const ex = Math.abs(x / rho / L.neckA), ez = Math.abs(dz / rho / (front ? L.bf : L.bb));
  const R = (ex ** p + ez ** p) ** (-1 / p);
  const c = Math.abs(dz) / rho; // 1 on the front / back midline, 0 at the sides
  // elliptical in x as seen from the front / back (a round crew neck, not a flat-bottomed square)
  const drop = (front ? L.dropF : L.dropB) * Math.sqrt(Math.max(0, 1 - (x / (1.05 * L.neckA)) ** 2)) * c * c * (3 - 2 * c);
  const yLine = L.hpsY - drop * L.u;
  // Two signed distances blended by direction: towards the front / back midline the height of the
  // neckline (the surface is near vertical there and the horizontal distance barely changes; a
  // superellipse would cut a V into the sloped chest), towards the sides the superellipse (the
  // shoulder top is level, where a height criterion would wander).
  const w = c * c * (3 - 2 * c);
  const d = (1 - w) * (rho - R) + w * (yLine - y);
  return Math.min(d / L.u, (L.hpsY + 4 * L.u - y) / L.u);
}

/** Front / back hem blend: 1 at the front, 0 at the back. */
export const frontWeight = (cosTheta) => sstep(cosTheta, -0.9, 0.9);

/**
 * Full shirt for one body and size. inputs: { rest, normals, heads, scale, size, garment, jiggleW,
 * jiggleArm, skinIndex, skinWeight }. Returns arrays for the shell (full body vertex count; the
 * caller copies its subset), the tube, the body cover field, the dressed rest positions (body with
 * the cloth substituted where covered, for the arm-hang fit) and the numbers behind the fit.
 */
export function computeShirt(S, F, inp) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { rest, normals, garment } = inp;
  const spec = { ...sizeSpec(garment, inp.size), id: inp.size };
  const cfg = garment.shape;
  const L = sizeLandmarks(S, rest, F.B, spec);
  const u = L.u, m = cfg.clearance * u;
  const lv = garmentLevels(garment, spec.id);
  // levels from the body outline first, then once more along the cloth itself (true length)
  let H = hemLevels(F.bodyGrid, L, spec, garment, lv);
  let T = torsoCloth(F.Th, L, spec, cfg, H);
  H = hemLevels(T, L, spec, garment, lv);
  T = torsoCloth(F.Th, L, spec, cfg, H);
  H = hemLevels(T, L, spec, garment, lv);
  const SL = [0, 1].map((s) => sleeveCloth(F.Sh[s], L, spec, cfg, s));
  // region thresholds and per-band fit indices
  const th = (r, g) => regionThresholds(garment, r, g);
  const tC = th('chest', spec.chest), tW = th('waist', spec.waist), tH = th('hem', spec.hem), tS = th('sleeves', spec.sleeveOpening), tSh = th('shoulders', spec.shoulder);
  const shoulderFit = fitIndex(spec.shoulder - L.shoulderBodyCm, tSh);
  const bandFit = new Float64Array(T.nb);
  for (let k = 0; k < T.nb; k++) {
    const y = T.y0 + k * T.dh, e = T.ease[k];
    if (y >= H.yChest) bandFit[k] = fitIndex(e, tC);
    else if (y >= H.yWaist) bandFit[k] = lerp(fitIndex(e, tW), fitIndex(e, tC), (y - H.yWaist) / (H.yChest - H.yWaist));
    else if (y >= H.yHem) bandFit[k] = lerp(fitIndex(e, tH), fitIndex(e, tW), (y - H.yHem) / (H.yWaist - H.yHem));
    else bandFit[k] = fitIndex(e, tH);
  }
  const sleeveFit = SL.map((s) => Float64Array.from(s.ease, (e) => fitIndex(e, tS)));
  const at1 = (arr, nb, kf) => { const k = Math.min(nb - 1, Math.max(0, kf)); const k0 = Math.min(nb - 2, Math.floor(k)); return lerp(arr[k0], arr[k0 + 1], k - k0); };
  const hemAt = (c) => lerp(H.hemBack, H.hemFront, frontWeight(c));

  const n = S.n;
  const nyS = smoothField(S.adj, Float32Array.from({ length: n }, (_, i) => normals[3 * i + 1]), 3);
  const pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n), edges = new Float32Array(4 * n);
  const fit = new Float32Array(n), cover = new Float32Array(n), dressed = Float32Array.from(rest);
  const yTop = T.y0 + (T.nb - 1) * T.dh;
  const margin = 3;
  for (let i = 0; i < n; i++) {
    const p = [rest[3 * i], rest[3 * i + 1], rest[3 * i + 2]];
    const nv = [normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]];
    const [x, y, z] = p;
    const side = x >= 0 ? 0 : 1, a = side ? S.aR[i] : S.aL[i];
    const ws = sstep(a, 0.3, 0.7);
    const A = L.arm[side], D = L.armDir[side], sl = SL[side];
    const h = (x - A[0]) * D[0] + (y - A[1]) * D[1] + (z - A[2]) * D[2];
    const neckD = neckDist(L, x, y, z);
    const sleeveD = (sl.sEnd - h) / u + 100 * (1 - sstep(a, 0.2, 0.5));
    const theta = Math.atan2(x, z - L.zc), ct = Math.cos(theta), st = Math.sin(theta);
    const hemD = (y - hemAt(ct)) / u;
    const cutD = (y - (L.yCut - 2 * u)) / u + 200 * sstep(a, 0.3, 0.6);
    let cv = Math.min(neckD, sleeveD, hemD);
    if (S.upleg[i] > 0.25 && y < L.hipsY) cv = Math.min(cv, -1); // legs move away from the tube: never hidden
    cover[i] = cv;
    edges[4 * i] = neckD; edges[4 * i + 1] = sleeveD; edges[4 * i + 2] = 100; edges[4 * i + 3] = cutD;
    if (!S.inSet[i] && cv < -3) { pos.set(p, 3 * i); nrm.set(nv, 3 * i); continue; }
    // torso cloth (polar) vs resting on the body (normal offset)
    const off = [x + nv[0] * m, y + nv[1] * m, z + nv[2] * m];
    const kf = (y - T.y0) / T.dh;
    let wp = kf >= 0 && y <= yTop ? lerp(1, 1 - sstep(nyS[i], 0.35, 0.75), sstep(y, L.apY - u, L.apY + 2 * u)) * (1 - sstep(y, yTop - u, yTop)) : 0;
    if (y > L.apY) wp *= sstep(neckD, 1, 6); // the collar lies on the body
    let PT = off, NTv = nv, fT = bandFit[0];
    if (kf >= 0) {
      fT = at1(bandFit, T.nb, kf);
      // the shoulder verdict colours the shoulder tops only (surface facing up, above the armpit)
      if (y > L.apY) fT = lerp(fT, shoulderFit, sstep(y, L.apY + 2 * u, L.apY + 6 * u) * sstep(nyS[i], 0.55, 0.85));
    }
    if (wp > 0) {
      const R = gridAt(T.R, T.nb, NT, kf, theta);
      const pp = [st * R, y, L.zc + ct * R];
      const nn = polarNormal(T.N, T.nb, NT, kf, theta);
      PT = [0, 1, 2].map((q) => lerp(off[q], pp[q], wp));
      NTv = [0, 1, 2].map((q) => lerp(nv[q], nn[q], wp));
    }
    // sleeve cloth
    let PS = off, NSv = nv, fS = 0;
    const kfs = (h - sl.h0) / sl.dh;
    if (ws > 0) {
      fS = at1(sleeveFit[side], sl.nb, kfs);
      const wsp = kfs >= 0 && kfs <= sl.nb - 1 ? sstep(h, sl.sAp - u, sl.sAp + 3 * u) : 0;
      if (wsp > 0) {
        const { U, W } = sl.frame;
        const q = [x - A[0] - h * D[0], y - A[1] - h * D[1], z - A[2] - h * D[2]];
        const phi = Math.atan2(dot(q, U), dot(q, W)), sp = Math.sin(phi), cp = Math.cos(phi);
        const R = gridAt(sl.R, sl.nb, NS, kfs, phi);
        const pp = [0, 1, 2].map((k) => A[k] + h * D[k] + R * (sp * U[k] + cp * W[k]));
        const nn = polarNormal(sl.N, sl.nb, NS, kfs, phi);
        PS = [0, 1, 2].map((k) => lerp(off[k], pp[k], wsp));
        NSv = [0, 1, 2].map((k) => lerp(nv[k], nn[k], wsp));
      }
    }
    const P = [0, 1, 2].map((q) => lerp(PT[q], PS[q], ws));
    let N = [0, 1, 2].map((q) => lerp(NTv[q], NSv[q], ws));
    const nl = Math.hypot(...N) || 1;
    N = N.map((v) => v / nl);
    // near visible edges the skin is not hidden: keep the cloth at least `m` outside it
    const g = 1 - sstep(Math.min(neckD, sleeveD, hemD), margin, margin + 2);
    const d = (P[0] - x) * nv[0] + (P[1] - y) * nv[1] + (P[2] - z) * nv[2];
    if (g > 0 && d < m) for (let q = 0; q < 3; q++) P[q] += nv[q] * (m - d) * g;
    pos.set(P, 3 * i); nrm.set(N, 3 * i);
    fit[i] = lerp(fT, fS, ws);
    if (cv > 0) dressed.set(P, 3 * i);
  }
  const shellIndex = S.shellIndex ?? (S.shellIndex = shellTriangles(S));
  const tube = buildTube(S, inp, L, T, H, bandFit, hemAt, cfg);
  // numbers behind the fit (cm)
  const kOf = (y) => Math.min(T.nb - 1, Math.max(0, Math.round((y - T.y0) / T.dh)));
  const hemBody = T.perim[kOf(H.yHem)] / u;
  const body = {
    chest: inp.bodyChestCm, waist: inp.bodyWaistCm, hem: hemBody, shoulder: L.shoulderBodyCm,
    sleeve: 0.5 * (SL[0].bodyEnd + SL[1].bodyEnd), lengthIdeal: H.lengthIdeal,
  };
  const regions = regionFit(garment, spec, body);
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    pos, nrm, edges, fit, cover, dressed, shellIndex, tube, regions, body, spec,
    numbers: {
      ms: Math.round((t1 - t0) * 10) / 10,
      hemFrontAboveCrotchCm: (H.hemFront - L.crotch) / u, hemBackAboveCrotchCm: (H.hemBack - L.crotch) / u,
      frontBackHemDiffCm: (H.hemFront - H.hemBack) / u,
      seamPastAcromionCm: (spec.shoulder - L.shoulderBodyCm) / 2, shoulderBodyCm: L.shoulderBodyCm,
      hullAtChestCm: T.perim[kOf(H.yChest)] / u, hullAtWaistCm: T.perim[kOf(H.yWaist)] / u, hullAtHemCm: hemBody,
      clothAtChestCm: T.G(H.yChest) / u, sleeveBodyAtEndCm: body.sleeve,
      maxStrainCm: Math.max(0, ...T.strain), lengthIdealCm: H.lengthIdeal,
    },
    levels: { ...H, front: undefined, back: undefined, crotch: L.crotch, apY: L.apY, hpsY: L.hpsY, yCut: L.yCut, u },
  };
}

/**
 * Shell triangles: all three vertices in the shell set. Triangles the cloth mapping folds over are
 * kept on purpose: they only occur where the arm meets the torso (the armpit), and dropping them
 * opened holes there in arm raise; the overhang regions where folding would overlap (under the
 * bust, belly, buttocks) belong to the tube, not the shell.
 */
function shellTriangles(S) {
  const idx = S.index, out = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    if (S.inSet[a] && S.inSet[b] && S.inSet[c]) out.push(a, b, c);
  }
  return Uint32Array.from(out);
}


// ---- Lower-body garments (pants, shorts; WP26b): body measurements and fit per size ----

/** Pattern levels of every size of a bottom (pattern y, anchor waist), drafted once per garment JSON. */
const levelCache = new WeakMap();
export function bottomLevels(garment) {
  let L = levelCache.get(garment);
  if (!L) {
    L = {};
    for (const s of garment.sizes) {
      const P = draftPattern(garment, s.id), lv = P.pieces.frontR.levels;
      L[s.id] = { crotch: lv.crotchPoint, hip: lv.hip, thigh: lv.thigh, knee: lv.knee, hem: lv.hem, band: P.params?.waistband?.width ?? garment.pattern?.waistband?.width ?? 3 };
    }
    levelCache.set(garment, L);
  }
  return L;
}

/** Points [[a, b], ...] where the body's triangles cross the plane dot(p - P0, n) = 0, in the basis (e1, e2). */
function planeSection(pos, S, P0, n, e1, e2, keep) {
  const idx = S.index, out = [];
  const d = (i) => (pos[3 * i] - P0[0]) * n[0] + (pos[3 * i + 1] - P0[1]) * n[1] + (pos[3 * i + 2] - P0[2]) * n[2];
  for (let t = 0; t < idx.length; t += 3) {
    const v = [idx[t], idx[t + 1], idx[t + 2]];
    if (!keep(v[0]) || !keep(v[1]) || !keep(v[2])) continue;
    const dv = v.map(d);
    for (let e = 0; e < 3; e++) {
      const a = v[e], b = v[(e + 1) % 3], da = dv[e], db = dv[(e + 1) % 3];
      if ((da < 0) === (db < 0)) continue;
      const f = da / (da - db);
      const p = [0, 1, 2].map((q) => pos[3 * a + q] + f * (pos[3 * b + q] - pos[3 * a + q]) - P0[q]);
      out.push([p[0] * e1[0] + p[1] * e1[1] + p[2] * e1[2], p[0] * e2[0] + p[1] * e2[1] + p[2] * e2[2]]);
    }
  }
  return out;
}

const hullGirth = (pts) => (pts.length >= 3 ? polygonPerimeter(convexHull(pts)) : NaN);

/**
 * Tape girth (cm) of one leg (side 0: the wearer's left, x >= 0) at height y (cm): convex outline of
 * the body's cross-section on that side of the centre plane, arms / hands excluded. Where the thighs
 * touch, the outline is closed along the centre plane (as a tape pressed between them).
 */
export function legGirth(pos, S, y, side) {
  const sg = side ? -1 : 1;
  const keep = (i) => S.head[i] < 0.3 && S.aL[i] < 0.3 && S.aR[i] < 0.3 && S.fore[i] < 0.2;
  const pts = planeSection(pos, S, [0, y, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1], keep).filter(([x]) => sg * x >= 0);
  return hullGirth(pts);
}

/**
 * Heel-to-instep girth (cm) of one foot: the loop a trouser hem has to pass when the foot goes
 * through it, round the back of the heel and over the front of the ankle. Measured on the plane
 * through the bottom of the heel and the front of the ankle at the ankle joint, containing the
 * body's x axis (convex outline of the foot / ankle section on that plane). heads in cm.
 */
export function heelGirth(pos, S, ankle, floorY, side) {
  const sg = side ? -1 : 1;
  const keep = (i) => S.head[i] < 0.3 && S.aL[i] < 0.3 && S.aR[i] < 0.3 && S.fore[i] < 0.2;
  let zHeel = Infinity, zFront = -Infinity;
  for (let i = 0; i < S.n; i++) {
    const x = pos[3 * i], y = pos[3 * i + 1], z = pos[3 * i + 2];
    if (sg * x < 0 || Math.abs(x - ankle[0]) > 8) continue;
    if (y < floorY + 4 && z < zHeel) zHeel = z;
    if (Math.abs(y - ankle[1]) < 1 && z > zFront && z < ankle[2] + 12) zFront = z;
  }
  if (!Number.isFinite(zHeel) || !Number.isFinite(zFront)) return NaN;
  const H = [ankle[0], floorY + 1.5, zHeel + 1.5], I = [ankle[0], ankle[1], zFront];
  const dy = I[1] - H[1], dz = I[2] - H[2], l = Math.hypot(dy, dz);
  const e2 = [0, dy / l, dz / l], n = [0, -dz / l, dy / l];
  const pts = planeSection(pos, S, H, n, [1, 0, 0], e2, keep).filter(([x, t]) => sg * (x + H[0]) >= 0 && t > -6 && t < l + 6 && Math.abs(x) < 9);
  return hullGirth(pts);
}

/**
 * Body measurements for a bottom and the fit of every size (cm). The waistband sits where the drape
 * puts it (cloth/placement.js placeBottom): its top at min(body crotch - crotchClear + the pattern's
 * crotch depth, the natural waist); the body waist is the torso girth in the middle of the band there.
 * hip = the widest torso girth between the crotch and the band; thigh = leg girth 2.5 cm below the
 * crotch; knee = leg girth at the garment's knee line; leg opening = what the hem must pass or sit
 * round: the heel-to-instep girth, or the leg girth at the hem height when the hem ends 5 cm or more
 * above the ankle joint (shorts); length = the inseam that would put the hem at the garment's ideal
 * height (garment.fit.idealHem: { hemAboveFloor } or { hemAboveKnee }; default 3 cm above the floor). Both legs averaged.
 * Returns { sizeId: { regions, body, spec, hemAboveFloorCm, bandTopCm } } (as fitSizes).
 */
export function bottomFitSizes(S, F, inp) {
  const { garment, rest, heads } = inp;
  const k = 100 * inp.scale, n = S.n;
  const pos = new Float32Array(3 * n);
  for (let i = 0; i < 3 * n; i++) pos[i] = rest[i] * k;
  let floorY = Infinity;
  for (let i = 1; i < 3 * n; i += 3) floorY = Math.min(floorY, pos[i]);
  const crotch = rest[3 * S.crotch + 1] * k;
  const G = bodyGirths(F, k, crotch);
  const Th = F.Th, torsoAt = (y) => {
    const f = Math.min(Th.nb - 1, Math.max(0, (y / k - Th.y0) / Th.dh)), i0 = Math.min(Th.nb - 2, Math.floor(f));
    return (Th.perim[i0] + (f - i0) * (Th.perim[i0 + 1] - Th.perim[i0])) * k;
  };
  const cm = (nm) => (heads?.[nm] ? heads[nm].map((v) => v * k) : null);
  const ankles = [cm('LeftFoot'), cm('RightFoot')], knees = [cm('LeftLeg'), cm('RightLeg')];
  const memo = new Map();
  const leg = (y) => {
    const key = Math.round(y * 10);
    if (!memo.has(key)) memo.set(key, 0.5 * (legGirth(pos, S, y, 0) + legGirth(pos, S, y, 1)));
    return memo.get(key);
  };
  const heel = ankles[0] && ankles[1] ? 0.5 * (heelGirth(pos, S, ankles[0], floorY, 0) + heelGirth(pos, S, ankles[1], floorY, 1)) : NaN;
  const ankleY = ankles[0] ? 0.5 * (ankles[0][1] + ankles[1][1]) : floorY + 8;
  const kneeY = knees[0] ? 0.5 * (knees[0][1] + knees[1][1]) : crotch - 0.55 * (crotch - floorY);
  const thigh = leg(crotch - 2.5);
  const ideal = garment.fit.idealHem ?? { hemAboveFloor: 3 };
  const lv = bottomLevels(garment);
  const out = {};
  for (const s of garment.sizes) {
    const spec = { ...sizeSpec(garment, s.id), id: s.id }, L = lv[s.id];
    const top = Math.min(crotch - BOTTOM.crotchClear - L.crotch, G.waistY);
    const yCrotch = top + L.crotch;                  // the garment's crotch point on this body
    const hemY = yCrotch - spec.inseam;              // where the hem would hang (straight down the leg)
    let hip = 0;
    for (let y = crotch + 3; y <= top - L.band; y += 0.5) hip = Math.max(hip, torsoAt(y));
    const hemIdeal = Number.isFinite(ideal.hemAboveKnee) ? kneeY + ideal.hemAboveKnee : floorY + (ideal.hemAboveFloor ?? 3);
    const body = {
      waist: torsoAt(top - 0.5 * L.band), waistNatural: G.waist, hip: Math.max(hip, G.hip), thigh, hipAt: G.hipY,
      knee: Number.isFinite(spec.knee) && L.knee !== null ? leg(Math.max(top + L.knee, ankleY + 6)) : NaN,
      legOpening: hemY > ankleY + 5 ? leg(hemY) : heel, legOpeningRef: hemY > ankleY + 5 ? 'leg' : 'heel',
      inseamIdeal: yCrotch - hemIdeal, inseamBody: crotch - floorY, kneeJoint: leg(kneeY), heel,
    };
    const regions = regionFitBottom(garment, spec, body);
    if (regions.length) regions.length.extra = { hemAboveFloor: Math.max(0, hemY - floorY), idealAboveFloor: hemIdeal - floorY, kneeAboveFloor: kneeY - floorY, ref: Number.isFinite(ideal.hemAboveKnee) ? 'knee' : 'floor' };
    if (regions.legOpening) regions.legOpening.extra = { ref: body.legOpeningRef };
    out[s.id] = { regions, body, spec, hemAboveFloorCm: hemY - floorY, bandTopCm: top - floorY };
  }
  return out;
}
