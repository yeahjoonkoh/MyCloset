// Body data for the cloth simulation (WP20), built on the main thread from what the shell shirt
// already computes (garmentMesh.js landmarks + torso band hulls), converted to real cm on the
// scaled body: k = 100 * scale (model units at root scale 1 -> cm). Pure arrays; transferable.
// WP25: leg joints (B.leg), the floor (B.floorY) and, for a lower-body garment (pattern family
// 'bottom'), collision triangles down to the floor (feet included), the per-side lower-body hulls
// the placement wraps the legs / half pelvis on (B.lower) and the body's tape girths (B.girth).

import { sizeLandmarks } from '../garmentMesh.js';
import { sizeSpec, convexHull, polarRadii } from '../garmentFit.js';
import { NT } from '../garmentShape.js';
import { garmentType } from '../pattern.js';

/** Neutral size spec for the landmarks of a garment without a neckline / shoulders (a bottom). */
const NO_TOP = { neckWidth: 0, shoulder: 0, neckDropFront: 0, neckDropBack: 0 };

/**
 * @param {object} S   prepareShape() of the body mesh
 * @param {object} F   prepareBodyFit() of the current solve
 * @param {object} inp { rest, normals, scale, garment, size, heads? (joint heads by name, model units: elbow / wrist for long sleeves, leg joints) }
 * Returns { pos, nrm (Float32 cm / unit), tris (Uint32, collision triangles), B (landmarks, cm) }.
 */
export function clothBodyInput(S, F, inp) {
  const { rest, normals, scale, garment, size } = inp;
  const bottom = garment ? garmentType(garment).family === 'bottom' : false;
  const k = 100 * scale;
  const L = sizeLandmarks(S, rest, F.B, bottom ? NO_TOP : { ...sizeSpec(garment, size), id: size });
  const n = S.n;
  const pos = new Float32Array(3 * n);
  for (let i = 0; i < 3 * n; i++) pos[i] = rest[i] * k;
  const nrm = Float32Array.from(normals);
  const H = L.hpsY * k, crotch = L.crotch * k;
  let floorY = Infinity;
  for (let i = 1; i < 3 * n; i += 3) floorY = Math.min(floorY, pos[i]);
  // collision triangles: torso, arms, upper legs and the neck (no head above the jaw line). A garment
  // with a hood also collides with the whole head: no cut (and no capped hole) near the hood, and a
  // swinging hood bounces off the head instead of passing through it. A bottom: everything from the
  // floor (feet included) up to just above the armpit, without the arms (they hang clear of the hips)
  const withHead = garment?.type === 'hoodie';
  const yLo = bottom ? -Infinity : crotch - 30, yHi = bottom ? F.B.apY * k + 2 : withHead ? Infinity : H + 9;
  const idx = S.index, tris = [], cls = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const yc = (pos[3 * a + 1] + pos[3 * b + 1] + pos[3 * c + 1]) / 3;
    if (yc < yLo || yc > yHi) continue;
    if (!withHead && S.head[a] > 0.6 && S.head[b] > 0.6 && S.head[c] > 0.6 && yc > H) continue;
    // binding class: 0 torso / legs / neck, 1 upper arm, 2 forearm / hand (the cloth must not follow a hand)
    const arm = (Math.max(S.aL[a], S.aR[a]) + Math.max(S.aL[b], S.aR[b]) + Math.max(S.aL[c], S.aR[c])) / 3;
    const cl = (S.fore[a] + S.fore[b] + S.fore[c]) / 3 > 0.4 ? 2 : arm > 0.5 ? 1 : 0;
    if (bottom && cl !== 0) continue;
    tris.push(a, b, c);
    cls.push(cl);
  }
  const Th = F.Th;
  const r = new Float64Array(Th.hull.length);
  for (let i = 0; i < r.length; i++) r[i] = Th.hull[i] * k;
  const B = F.B;
  const hd = inp.heads ?? null;
  const arm = [0, 1].map((s) => {
    const side = (B.arm[s][0] > 0) === true ? 'Left' : 'Right'; // +x = the wearer's left
    const j = (nm) => (hd?.[nm] ? hd[nm].map((v) => v * k) : null);
    return { J: B.arm[s].map((v) => v * k), D: B.armDir[s].slice(), len: B.armLen[s] * k,
      sArmpit: B.sArmpit[s] * k, seam: L.seam[s].map((v) => v * k), sSeam: L.sSeam[s] * k,
      elbow: j(`${side}ForeArm`), wrist: j(`${side}Hand`) };
  });
  // leg joints (index 0 = the wearer's left = +x, as B.arm): hip, knee, ankle, toe heads in cm
  const leg = hd?.LeftUpLeg ? ['Left', 'Right'].map((side) => {
    const j = (nm) => (hd[nm] ? hd[nm].map((v) => v * k) : null);
    return { hip: j(`${side}UpLeg`), knee: j(`${side}Leg`), ankle: j(`${side}Foot`), toe: j(`${side}ToeBase`) };
  }) : null;
  const out = {
    pos, nrm, tris: Uint32Array.from(tris), triClass: Uint8Array.from(cls),
    B: { H, apY: B.apY * k, zc: B.zc * k, zn: B.zn * k, neckA: L.neckA * k, crotch, neckY: B.neckY * k, hipsY: B.hipsY * k, arm,
      Th: { y0: Th.y0 * k, dh: Th.dh * k, nb: Th.nb, m: NT, r }, k, leg, floorY },
  };
  if (bottom) {
    out.B.girth = bodyGirths(F, k, crotch);
    out.B.lower = lowerHulls(S, pos, floorY, B.apY * k + 2, crotch);
  }
  return out;
}

