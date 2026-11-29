// T-shirt rest shape from the body's morphed rest mesh (PLAN.md section 15, WP17). Pure arrays, no
// three.js (node can run it). Units: model metres at root scale 1; u = one real cm in model units.
// Method (docs/NOTES.md "WP17"):
// - Torso: horizontal bands (0.5 cm) of the torso vertices (no arm / head / shin); per band the convex
//   hull (tape outline) as polar radii about a fixed vertical axis, smoothed. The cloth curve of each
//   band hangs straight down from the band above (r = smax(hull + clearance, above + lambda)) with
//   lambda solved so its perimeter equals the garment circumference at that level (chest -> waist ->
//   hem); tighter garments sit on the hull and record strain. Above the armpit the circumference
//   constraint fades in from 0 at the shoulder top, so the shirt rests on the shoulders.
// - Sleeves: bands along each upper-arm axis, hull + a lambda * gravity weight (more below).
// - Hem height from the true body length along the cloth path from the high point of the shoulder,
//   front and back separately; shoulder seam where the half shoulder width ends along the shoulder
//   top; sleeve end = seam + sleeve length along the arm; crew neckline = egg-shaped curve around
//   the neck through the HPS and the front / back neck drops.

import { convexHull, polygonPerimeter, polarRadii, solveCloth, smax, yAtPathLength, pathLengthToY } from './garmentFit.js';

export const NT = 128;     // torso angles
export const NS = 64;      // sleeve angles
export const HANG_SLOPE = 0.12; // max inward slope of hanging (loose) cloth going down
const TAU = 2 * Math.PI;
const sstep = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;

/** Static per-mesh data: adjacency, bone-weight classes, armness, landmark vertex ids. */
export function prepareShape({ index, basePos, skinIndex, skinWeight, boneNames, landmarks }) {
  const n = basePos.length / 3;
  const W = (re) => {
    const m = boneNames.map((b) => re.test(b));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) if (m[skinIndex[4 * i + k]]) out[i] += skinWeight[4 * i + k];
    return out;
  };
  const head = W(/^Head$/), neck = W(/^Neck$/), shin = W(/^(Left|Right)(Leg|Foot|ToeBase)$/), upleg = W(/UpLeg$/);
  const hand = W(/Hand/), fore = W(/ForeArm|Hand/);
  // CSR adjacency from the triangles
  const deg = new Uint32Array(n);
  const tri = index;
  for (let t = 0; t < tri.length; t++) deg[tri[t]] += 2;
  const start = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i];
  const nbr = new Uint32Array(start[n]);
  const fill = start.slice(0, n);
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t], b = tri[t + 1], c = tri[t + 2];
    nbr[fill[a]++] = b; nbr[fill[a]++] = c; nbr[fill[b]++] = a; nbr[fill[b]++] = c; nbr[fill[c]++] = a; nbr[fill[c]++] = b;
  }
  const adj = { start, nbr };
  const aL = smoothField(adj, W(/^Left(Arm|ForeArm|Hand)/), 6);
  const aR = smoothField(adj, W(/^Right(Arm|ForeArm|Hand)/), 6);
  const nearest = (p) => {
    let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) {
      const d = (basePos[3 * i] - p[0]) ** 2 + (basePos[3 * i + 1] - p[1]) ** 2 + (basePos[3 * i + 2] - p[2]) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  const ac = landmarks.points.acromion;
  const acromion = [nearest(ac), nearest([-ac[0], ac[1], ac[2]])];
  let crotch = -1;
  let apBasis = Infinity;
  for (let i = 0; i < n; i++) {
    const x = basePos[3 * i], y = basePos[3 * i + 1], z = basePos[3 * i + 2];
    if (Math.abs(x) < 0.012 && Math.abs(z) < 0.07 && y > 0.4 && y < 1.2 && head[i] < 0.1 && aL[i] + aR[i] < 0.1 && (crotch < 0 || y < basePos[3 * crotch + 1])) crotch = i;
    const a = Math.max(aL[i], aR[i]);
    if (a > 0.35 && a < 0.65 && y > 0.9) apBasis = Math.min(apBasis, y);
  }
  const hullCand = [], armCand = [[], []];
  const inSet = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(aL[i], aR[i]);
    if (head[i] < 0.3 && a < 0.5 && shin[i] < 0.3) hullCand.push(i);
    if (a > 0.5 && hand[i] < 0.2) armCand[basePos[3 * i] >= 0 ? 0 : 1].push(i);
    const y = basePos[3 * i + 1];
    if (head[i] < 0.6 && hand[i] < 0.2 && (a >= 0.3 || (y > apBasis - 0.13 && shin[i] < 0.3))) inSet[i] = 1;
  }
  const uplegBone = new Set(boneNames.map((b, i) => (/UpLeg$/.test(b) ? i : -1)).filter((i) => i >= 0));
  return { n, index, adj, head, neck, boneCount: boneNames.length, hipsBone: Math.max(0, boneNames.indexOf('Hips')), uplegBone,
    upLegLR: [boneNames.indexOf('LeftUpLeg'), boneNames.indexOf('RightUpLeg')], upleg, fore, aL, aR, acromion, crotch, apBasis, inSet,
    hullCand: Uint32Array.from(hullCand), armCand: armCand.map((a) => Uint32Array.from(a)) };
}

