// Node helper for the live-cloth tests (WP21): forward kinematics of a body's skeleton (identity
// rest rotations, world-aligned frames as in src/skeleton.js) -> skinning matrices in cm, one
// row-major 3x4 per bone in the mesh's skin-index order (the same layout the page sends).

/** Unit quaternion [x, y, z, w] from an axis (any length) and an angle (rad). */
export function quat(axis, angle) {
  const l = Math.hypot(...axis) || 1, s = Math.sin(angle / 2) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

function rot(q) {
  const [x, y, z, w] = q;
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
}

/**
 * @param {object} body  bodyLoader().body() result (heads by name in m at scale 1, boneNames, scale)
 * @param {object} skeleton  bodies.json skeleton ({ bones: [{ name, parent }] })
 * @returns {(rot: Record<string, number[]>, hipsOffsetCm?: number[], out?: Float64Array) => Float64Array}
 */
export function poser(body, skeleton) {
  const k = 100 * body.scale;
  const parent = new Map(skeleton.bones.map((b) => [b.name, b.parent]));
  const names = body.boneNames, nb = names.length;
  const index = new Map(names.map((n, i) => [n, i]));
  const head = names.map((n) => body.heads[n].map((v) => v * k));
  // parents first
  const order = [];
  const seen = new Set();
  const visit = (n) => { if (seen.has(n)) return; const p = parent.get(n); if (p && index.has(p)) visit(p); seen.add(n); order.push(index.get(n)); };
  names.forEach(visit);
  const par = names.map((n) => (parent.get(n) && index.has(parent.get(n)) ? index.get(parent.get(n)) : -1));
  const W = new Float64Array(12 * nb);
  return (rots = {}, hipsOffset = [0, 0, 0], out = new Float64Array(12 * nb)) => {
    for (const b of order) {
      const R = rot(rots[names[b]] ?? [0, 0, 0, 1]);
      const p = par[b], o = 12 * b;
      const lt = p < 0 ? [head[b][0] + hipsOffset[0], head[b][1] + hipsOffset[1], head[b][2] + hipsOffset[2]] : [head[b][0] - head[p][0], head[b][1] - head[p][1], head[b][2] - head[p][2]];
      if (p < 0) {
        for (let r = 0; r < 3; r++) { for (let c = 0; c < 3; c++) W[o + 4 * r + c] = R[3 * r + c]; W[o + 4 * r + 3] = lt[r]; }
      } else {
        const q = 12 * p;
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) W[o + 4 * r + c] = W[q + 4 * r] * R[c] + W[q + 4 * r + 1] * R[3 + c] + W[q + 4 * r + 2] * R[6 + c];
          W[o + 4 * r + 3] = W[q + 4 * r] * lt[0] + W[q + 4 * r + 1] * lt[1] + W[q + 4 * r + 2] * lt[2] + W[q + 4 * r + 3];
        }
      }
      // skin = world * translate(-head)
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) out[o + 4 * r + c] = W[o + 4 * r + c];
        out[o + 4 * r + 3] = W[o + 4 * r + 3] - (W[o + 4 * r] * head[b][0] + W[o + 4 * r + 1] * head[b][1] + W[o + 4 * r + 2] * head[b][2]);
      }
    }
    return out;
  };
}

/** Skin rest positions P (cm, 3 per vertex) with 4 weights per vertex and pose B into out. */
export function skinPositions(P, SI, SW, B, out = new Float64Array(P.length)) {
  for (let v = 0; v < P.length / 3; v++) {
    const x = P[3 * v], y = P[3 * v + 1], z = P[3 * v + 2];
    let a = 0, b = 0, c = 0;
    for (let k = 0; k < 4; k++) {
      const w = SW[4 * v + k];
      if (!(w > 0)) continue;
      const o = 12 * SI[4 * v + k];
      a += w * (B[o] * x + B[o + 1] * y + B[o + 2] * z + B[o + 3]);
      b += w * (B[o + 4] * x + B[o + 5] * y + B[o + 6] * z + B[o + 7]);
      c += w * (B[o + 8] * x + B[o + 9] * y + B[o + 10] * z + B[o + 11]);
    }
    out[3 * v] = a; out[3 * v + 1] = b; out[3 * v + 2] = c;
  }
  return out;
}