/**
 * Tape girths of the body (cm) from the torso band hulls (convex outline per 0.5 cm band, arms
 * excluded): the widest hip between 3 cm above the crotch and 12 cm above the hip joint, and the
 * natural waist = the narrowest band between 5 cm above that and 8 cm below the armpit.
 */
export function bodyGirths(F, k, crotch) {
  const Th = F.Th, B = F.B;
  let hip = 0, hipY = crotch, waist = Infinity, waistY = NaN;
  for (let i = 0; i < Th.nb; i++) {
    const y = (Th.y0 + i * Th.dh) * k, p = Th.perim[i] * k;
    if (y > crotch + 3 && y < B.hipsY * k + 12 && p > hip) { hip = p; hipY = y; }
  }
  for (let i = 0; i < Th.nb; i++) {
    const y = (Th.y0 + i * Th.dh) * k, p = Th.perim[i] * k;
    if (y > hipY + 5 && y < B.apY * k - 8 && p < waist) { waist = p; waistY = y; }
  }
  return { hip, hipY, waist, waistY };
}

export const LOWER = { dh: 0.5, m: 128, bridge: 4, bridgeRamp: 0.5 };

/**
 * Lower-body hulls per side (index 0: wearer's left, x >= 0) and per 0.5 cm band from the floor to
 * yTop: convex outline (x, z) of the body's cross-sections (triangles cut by the planes of this band
 * and the two next to it, arms / hands / head excluded) on that side of the centre plane, as polar
 * radii about the outline's centroid (angle 0 = +z, pi/2 = +x). Above the crotch the section points
 * within `bridge` cm of the centre plane (either side) are also projected onto it, so the outline
 * spans the buttock cleft as a seam does; the bridge narrows to 0 at the crotch, where the legs
 * separate. Below the crotch the outline is the leg alone. Dilated by one band, smoothed along the height.
 */