/** Jacobi smoothing of a per-vertex field over the mesh graph. */
export function smoothField({ start, nbr }, f, passes) {
  let a = Float32Array.from(f), b = new Float32Array(f.length);
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < a.length; i++) {
      const s0 = start[i], s1 = start[i + 1];
      if (s1 === s0) { b[i] = a[i]; continue; }
      let s = 0;
      for (let k = s0; k < s1; k++) s += a[nbr[k]];
      b[i] = 0.5 * a[i] + 0.5 * s / (s1 - s0);
    }
    [a, b] = [b, a];
  }
  return a;
}

/** Periodic [1,2,1] smoothing of each row (length m) of a grid, `passes` times. */
function smoothRows(g, rows, m, passes) {
  const tmp = new Float64Array(m);
  for (let p = 0; p < passes; p++) {
    for (let k = 0; k < rows; k++) {
      const o = k * m;
      for (let j = 0; j < m; j++) tmp[j] = 0.25 * g[o + ((j + m - 1) % m)] + 0.5 * g[o + j] + 0.25 * g[o + ((j + 1) % m)];
      g.set(tmp, o);
    }
  }
}

/** Gaussian smoothing along the band direction (sigma in bands), clamped at the ends. */
function smoothCols(g, rows, m, sigma) {
  const R = Math.ceil(2.5 * sigma);
  const w = Array.from({ length: 2 * R + 1 }, (_, i) => Math.exp(-((i - R) ** 2) / (2 * sigma * sigma)));
  const src = Float64Array.from(g);
  for (let k = 0; k < rows; k++) {
    for (let j = 0; j < m; j++) {
      let s = 0, ws = 0;
      for (let d = -R; d <= R; d++) {
        const kk = Math.min(rows - 1, Math.max(0, k + d));
        s += w[d + R] * src[kk * m + j]; ws += w[d + R];
      }
      g[k * m + j] = s / ws;
    }
  }
}

/** Max filter over +-r bands (per angle): smoothing a dilated outline keeps it outside the body. */
function dilateCols(g, rows, m, r) {
  const src = Float64Array.from(g);
  for (let k = 0; k < rows; k++) {
    for (let j = 0; j < m; j++) {
      let v = -Infinity;
      for (let d = -r; d <= r; d++) v = Math.max(v, src[Math.min(rows - 1, Math.max(0, k + d)) * m + j]);
      g[k * m + j] = v;
    }
  }
}

/** Banded convex hulls of points projected by `proj(i) -> [a, b, h]` (h = band coordinate). */
function bandHulls(ids, proj, h0, dh, nb, win, m, out, perim) {
  const lists = Array.from({ length: nb }, () => []);
  for (const i of ids) {
    const p = proj(i);
    if (!p) continue;
    const k0 = Math.max(0, Math.ceil((p[2] - win - h0) / dh)), k1 = Math.min(nb - 1, Math.floor((p[2] + win - h0) / dh));
    for (let k = k0; k <= k1; k++) lists[k].push([p[0], p[1]]);
  }
  const row = new Float64Array(m);
  let last = -1;
  for (let k = 0; k < nb; k++) {
    const hull = lists[k].length >= 3 ? convexHull(lists[k]) : null;
    const ok = hull && polarRadii(hull, 0, 0, m, row);
    if (ok) {
      out.set(row, k * m);
      perim[k] = polygonPerimeter(hull);
      if (last < k - 1) for (let q = last + 1; q < k; q++) { out.copyWithin(q * m, k * m, k * m + m); perim[q] = perim[k]; }
      last = k;
    } else if (last >= 0) {
      out.copyWithin(k * m, last * m, last * m + m);
      perim[k] = perim[last];
    }
  }
  return last >= 0;
}

