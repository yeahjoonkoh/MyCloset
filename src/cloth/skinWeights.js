// Skin and soft-motion weights of the cloth vertices (WP20 binding, WP21 shared by the renderer and
// the live simulation). Each cloth vertex takes the barycentric blend of its closest body
// triangle's skin weights (top 4 bones) and soft-motion weights. All members of a weld group take
// the weights of the group's representative, so a seam can never split when the bones move.

/**
 * @param {{ tri: Int32Array, bary: Float32Array }} bind  closest body triangle (start index into tris) per vertex
 * @param {ArrayLike<number>} tris  body collision triangles
 * @param {Int32Array} rep  weld representative per vertex
 * @param {{ SI, SW, JW?, JA?, names: string[] }} body  body skin index / weight (4 per vertex), soft-motion weights, bone names
 * @param {number} thighKeep  share of a thigh's weight kept on the thigh (rest -> Hips)
 */
export function clothSkin(bind, tris, rep, body, thighKeep = 1) {
  const n = rep.length;
  const SI = new Uint16Array(4 * n), SW = new Float32Array(4 * n), JW = new Float32Array(4 * n), JA = new Float32Array(n);
  const { SI: BSI, SW: BSW, JW: BJ, JA: BA, names } = body;
  const hips = Math.max(0, names.indexOf('Hips'));
  const thigh = new Set(names.map((nm, k) => (/UpLeg$/.test(nm) ? k : -1)).filter((k) => k >= 0));
  const acc = new Map();
  for (let i = 0; i < n; i++) {
    if (rep[i] !== i) continue;
    acc.clear();
    const t = bind.tri[i];
    for (let c = 0; c < 3; c++) {
      const v = tris[t + c], w = bind.bary[3 * i + c];
      for (let q = 0; q < 4; q++) {
        const b = BSI[4 * v + q], ww = BSW[4 * v + q] * w;
        if (!(ww > 0)) continue;
        if (thigh.has(b)) { acc.set(b, (acc.get(b) ?? 0) + thighKeep * ww); acc.set(hips, (acc.get(hips) ?? 0) + (1 - thighKeep) * ww); } else acc.set(b, (acc.get(b) ?? 0) + ww);
      }
      if (BJ) for (let q = 0; q < 4; q++) JW[4 * i + q] += w * BJ[4 * v + q];
      if (BA) JA[i] += w * BA[v];
    }
    const top = [...acc.entries()].filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
    const sum = top.reduce((s, e) => s + e[1], 0) || 1;
    for (let q = 0; q < 4; q++) { SI[4 * i + q] = top[q]?.[0] ?? 0; SW[4 * i + q] = top[q] ? top[q][1] / sum : 0; }
    if (!top.length) { SI[4 * i] = hips; SW[4 * i] = 1; }
  }
  for (let i = 0; i < n; i++) {
    const r = rep[i];
    if (r === i) continue;
    for (let q = 0; q < 4; q++) { SI[4 * i + q] = SI[4 * r + q]; SW[4 * i + q] = SW[4 * r + q]; JW[4 * i + q] = JW[4 * r + q]; }
    JA[i] = JA[r];
  }
  return { SI, SW, JW, JA };
}