export function lowerHulls(S, pos, y0, yTop, crotch) {
  const { dh, m, bridge, bridgeRamp } = LOWER;
  const nb = Math.max(4, Math.ceil((yTop - y0) / dh) + 1);
  const cuts = Array.from({ length: nb }, () => []); // exact cross-section points per band plane
  const skip = (i) => S.head[i] > 0.3 || S.aL[i] > 0.3 || S.aR[i] > 0.3 || S.fore[i] > 0.2;
  const idx = S.index;
  for (let t = 0; t < idx.length; t += 3) {
    const v = [idx[t], idx[t + 1], idx[t + 2]];
    if (skip(v[0]) || skip(v[1]) || skip(v[2])) continue;
    const ys = v.map((i) => pos[3 * i + 1]);
    const k0 = Math.max(0, Math.ceil((Math.min(...ys) - y0) / dh)), k1 = Math.min(nb - 1, Math.floor((Math.max(...ys) - y0) / dh));
    for (let kb = k0; kb <= k1; kb++) {
      const yb = y0 + kb * dh;
      for (let e = 0; e < 3; e++) {
        const a = v[e], b = v[(e + 1) % 3], ya = pos[3 * a + 1], yb2 = pos[3 * b + 1];
        if ((ya - yb) * (yb2 - yb) > 0 || ya === yb2) continue;
        const f = (yb - ya) / (yb2 - ya);
        cuts[kb].push([pos[3 * a] + f * (pos[3 * b] - pos[3 * a]), pos[3 * a + 2] + f * (pos[3 * b + 2] - pos[3 * a + 2])]);
      }
    }
  }
  const sides = [0, 1].map(() => Array.from({ length: nb }, () => []));
  for (let kb = 0; kb < nb; kb++) {
    const xb = Math.min(bridge, Math.max(0, bridgeRamp * (y0 + kb * dh - crotch)));
    for (let q = Math.max(0, kb - 1); q <= Math.min(nb - 1, kb + 1); q++) for (const [x, z] of cuts[q]) {
      for (let s = 0; s < 2; s++) {
        if ((s ? -x : x) >= 0) sides[s][kb].push([x, z]);
        if (Math.abs(x) < xb) sides[s][kb].push([0, z]); // either side of the plane
      }
    }
  }
  const TAU = 2 * Math.PI;
  return {
    y0, dh, nb, m,
    side: sides.map((lists) => {
      const c = new Float64Array(2 * nb), r = new Float64Array(nb * m), ok = new Uint8Array(nb);
      const row = new Float64Array(m);
      for (let kb = 0; kb < nb; kb++) {
        const pts = lists[kb];
        if (pts.length < 3) continue;
        const hull = convexHull(pts);
        if (hull.length < 3) continue;
        let A = 0, cx = 0, cz = 0;
        for (let q = 0; q < hull.length; q++) {
          const a = hull[q], b = hull[(q + 1) % hull.length], cr = a[0] * b[1] - b[0] * a[1];
          A += cr; cx += (a[0] + b[0]) * cr; cz += (a[1] + b[1]) * cr;
        }
        if (Math.abs(A) < 1e-6) continue;
        cx /= 3 * A; cz /= 3 * A;
        if (!polarRadii(hull, cx, cz, m, row)) continue;
        c[2 * kb] = cx; c[2 * kb + 1] = cz; r.set(row, kb * m); ok[kb] = 1;
      }
      // bands without points (none expected between the floor and yTop): copy the nearest band
      for (let kb = 0; kb < nb; kb++) if (!ok[kb]) {
        let q = -1;
        for (let d = 1; d < nb && q < 0; d++) { if (kb - d >= 0 && ok[kb - d]) q = kb - d; else if (kb + d < nb && ok[kb + d]) q = kb + d; }
        if (q >= 0) { c[2 * kb] = c[2 * q]; c[2 * kb + 1] = c[2 * q + 1]; r.copyWithin(kb * m, q * m, q * m + m); }
      }
      // dilate +-1 band (the neighbour's outline seen from this band's centre), then smooth, never inside the own outline
      const rd = Float64Array.from(r);
      for (let kb = 0; kb < nb; kb++) for (let j = 0; j < m; j++) {
        const th = (TAU * j) / m, ux = Math.sin(th), uz = Math.cos(th);
        for (const q of [kb - 1, kb + 1]) {
          if (q < 0 || q >= nb) continue;
          const px = c[2 * q] + ux * r[q * m + j] - c[2 * kb], pz = c[2 * q + 1] + uz * r[q * m + j] - c[2 * kb + 1];
          rd[kb * m + j] = Math.max(rd[kb * m + j], px * ux + pz * uz);
        }
      }
      for (let p = 0; p < 2; p++) for (let kb = 1; kb < nb - 1; kb++) for (let j = 0; j < m; j++) {
        const v = 0.25 * rd[(kb - 1) * m + j] + 0.5 * rd[kb * m + j] + 0.25 * rd[(kb + 1) * m + j];
        rd[kb * m + j] = Math.max(v, r[kb * m + j]);
      }
      return { c, r: rd };
    }),
  };
}
