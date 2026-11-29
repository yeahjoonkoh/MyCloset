// Lower-torso tube of the T-shirt (PLAN.md section 15, WP17): a regular (angle x row) grid from 2 cm
// above the shell's cut down to the true hem plus a turned-up hem. Pure arrays, no three.js.
// Skin / soft-motion weights come from the 4 nearest outer body vertices in (arc, height); around
// and below the crotch part of the thigh weight moves to the pelvis and the back half is blurred
// around the circumference (no trouser-leg look, no crease where left and right meet).

import { gridAt, NT } from './garmentShape.js';

export const TUBE_ROWS = 100;
export const HEM_EASE_CM = 1.6;  // extra clearance of the tube from the hip joints down (half) to the crotch (full)
export const TUBE_LEG_KEEP = 0.9;
export const LEG_PUSH = 0.6;      // share of the thigh bone in the lower front panel (see buildTube) // share of the thigh (UpLeg) skin weight the hem keeps below the crotch
const TAU = 2 * Math.PI;
const sstep = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;

/** Interpolated analytic normal from a (band, angle) normal grid. */
export function polarNormal(N, nb, m, kf, ang) {
  const out = [0, 0, 0];
  for (let q = 0; q < 3; q++) out[q] = gridAtStride(N, nb, m, kf, ang, q);
  const l = Math.hypot(...out) || 1;
  return out.map((v) => v / l);
}

function gridAtStride(g, nb, m, kf, ang, q) {
  const jf = ((ang / TAU) * m % m + m) % m;
  const j0 = Math.floor(jf), j1 = (j0 + 1) % m, tj = jf - j0;
  const kc = Math.min(nb - 1, Math.max(0, kf));
  const k0 = Math.min(nb - 2, Math.floor(kc)), tk = kc - k0;
  const v = (k, j) => g[3 * (k * m + j) + q];
  return (v(k0, j0) * (1 - tj) + v(k0, j1) * tj) * (1 - tk) + (v(k0 + 1, j0) * (1 - tj) + v(k0 + 1, j1) * tj) * tk;
}

/**
 * Lower-torso tube: NT columns x (TUBE_ROWS + 2) rows (the last two are the turned-up hem inside).
 * Skin / soft-motion weights from the 4 nearest outer body vertices in (arc, height).
 */
