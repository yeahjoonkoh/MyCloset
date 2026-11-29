// Initial placement of the WP19 pattern pieces around the body in its rest pose (WP20). Pure.
// Units: real cm on the scaled body (x = wearer's left, y up, z forward); body data from
// bodyInput.js (landmarks + torso band hulls) and the body SDF (sdf.js).
// - Front / back: pattern y -> height (y = HPS + py), pattern x -> arc length around a per-height
//   curve = torso band hull + offset d, starting at the centre front / back. d is solved per height
//   so the piece's half width ends at the side (girth-true, nothing overlaps); next to an arm the
//   offset is capped so the cloth stays in the gap between arm and torso; above the armpit the
//   piece ends where the arm root begins (front / back of the armhole) instead of the side.
// - Sleeves: tube around the upper-arm axis (centre line on top, radius = pattern width / 2pi),
//   bicep line just below the armpit; the cap is lofted from the bicep circle to the already placed
//   armhole partners of its seam vertices, so the armhole seams start nearly closed.
// - Everything still closer to the body than `gap` is pushed out along the piece's own radial
//   direction (from the torso axis / the arm axis), never through a limb.

import { sdfAt } from './sdf.js';
import { sliceX } from '../patternGeom.js';

const TAU = 2 * Math.PI;
const sstep = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
export const PLACE = { gap: 0.9, gapMin: 1.0, armClear: 1.4, lift: 0.5, sleeveGap: 0.6, capBulge: 2.5, rootMargin: 0.07, steps: 192, cuffInset: 1.0 };
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Torso hull radius (cm) at height y and angle th (bilinear in band / angle). */
function hullAt(Th, y, th) {
  const m = Th.m, kf = Math.min(Th.nb - 1, Math.max(0, (y - Th.y0) / Th.dh));
  const k0 = Math.min(Th.nb - 2, Math.floor(kf)), tk = kf - k0;
  const jf = (((th / TAU) * m) % m + m) % m, j0 = Math.floor(jf), j1 = (j0 + 1) % m, tj = jf - j0;
  const r = Th.r;
  const a = r[k0 * m + j0] * (1 - tj) + r[k0 * m + j1] * tj, b = r[(k0 + 1) * m + j0] * (1 - tj) + r[(k0 + 1) * m + j1] * tj;
  return a * (1 - tk) + b * tk;
}

/**
 * Samples of one placement level on one side of the body (sigma = +1: wearer's left, x > 0):
 * alpha_i = 0 (centre front) .. pi (centre back), hull radius, cap (free space before an arm),
 * and where the arm root blocks the hull above the armpit (front / back end angles).
 */
function levelCurve(B, sdf, y, sigma) {
  const n = PLACE.steps, base = new Float64Array(n + 1), cap = new Float64Array(n + 1), blocked = new Uint8Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const th = (sigma * Math.PI * i) / n, s = Math.sin(th), c = Math.cos(th);
    base[i] = hullAt(B.Th, y, th);
    let free = 40, left = false;
    const r0 = base[i] + PLACE.gapMin;
    blocked[i] = y > B.apY - 1 && sdfAt(sdf, s * r0, y, B.zc + c * r0) < 0 ? 1 : 0;
    for (let r = r0; r < base[i] + 40; r += 0.5) {
      const dd = sdfAt(sdf, s * r, y, B.zc + c * r);
      if (!left) { left = dd >= PLACE.armClear + 0.05; continue; } // still next to the torso
      if (dd < PLACE.armClear) { free = r - base[i] - PLACE.armClear; break; }
    }
    cap[i] = free;
  }
  let iF = n, iB = 0;
  for (let i = 0; i <= n; i++) if (blocked[i]) { iF = i; break; }
  for (let i = n; i >= 0; i--) if (blocked[i]) { iB = i; break; }
  return { base, cap, aF: iF === n ? Math.PI : (Math.PI * iF) / n - PLACE.rootMargin, aB: iB === 0 ? Math.PI : Math.PI - (Math.PI * iB) / n - PLACE.rootMargin };
}

const radiusAt = (cv, i, d) => cv.base[i] + Math.min(d, Math.max(PLACE.gapMin, cv.cap[i]));