/** Bilinear lookup in a (band, angle) grid; angle in radians (periodic), band coordinate clamped. */
export function gridAt(g, nb, m, kf, ang) {
  const jf = ((ang / TAU) * m % m + m) % m;
  const j0 = Math.floor(jf), j1 = (j0 + 1) % m, tj = jf - j0;
  const kc = Math.min(nb - 1, Math.max(0, kf));
  const k0 = Math.min(nb - 2, Math.floor(kc)), tk = kc - k0;
  const a = g[k0 * m + j0] * (1 - tj) + g[k0 * m + j1] * tj;
  const b = g[(k0 + 1) * m + j0] * (1 - tj) + g[(k0 + 1) * m + j1] * tj;
  return a * (1 - tk) + b * tk;
}

/** Analytic unit normals (3 per node) of a polar cloth grid: torso (axis vertical) or a sleeve frame. */
function gridNormals(R, nb, m, dh, frame) {
  const N = new Float64Array(3 * nb * m);
  for (let k = 0; k < nb; k++) {
    for (let j = 0; j < m; j++) {
      const r = R[k * m + j];
      const rT = (R[k * m + ((j + 1) % m)] - R[k * m + ((j + m - 1) % m)]) / (2 * TAU / m);
      const rH = (R[Math.min(nb - 1, k + 1) * m + j] - R[Math.max(0, k - 1) * m + j]) / (dh * (Math.min(nb - 1, k + 1) - Math.max(0, k - 1)) || 1);
      const th = (TAU * j) / m, s = Math.sin(th), c = Math.cos(th);
      let n;
      if (!frame) { // P = (s r, h, c r)
        const a = [c * r + s * rT, 0, -s * r + c * rT], b = [s * rH, 1, c * rH];
        n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        if (n[0] * s + n[2] * c < 0) n = n.map((x) => -x);
      } else { // P = A + h D + r (s U + c W)
        const { U, W, D } = frame;
        const rad = [0, 1, 2].map((q) => s * U[q] + c * W[q]);
        const tan = [0, 1, 2].map((q) => c * U[q] - s * W[q]);
        const a = [0, 1, 2].map((q) => rT * rad[q] + r * tan[q]);
        const b = [0, 1, 2].map((q) => D[q] + rH * rad[q]);
        n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        if (n[0] * rad[0] + n[1] * rad[1] + n[2] * rad[2] < 0) n = n.map((x) => -x);
      }
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      N[3 * (k * m + j)] = n[0] / l; N[3 * (k * m + j) + 1] = n[1] / l; N[3 * (k * m + j) + 2] = n[2] / l;
    }
  }
  return N;
}

/** Torso band hulls (size independent): polar radii about the torso axis, smoothed, + exact perimeters. */
export function torsoHull(S, rest, L) {
  const { u } = L;
  const dh = 0.5 * u, win = 0.9 * u;
  const y0 = L.crotch - 16 * u, y1 = L.neckY + 2 * u;
  const nb = Math.max(4, Math.ceil((y1 - y0) / dh) + 1);
  const hull = new Float64Array(nb * NT), perim = new Float64Array(nb);
  bandHulls(S.hullCand, (i) => [rest[3 * i], rest[3 * i + 2] - L.zc, rest[3 * i + 1]], y0, dh, nb, win, NT, hull, perim);
  dilateCols(hull, nb, NT, 4);
  smoothRows(hull, nb, NT, 8); // ~4 cm around the body: no nipple points through tight fabric
  smoothCols(hull, nb, NT, 3.5);
  smoothCols(perim, nb, 1, 3); // tape girths per band, smoothed over ~3 cm (vertex sampling noise)
  return { y0, dh, nb, hull, perim };
}

/** Garment circumference (model units) at height y: chest above yChest, -> waist -> hem, hem below. */
export function girthAt(spec, levels, y, u) {
  const { yChest, yWaist, yHem } = levels;
  let cm;
  if (y >= yChest) cm = spec.chest;
  else if (y >= yWaist) cm = lerp(spec.waist, spec.chest, (y - yWaist) / ((yChest - yWaist) || 1));
  else if (y >= yHem) cm = lerp(spec.hem, spec.waist, (y - yHem) / ((yWaist - yHem) || 1));
  else cm = spec.hem;
  return cm * u;
}

