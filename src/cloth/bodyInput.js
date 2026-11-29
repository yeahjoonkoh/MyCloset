// Body data for the cloth simulation (WP20), built on the main thread from what the shell shirt
// already computes (garmentMesh.js landmarks + torso band hulls), converted to real cm on the
// scaled body: k = 100 * scale (model units at root scale 1 -> cm). Pure arrays; transferable.

import { sizeLandmarks } from '../garmentMesh.js';
import { sizeSpec } from '../garmentFit.js';
import { NT } from '../garmentShape.js';

/**
 * @param {object} S   prepareShape() of the body mesh
 * @param {object} F   prepareBodyFit() of the current solve
 * @param {object} inp { rest, normals, scale, garment, size, heads? (joint heads by name, model units: elbow / wrist for long sleeves) }
 * Returns { pos, nrm (Float32 cm / unit), tris (Uint32, collision triangles), B (landmarks, cm) }.
 */
export function clothBodyInput(S, F, inp) {
  const { rest, normals, scale, garment, size } = inp;
  const k = 100 * scale;
  const L = sizeLandmarks(S, rest, F.B, { ...sizeSpec(garment, size), id: size });
  const n = S.n;
  const pos = new Float32Array(3 * n);
  for (let i = 0; i < 3 * n; i++) pos[i] = rest[i] * k;
  const nrm = Float32Array.from(normals);
  const H = L.hpsY * k, crotch = L.crotch * k;
  // collision triangles: torso, arms, upper legs and the neck (no head above the jaw line). A garment
  // with a hood also collides with the whole head: no cut (and no capped hole) near the hood, and a
  // swinging hood bounces off the head instead of passing through it
  const withHead = garment?.type === 'hoodie';
  const yLo = crotch - 30, yHi = withHead ? Infinity : H + 9;
  const idx = S.index, tris = [], cls = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const yc = (pos[3 * a + 1] + pos[3 * b + 1] + pos[3 * c + 1]) / 3;
    if (yc < yLo || yc > yHi) continue;
    if (!withHead && S.head[a] > 0.6 && S.head[b] > 0.6 && S.head[c] > 0.6 && yc > H) continue;
    tris.push(a, b, c);
    // binding class: 0 torso / legs / neck, 1 upper arm, 2 forearm / hand (the cloth must not follow a hand)
    const arm = (Math.max(S.aL[a], S.aR[a]) + Math.max(S.aL[b], S.aR[b]) + Math.max(S.aL[c], S.aR[c])) / 3;
    cls.push((S.fore[a] + S.fore[b] + S.fore[c]) / 3 > 0.4 ? 2 : arm > 0.5 ? 1 : 0);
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
  return {
    pos, nrm, tris: Uint32Array.from(tris), triClass: Uint8Array.from(cls),
    B: { H, apY: B.apY * k, zc: B.zc * k, zn: B.zn * k, neckA: L.neckA * k, crotch, neckY: B.neckY * k, hipsY: B.hipsY * k, arm,
      Th: { y0: Th.y0 * k, dh: Th.dh * k, nb: Th.nb, m: NT, r }, k },
  };
}