/** Arc length table from the centre front (dir +1) or the centre back (dir -1), offset d. */
function arcTable(cv, d, dir, out) {
  const n = PLACE.steps, da = Math.PI / n;
  out[0] = 0;
  let pr = radiusAt(cv, dir > 0 ? 0 : n, d);
  for (let k = 1; k <= n; k++) {
    const r = radiusAt(cv, dir > 0 ? k : n - k, d);
    const rm = 0.5 * (r + pr), dr = r - pr;
    out[k] = out[k - 1] + Math.sqrt(rm * rm * da * da + dr * dr);
    pr = r;
  }
  return out;
}

/** Offset d (>= gapMin) for which f(d) reaches target; f increases with d. */
function solveOffset(f, target) {
  let lo = PLACE.gapMin, hi = 30;
  if (f(lo) >= target) return lo;
  for (let it = 0; it < 40; it++) { const mid = 0.5 * (lo + hi); if (f(mid) < target) lo = mid; else hi = mid; }
  return hi;
}

/**
 * Front and back together, per side and per 0.5 cm level. Below the arm root both pieces share
 * one curve whose length is their summed half widths (so the side seams start together, wherever
 * the body puts them); above it each piece gets its own offset and ends before the arm root.
 */
function placeTorso(G, B, sdf, X) {
  const m = G.mesh, V = m.vertices, n = PLACE.steps;
  const ids = ['front', 'back'];
  let ymin = Infinity, ymax = -Infinity;
  for (const id of ids) {
    const o = m.offsets[id], cnt = m.pieces[id].vertices.length / 2;
    for (let k = 0; k < cnt; k++) { const py = V[2 * (o + k) + 1]; ymin = Math.min(ymin, py); ymax = Math.max(ymax, py); }
  }
  const dl = 0.5, nl = Math.ceil((ymax - ymin) / dl) + 1;
  const sides = [1, -1].map((sigma) => {
    const lv = [];
    const eF = new Float64Array(nl), eB = new Float64Array(nl);
    for (let l = 0; l < nl; l++) {
      const py = Math.min(ymax - 1e-6, ymin + l * dl + 1e-6), y = B.H + PLACE.lift + py;
      // half widths on this side: front +x half is the wearer's left, back +x half the wearer's right
      const sF = sliceX(G.pattern.pieces.front.outline, py), sB = sliceX(G.pattern.pieces.back.outline, py);
      const wF = sF ? (sigma > 0 ? sF[1] : -sF[0]) : 0, wB = sB ? (sigma > 0 ? -sB[0] : sB[1]) : 0;
      const cv = levelCurve(B, sdf, y, sigma);
      lv.push({ py, y, cv, wF, wB });
      eF[l] = Math.min(Math.PI, cv.aF); eB[l] = Math.min(Math.PI, cv.aB);
    }
    // arm-root end angles: smoothed (never widened) over the levels
    for (const e of [eF, eB]) for (let p = 0; p < 6; p++) for (let l = 1; l < nl - 1; l++) e[l] = Math.min(e[l], 0.25 * e[l - 1] + 0.5 * e[l] + 0.25 * e[l + 1]);
    const tab = new Float64Array(n + 1);
    for (let l = 0; l < nl; l++) {
      const L = lv[l], cv = L.cv;
      const shared = eF[l] + eB[l] >= Math.PI - 1e-6;
      if (shared) {
        const total = L.wF + L.wB;
        const d = solveOffset((dd) => arcTable(cv, dd, 1, tab)[n], total);
        L.dF = L.dB = d;
        L.tF = Float64Array.from(arcTable(cv, d, 1, tab));
        L.tB = Float64Array.from(arcTable(cv, d, -1, tab));
        L.kF = L.kB = Math.max(1, L.tF[n] / (total || 1)); // garment smaller than the body: spread the stretch
      } else {
        const iF = Math.round((eF[l] / Math.PI) * n), iB = Math.round((eB[l] / Math.PI) * n);
        L.dF = solveOffset((dd) => arcTable(cv, dd, 1, tab)[iF], L.wF);
        L.tF = Float64Array.from(arcTable(cv, L.dF, 1, tab));
        L.dB = solveOffset((dd) => arcTable(cv, dd, -1, tab)[iB], L.wB);
        L.tB = Float64Array.from(arcTable(cv, L.dB, -1, tab));
        L.kF = L.kB = 1;
      }
    }
    return lv;
  });
  for (const id of ids) {
    const front = id === 'front', o = m.offsets[id], cnt = m.pieces[id].vertices.length / 2;
    for (let k = 0; k < cnt; k++) {
      const g = o + k, px = V[2 * g], py = V[2 * g + 1];
      const left = front ? px >= 0 : px < 0, sigma = left ? 1 : -1, lv = sides[left ? 0 : 1];
      const lf = Math.min(nl - 1, Math.max(0, (py - ymin) / dl));
      const l0 = Math.min(nl - 2, Math.floor(lf)), t = lf - l0;
      let x = 0, z = 0;
      for (const [l, wgt] of [[l0, 1 - t], [l0 + 1, t]]) {
        const L = lv[l], tb = front ? L.tF : L.tB, s = Math.abs(px) * (front ? L.kF : L.kB), d = front ? L.dF : L.dB;
        let i = 1;
        while (i < n && tb[i] < s) i++;
        const f = Math.min(1.5, (s - tb[i - 1]) / ((tb[i] - tb[i - 1]) || 1));
        const a = front ? (Math.PI * (i - 1 + f)) / n : Math.PI - (Math.PI * (i - 1 + f)) / n;
        const ia = Math.min(n, Math.max(0, Math.round((a / Math.PI) * n)));
        const r = radiusAt(L.cv, ia, d), th = sigma * a;
        x += wgt * Math.sin(th) * r;
        z += wgt * (B.zc + Math.cos(th) * r);
      }
      X[3 * g] = x; X[3 * g + 1] = B.H + PLACE.lift + py; X[3 * g + 2] = z;
      pushOut(X, g, sdf, [x, 0, z - B.zc]);
    }
  }
}