/** Torso cloth for one size: top-down hanging solve over the cached band hulls. */
export function torsoCloth(Th, L, spec, cfg, levels) {
  const { u } = L;
  const { y0, dh, nb, hull, perim } = Th;
  const y1 = y0 + (nb - 1) * dh;
  const m = cfg.clearance * u, k = 2.5 * u;
  const G = (y) => girthAt(spec, levels, y, u);
  const R = new Float64Array(nb * NT);
  const ease = new Float64Array(nb), strain = new Float64Array(nb);
  const floor = new Float64Array(NT), prev = new Float64Array(NT), tmp = new Float64Array(NT);
  for (let b = nb - 1; b >= 0; b--) {
    const y = y0 + b * dh;
    for (let j = 0; j < NT; j++) floor[j] = hull[b * NT + j] + m;
    const target = G(y);
    ease[b] = (target - perim[b]) / u;
    let row = floor;
    if (b < nb - 1) {
      const sol = solveCloth(floor, target, { prev, k, out: tmp });
      strain[b] = sol.strain / u;
      const wG = y > L.apY ? sstep(y, y1, L.apY) : 1; // 0 at the shoulder top -> 1 at the armpit
      if (sol.strain > 0) row = floor;
      else if (wG < 1) { for (let j = 0; j < NT; j++) tmp[j] = smax(floor[j], prev[j] + wG * sol.lambda, k); row = tmp; }
      else row = sol.r;
      // Loose cloth hangs: it may come in only slowly below a protrusion (bust, belly) even when a
      // wider hip / seat takes up girth below; the surplus would be slack folds, not a tuck.
      // (also in a band that is tight at the hips: the front still spans down from the belly)
      if (row === floor) { tmp.set(floor); row = tmp; }
      // a stretched band pulls in harder: the allowed slope grows with the strain (cm)
      const slope = Math.min(1, HANG_SLOPE + 0.06 * Math.max(0, sol.strain / u));
      for (let j = 0; j < NT; j++) row[j] = Math.max(row[j], prev[j] - slope * dh);
    }
    R.set(row, b * NT);
    prev.set(row);
  }
  // soften the transitions between hanging and touching (no crease lines), never inside the floor
  smoothCols(R, nb, NT, 3);
  for (let i = 0; i < R.length; i++) R[i] = Math.max(R[i], hull[i] + m);
  return { y0, dh, nb, hull, perim, R, ease, strain, N: gridNormals(R, nb, NT, dh, null), G };
}

/** Profile [[y, z], ...] of a polar torso grid along the vertical plane x = x0 (front or back half). */
export function planeProfile(T, L, x0, front, start) {
  const out = [start];
  for (let k = T.nb - 1; k >= 0; k--) {
    const y = T.y0 + k * T.dh;
    if (y > start[0]) continue;
    const o = k * T.R.length / T.nb;
    let z = null;
    for (let jj = 0; jj < NT / 2; jj++) { // walk from the front (or back) centre to the side
      const j = front ? jj : NT / 2 - jj, j2 = front ? jj + 1 : NT / 2 - jj - 1;
      const xa = Math.sin((TAU * j) / NT) * T.R[o + j], xb = Math.sin((TAU * j2) / NT) * T.R[o + j2];
      if ((xa - x0) * (xb - x0) <= 0 && xa !== xb) {
        const t = (x0 - xa) / (xb - xa);
        z = L.zc + lerp(Math.cos((TAU * j) / NT) * T.R[o + j], Math.cos((TAU * j2) / NT) * T.R[o + j2], t);
        break;
      }
    }
    if (z !== null) out.push([y, z]);
  }
  return out;
}

/** Hem heights (front, back) and the levels used by the circumference profile. */
export function hemLevels(T, L, spec, garment, cfgLevels) {
  const front = planeProfile(T, L, L.neckA, true, [L.hpsY, L.hpsZ]);
  const back = planeProfile(T, L, L.neckA, false, [L.hpsY, L.hpsZ]);
  const at = (cm) => {
    const f = yAtPathLength(front, cm * L.u) ?? T.y0, b = yAtPathLength(back, cm * L.u) ?? T.y0;
    return [f, b];
  };
  const lo = T.y0 + 2 * L.u;
  const [hf, hb] = at(spec.length).map((y) => Math.max(lo, y));
  const idealY = L.crotch + (garment.fit.idealHemAboveCrotchCm ?? 6) * L.u;
  const ideal = 0.5 * (pathLengthToY(front, idealY) + pathLengthToY(back, idealY)) / L.u;
  const c = at(cfgLevels.chest), w = at(cfgLevels.waist);
  return { hemFront: hf, hemBack: hb, yHem: 0.5 * (hf + hb), yChest: 0.5 * (c[0] + c[1]), yWaist: 0.5 * (w[0] + w[1]), lengthIdeal: ideal, front, back };
}