export function buildTube(S, inp, L, T, H, bandFit, hemAt, cfg) {
  const { rest, skinIndex, skinWeight, jiggleW, jiggleArm } = inp;
  const u = L.u, rows = TUBE_ROWS + 2, nv = NT * rows;
  const pos = new Float32Array(3 * nv), nrm = new Float32Array(3 * nv), edges = new Float32Array(4 * nv), fit = new Float32Array(nv);
  const si = new Uint16Array(4 * nv), sw = new Float32Array(4 * nv), jw = new Float32Array(4 * nv), ja = new Float32Array(nv);
  const yTop = L.yCut + 2 * u, t = cfg.thickness * u;
  const NBONE = S.boneCount, dense = new Float32Array(nv * NBONE);
  // bins of outer torso vertices in (angle, height)
  const NB = 64, by0 = T.y0, bdy = u, nby = Math.ceil((yTop + 6 * u - by0) / bdy) + 1;
  const bins = Array.from({ length: NB * nby }, () => []);
  for (const i of S.hullCand) {
    const x = rest[3 * i], y = rest[3 * i + 1], z = rest[3 * i + 2] - L.zc;
    const ky = Math.floor((y - by0) / bdy);
    if (ky < 0 || ky >= nby) continue;
    const th = Math.atan2(x, z), rho = Math.hypot(x, z);
    const kf = (y - T.y0) / T.dh;
    if (rho < gridAt(T.hull, T.nb, NT, kf, th) - 3 * u) continue; // inner thigh / crotch: not the outer layer
    const kt = ((Math.floor(((th / TAU) * NB)) % NB) + NB) % NB;
    bins[ky * NB + kt].push(i);
  }
  const best = [], bw = new Map();
  for (let j = 0; j < NT; j++) {
    const th = (TAU * j) / NT, s = Math.sin(th), c = Math.cos(th);
    const yH = hemAt(c);
    for (let r = 0; r < rows; r++) {
      const main = r < TUBE_ROWS;
      const v = main ? r / (TUBE_ROWS - 1) : 1;
      let y = lerp(yTop, Math.min(yH, yTop - u), v);
      const yLook = main ? y : Math.min(yH, yTop - u);
      const kf = (yLook - T.y0) / T.dh;
      // under the shell's overlap the tube steps 1.5 mm inwards, so the shell always wins there
      // below the hip joints the skin flexes more than the interpolated tube follows (walk / run):
      // up to HEM_EASE_CM more room so the groin / thigh tops do not graze through a snug hem
      let R = gridAt(T.R, T.nb, NT, kf, th) - 0.15 * u * sstep(y, L.yCut - 2.5 * u, L.yCut - u)
        + HEM_EASE_CM * u * (0.5 * sstep(yLook, L.hipsY, L.crotch + 4 * u) + 0.5 * sstep(yLook, L.crotch + 8 * u, L.crotch - 2 * u));
      let nn = polarNormal(T.N, T.nb, NT, kf, th);
      if (r === TUBE_ROWS) { R -= t; nn = norm([-0.4 * nn[0], -1, -0.4 * nn[2]]); }
      if (r === TUBE_ROWS + 1) { y += cfg.hemTurnUp * u; R = gridAt(T.R, T.nb, NT, (y - T.y0) / T.dh, th) - t; nn = nn.map((q) => -q); }
      const o = j * rows + r;
      pos[3 * o] = s * R; pos[3 * o + 1] = y; pos[3 * o + 2] = L.zc + c * R;
      nrm.set(nn, 3 * o);
      edges[4 * o] = 100; edges[4 * o + 1] = 100; edges[4 * o + 2] = main ? (y - yH) / u : 0; edges[4 * o + 3] = 100;
      fit[o] = gridAt(bandFit, T.nb, 1, kf, 0);
      // weights
      best.length = 0;
      const ky = Math.floor((yLook - by0) / bdy), kt = Math.floor((j / NT) * NB);
      for (let reach = 1; reach <= 4 && best.length < 3; reach *= 2) {
        best.length = 0;
        for (let dy = -2 * reach; dy <= 2 * reach; dy++) {
          const yy = ky + dy;
          if (yy < 0 || yy >= nby) continue;
          for (let dt = -reach; dt <= reach; dt++) {
            for (const i of bins[yy * NB + ((kt + dt + NB) % NB)]) {
              const x = rest[3 * i], z = rest[3 * i + 2] - L.zc;
              let dth = Math.atan2(x, z) - th;
              dth -= TAU * Math.round(dth / TAU);
              const d2 = (R * dth) ** 2 + (rest[3 * i + 1] - yLook) ** 2;
              best.push([d2, i]);
            }
          }
        }
      }
      best.sort((p, q) => p[0] - q[0]);
      bw.clear();
      let wsum = 0;
      const jj = [0, 0, 0, 0];
      let jas = 0;
      for (const [d2, i] of best.slice(0, 4)) {
        const w = 1 / (Math.sqrt(d2) + 0.3 * u);
        wsum += w;
        for (let k = 0; k < 4; k++) {
          const b = skinIndex[4 * i + k], x = skinWeight[4 * i + k] * w;
          if (x) bw.set(b, (bw.get(b) ?? 0) + x);
          if (jiggleW) jj[k] += jiggleW[4 * i + k] * w;
        }
        if (jiggleArm) jas += jiggleArm[i] * w;
      }
      // below the hip joints the tube follows the pelvis more than each thigh (a hem is not a
      // trouser leg): part of the UpLeg weight moves to Hips
      const keep = lerp(1, TUBE_LEG_KEEP, sstep(yLook, L.crotch + 4 * u, L.crotch - 4 * u));
      let tot = 0;
      for (const [b, w] of bw) tot += w;
      // the lower front panel is pushed by the thighs (a raised knee lifts the hem instead of poking
      // through it): a share of each side's UpLeg bone, fading out towards the sides and upwards
      const legShare = LEG_PUSH * sstep(yLook, L.crotch + 14 * u, L.crotch + 2 * u) * sstep(c, 0.1, 0.6);
      if (legShare > 0 && S.upLegLR[0] >= 0) {
        for (const [b, w] of bw) bw.set(b, w * (1 - legShare));
        const xl = sstep(s * R, -3 * u, 3 * u); // 1 on the body's left (+x)
        for (const [b, f] of [[S.upLegLR[0], xl], [S.upLegLR[1], 1 - xl]]) bw.set(b, (bw.get(b) ?? 0) + tot * legShare * f);
      }
      for (const [b, w] of bw) {
        let x = w / (tot || 1);
        if (S.uplegBone.has(b)) { dense[o * NBONE + S.hipsBone] += x * (1 - keep); x *= keep; }
        dense[o * NBONE + b] += x;
      }
      for (let k = 0; k < 4; k++) jw[4 * o + k] = wsum ? jj[k] / wsum : 0;
      ja[o] = wsum ? jas / wsum : 0;
    }
  }
  // blur the weights around the circumference below the hips (no crease at the centre back / front
  // where the left and right thighs meet), then keep the 4 largest per node
  const tmpW = new Float32Array(NBONE);
  for (let r = 0; r < rows; r++) {
    const src = new Float32Array(NT * NBONE);
    for (let j = 0; j < NT; j++) src.set(dense.subarray((j * rows + r) * NBONE, (j * rows + r + 1) * NBONE), j * NBONE);
    for (let j = 0; j < NT; j++) {
      const o = j * rows + r;
      const y = pos[3 * o + 1];
      // back half only: the front follows each thigh (a raised knee pushes the hem, no skin poking out)
      const rad = Math.round(4 * sstep(y, L.hipsY, L.hipsY - 6 * u) * sstep(-Math.cos((TAU * j) / NT), -0.1, 0.4));
      tmpW.fill(0);
      for (let d = -rad; d <= rad; d++) { const jj2 = (j + d + NT) % NT; for (let b = 0; b < NBONE; b++) tmpW[b] += src[jj2 * NBONE + b]; }
      const top = [];
      for (let b = 0; b < NBONE; b++) if (tmpW[b] > 0) top.push([b, tmpW[b]]);
      top.sort((p, q) => q[1] - p[1]);
      top.length = Math.min(4, top.length);
      const tw = top.reduce((sum, e) => sum + e[1], 0) || 1;
      for (let k = 0; k < 4; k++) { si[4 * o + k] = top[k]?.[0] ?? 0; sw[4 * o + k] = top[k] ? top[k][1] / tw : (k === 0 ? 1 : 0); }
    }
  }
  const index = new Uint32Array(6 * NT * (rows - 1));
  let q = 0;
  for (let j = 0; j < NT; j++) {
    const j2 = (j + 1) % NT;
    for (let r = 0; r < rows - 1; r++) {
      const a = j * rows + r, b = j2 * rows + r, c = j * rows + r + 1, d = j2 * rows + r + 1;
      index[q++] = a; index[q++] = c; index[q++] = b;
      index[q++] = b; index[q++] = c; index[q++] = d;
    }
  }
  return { pos, nrm, edges, fit, skinIndex: si, skinWeight: sw, jiggleW: jw, jiggleArm: ja, index, count: nv };
}

const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