/** Move vertex g along `radial` (normalised here) until it is `gap` outside the body (max 15 cm). */
function pushOut(X, g, sdf, radial, gap = PLACE.gap) {
  const l = Math.hypot(radial[0], radial[1], radial[2]) || 1;
  const rx = radial[0] / l, ry = radial[1] / l, rz = radial[2] / l;
  for (let s = 0; s < 60; s++) {
    if (sdfAt(sdf, X[3 * g], X[3 * g + 1], X[3 * g + 2]) >= gap) return s;
    X[3 * g] += 0.25 * rx; X[3 * g + 1] += 0.25 * ry; X[3 * g + 2] += 0.25 * rz;
  }
  return 60;
}

/** Orthonormal arm frame: D down the arm, W on top of the arm, Q = (-D) x W (pattern +x direction). */
export function armFrame(J, D) {
  const up = [0, 1, 0], k = up[0] * D[0] + up[1] * D[1] + up[2] * D[2];
  let W = [up[0] - k * D[0], up[1] - k * D[1], up[2] - k * D[2]];
  const l = Math.hypot(...W);
  W = W.map((v) => v / l);
  const nD = D.map((v) => -v);
  const Q = [nD[1] * W[2] - nD[2] * W[1], nD[2] * W[0] - nD[0] * W[2], nD[0] * W[1] - nD[1] * W[0]];
  return { J, D, W, Q };
}