/** Sleeve frame and band hulls (size independent) for one side, from the armpit to the elbow. */
export function sleeveHull(S, rest, L, side) {
  const { u } = L;
  const A = L.arm[side], D = L.armDir[side];
  let U = [D[1], -D[0], 0]; // D x Z
  const ul = Math.hypot(...U) || 1;
  U = U.map((x) => x / ul);
  const W = [D[1] * U[2] - D[2] * U[1], D[2] * U[0] - D[0] * U[2], D[0] * U[1] - D[1] * U[0]];
  const frame = { U, W, D, A };
  const dh = 0.5 * u, win = 0.9 * u;
  const h0 = L.sArmpit[side] - 6 * u, nb = Math.max(4, Math.ceil((L.armLen[side] + 10 * u - h0) / dh) + 1);
  const hull = new Float64Array(nb * NS), perim = new Float64Array(nb);
  const proj = (i) => {
    const p = [rest[3 * i] - A[0], rest[3 * i + 1] - A[1], rest[3 * i + 2] - A[2]];
    const h = p[0] * D[0] + p[1] * D[1] + p[2] * D[2];
    return [p[0] * U[0] + p[1] * U[1] + p[2] * U[2], p[0] * W[0] + p[1] * W[1] + p[2] * W[2], h];
  };
  bandHulls(S.armCand[side], proj, h0, dh, nb, win, NS, hull, perim);
  dilateCols(hull, nb, NS, 2);
  smoothRows(hull, nb, NS, 2);
  smoothCols(hull, nb, NS, 2);
  smoothCols(perim, nb, 1, 3);
  const wg = new Float64Array(NS);
  for (let j = 0; j < NS; j++) {
    const th = (TAU * j) / NS;
    const dy = Math.sin(th) * U[1] + Math.cos(th) * W[1];
    wg[j] = 0.25 + 0.75 * (0.5 - 0.5 * dy); // loose sleeves hang: more offset below than on top
  }
  return { frame, h0, dh, nb, hull, perim, wg, sAp: L.sArmpit[side] };
}

/** Arm girth (cm) at distance h along the arm axis, from the cached sleeve hulls. */
/** Smallest arm girth (cm) between h0 and h1 along the arm (the wrist, for a long sleeve). */
export function armMinGirth(Sh, h0, h1, u) {
  const k0 = Math.min(Sh.nb - 1, Math.max(0, Math.round((h0 - Sh.h0) / Sh.dh))), k1 = Math.min(Sh.nb - 1, Math.max(k0, Math.round((h1 - Sh.h0) / Sh.dh)));
  let m = Infinity;
  for (let k = k0; k <= k1; k++) if (Sh.perim[k] > 0) m = Math.min(m, Sh.perim[k]);
  return (Number.isFinite(m) ? m : Sh.perim[k1]) / u;
}

export function armGirthAt(Sh, h, u) {
  const k = Math.min(Sh.nb - 1, Math.max(0, Math.round((h - Sh.h0) / Sh.dh)));
  return Sh.perim[k] / u;
}

/** Sleeve cloth for one size: hull + lambda * gravity weight per band, bicep -> opening. */
export function sleeveCloth(Sh, L, spec, cfg, side) {
  const { u } = L;
  const { h0, dh, nb, hull, perim, wg, sAp } = Sh;
  const sEnd = L.sSeam[side] + spec.sleeve * u;
  const m = cfg.clearance * u;
  const G = (h) => (h <= sAp ? spec.bicep : h >= sEnd ? spec.sleeveOpening : lerp(spec.bicep, spec.sleeveOpening, (h - sAp) / ((sEnd - sAp) || 1))) * u;
  const R = new Float64Array(nb * NS), ease = new Float64Array(nb);
  const floor = new Float64Array(NS);
  for (let k = 0; k < nb; k++) {
    const h = h0 + k * dh;
    for (let j = 0; j < NS; j++) floor[j] = hull[k * NS + j] + m;
    const sol = solveCloth(floor, G(h), { w: wg });
    R.set(sol.r, k * NS);
    ease[k] = (G(h) - perim[k]) / u;
  }
  return { ...Sh, R, ease, sEnd, bodyEnd: armGirthAt(Sh, sEnd, u), N: gridNormals(R, nb, NS, dh, Sh.frame) };
}