/** Sleeve placement (after the body pieces: the cap is lofted onto the placed armhole partners). */
function placeSleeve(G, pieceId, side, B, sdf, X) {
  const pc = G.pattern.pieces[pieceId], m = G.mesh, mp = m.pieces[pieceId], o = m.offsets[pieceId], cnt = mp.vertices.length / 2;
  const fr = armFrame(B.arm[side].J, B.arm[side].D);
  const CH = G.pattern.cap.height, bicep = G.pattern.params.bicep;
  const Rb = bicep / TAU + PLACE.sleeveGap;
  const tB = B.arm[side].sArmpit + 1.0;
  const at = (t, phi, R) => [0, 1, 2].map((q) => fr.J[q] + t * fr.D[q] + R * (Math.cos(phi) * fr.W[q] + Math.sin(phi) * fr.Q[q]));
  // long sleeves: follow the arm chain (shoulder -> elbow -> wrist) below the elbow, and when the
  // sleeve is longer than the arm, place its forearm part compressed so the cuff starts at the
  // wrist (the extra length gathers there, as a long sleeve does) instead of over the hand
  const A = B.arm[side], Ls = G.pattern.params.sleeve - CH;
  let along = (s) => ({ t: tB + s, frame: fr });
  if (A.elbow && A.wrist && tB + Ls > dist3(A.J, A.elbow) + 2) {
    const tE = dist3(A.J, A.elbow), D2 = norm3(sub3(A.wrist, A.elbow)), tW = tE + dist3(A.elbow, A.wrist);
    const fr2 = armFrame(A.elbow, D2), sE = tE - tB;
    const f = Math.min(1, (tW - PLACE.cuffInset - tE) / Math.max(1e-6, Ls - sE));
    along = (sm) => (sm <= sE ? { t: tB + sm, frame: fr } : { t: (sm - sE) * f, frame: fr2 });
  }
  const atS = (sm, phi, R) => { const { t, frame } = along(sm); return [0, 1, 2].map((q) => frame.J[q] + t * frame.D[q] + R * (Math.cos(phi) * frame.W[q] + Math.sin(phi) * frame.Q[q])); };
  // cap edge: px -> (edge py, placed partner position)
  const partner = new Map();
  for (const s of m.seams) if (s.b.piece === pieceId && (s.b.edge === 'capFront' || s.b.edge === 'capBack')) for (const [ga, gb] of s.pairs) {
    if (!partner.has(gb)) partner.set(gb, []);
    partner.get(gb).push(ga);
  }
  const edge = [...partner.entries()].map(([gb, gas]) => {
    const P = [0, 0, 0];
    for (const ga of gas) for (let q = 0; q < 3; q++) P[q] += X[3 * ga + q] / gas.length;
    return { px: m.vertices[2 * gb], py: m.vertices[2 * gb + 1], P, g: gb };
  }).sort((a, b) => a.px - b.px);
  const edgeAt = (px) => {
    let i = 1;
    while (i < edge.length - 1 && edge[i].px < px) i++;
    const a = edge[i - 1], b = edge[i], t = Math.min(1, Math.max(0, (px - a.px) / ((b.px - a.px) || 1)));
    return { py: a.py + (b.py - a.py) * t, P: a.P.map((v, q) => v + (b.P[q] - v) * t) };
  };
  for (let k = 0; k < cnt; k++) {
    const g = o + k, px = m.vertices[2 * g], py = m.vertices[2 * g + 1];
    let P;
    if (partner.has(g)) P = edge.find((e) => e.g === g).P.slice();
    else if (py <= -CH) {
      const sl = sliceX(pc.outline, py) ?? [-bicep / 2, bicep / 2];
      const w = sl[1] - sl[0], R = w / TAU + PLACE.sleeveGap;
      const phi = (TAU * (px - 0.5 * (sl[0] + sl[1]))) / w;
      P = atS(-CH - py, phi, R);
    } else {
      const e = edgeAt(px), Z = at(tB, px / Rb, Rb);
      const f = Math.min(1, Math.max(0, (py + CH) / ((e.py + CH) || 1)));
      const ff = sstep(f, 0, 1);
      const rad = [Math.cos(px / Rb), Math.sin(px / Rb)];
      P = [0, 1, 2].map((q) => Z[q] + ff * (e.P[q] - Z[q]) + PLACE.capBulge * Math.sin(Math.PI * f) * (rad[0] * fr.W[q] + rad[1] * fr.Q[q]));
    }
    X[3 * g] = P[0]; X[3 * g + 1] = P[1]; X[3 * g + 2] = P[2];
    if (partner.has(g)) continue;
    const fa = py <= -CH ? along(-CH - py).frame : fr;
    const t = (P[0] - fa.J[0]) * fa.D[0] + (P[1] - fa.J[1]) * fa.D[1] + (P[2] - fa.J[2]) * fa.D[2];
    pushOut(X, g, sdf, [0, 1, 2].map((q) => P[q] - fa.J[q] - t * fa.D[q]));
  }
}

/**
 * Hood panel (after the body pieces): its neck edge on the placed neckline partners, the panel
 * lofted up from there, tilted back by HOOD.tilt, flaring out like a hood (head room) and closing
 * towards the centre plane at the crown, so the crown seam starts nearly closed. The hood starts
 * "up" with no head to rest on (the head is not a collider): gravity drops it onto the neck and
 * upper back while it drapes.
 */
export const HOOD = { tilt: 45 * Math.PI / 180, flare: 5.5, base: 1.5, close: 0.85 };
function placeHood(G, pieceId, B, sdf, X) {
  const m = G.mesh, o = m.offsets[pieceId], cnt = m.pieces[pieceId].vertices.length / 2, V = m.vertices;
  const H = G.pattern.params.hood.height;
  const partner = new Map();
  for (const s of m.seams) if (s.b.piece === pieceId && (s.a.piece === 'front' || s.a.piece === 'back')) for (const [ga, gb] of s.pairs) partner.set(gb, ga);
  const edge = [...partner.entries()].map(([gb, ga]) => ({ u: Math.abs(V[2 * gb]), P: [X[3 * ga], X[3 * ga + 1], X[3 * ga + 2]], g: gb })).sort((a, b) => a.u - b.u);
  const uMax = edge.at(-1).u;
  const baseAt = (u) => {
    if (u >= uMax) return edge.at(-1).P;
    let i = 1;
    while (i < edge.length - 1 && edge[i].u < u) i++;
    const a = edge[i - 1], b = edge[i], t = Math.min(1, Math.max(0, (u - a.u) / ((b.u - a.u) || 1)));
    return a.P.map((v, q) => v + (b.P[q] - v) * t);
  };
  const U = [0, Math.cos(HOOD.tilt), -Math.sin(HOOD.tilt)];
  for (let k = 0; k < cnt; k++) {
    const g = o + k, u = Math.abs(V[2 * g]), py = V[2 * g + 1];
    if (partner.has(g)) { const q = partner.get(g); X[3 * g] = X[3 * q]; X[3 * g + 1] = X[3 * q + 1]; X[3 * g + 2] = X[3 * q + 2]; continue; }
    const b = baseAt(u);
    const rx = b[0], rz = b[2] - B.zn, rl = Math.hypot(rx, rz) || 1;
    const r = [rx / rl, 0, rz / rl];
    const lat = Math.min(1, Math.max(0, py / H)), back = Math.max(0, u - uMax);
    const off = HOOD.base + HOOD.flare * Math.sin(Math.PI * Math.min(1, lat * 1.1));
    const P = [0, 1, 2].map((q) => b[q] + U[q] * py + r[q] * off);
    P[2] -= back; // the crown bulge behind the centre-back neck point
    P[0] *= 1 - HOOD.close * sstep(lat, 0.55, 1);
    X[3 * g] = P[0]; X[3 * g + 1] = P[1]; X[3 * g + 2] = P[2];
    pushOut(X, g, sdf, r);
  }
}

/** Place every piece. Returns positions (cm, 3 per global vertex) + numbers. */
export function placePattern(G, B, sdf) {
  const X = new Float64Array(3 * G.mesh.vertexCount);
  placeTorso(G, B, sdf, X);
  placeSleeve(G, 'sleeveL', 0, B, sdf, X);
  placeSleeve(G, 'sleeveR', 1, B, sdf, X);
  for (const id of ['hoodL', 'hoodR']) if (G.mesh.offsets[id] !== undefined) placeHood(G, id, B, sdf, X);
  let inside = 0, minD = Infinity, maxGap = 0;
  for (let g = 0; g < G.mesh.vertexCount; g++) {
    const d = sdfAt(sdf, X[3 * g], X[3 * g + 1], X[3 * g + 2]);
    minD = Math.min(minD, d);
    if (d < 0) inside++;
  }
  for (const s of G.mesh.seams) for (const [a, b] of s.pairs) maxGap = Math.max(maxGap, Math.hypot(X[3 * a] - X[3 * b], X[3 * a + 1] - X[3 * b + 1], X[3 * a + 2] - X[3 * b + 2]));
  return { X, inside, minD, maxGap };
}
