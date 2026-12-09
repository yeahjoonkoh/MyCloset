// Skin-weight clusters for the live cloth (WP21). Pure typed arrays, no DOM.
// A pose is one row-major 3x4 matrix per bone (Float32/64Array, 12 per bone, real cm):
//   posed = R * rest + t, exactly the body's skinning matrix (bindMatrixInverse x bone.matrixWorld
//   x boneInverse x bindMatrix) with its translation scaled to cm.
// Body vertices (and cloth particles) with nearly the same skin weights share a cluster: the
// weights are remapped (fingers -> hand, feet -> shin, optional extra remaps), cut to the three
// largest and quantised to 1/16. Per substep every cluster gets its blended (linear blend
// skinning) matrix M, its inverse Mi and the previous substep's M / Mi (for surface velocities).

export const QUANT = 16;
const PAIRS = 4096; // pair clusters at most (ClusterSet.pair)

/** Inverse of a 3x4 affine matrix A (offset a) into B (offset b). Returns false if singular. */
export function invert34(A, a, B, b) {
  const m00 = A[a], m01 = A[a + 1], m02 = A[a + 2], m10 = A[a + 4], m11 = A[a + 5], m12 = A[a + 6], m20 = A[a + 8], m21 = A[a + 9], m22 = A[a + 10];
  const c00 = m11 * m22 - m12 * m21, c01 = m12 * m20 - m10 * m22, c02 = m10 * m21 - m11 * m20;
  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (!(Math.abs(det) > 1e-12)) return false;
  const id = 1 / det;
  const i00 = c00 * id, i01 = (m02 * m21 - m01 * m22) * id, i02 = (m01 * m12 - m02 * m11) * id;
  const i10 = c01 * id, i11 = (m00 * m22 - m02 * m20) * id, i12 = (m02 * m10 - m00 * m12) * id;
  const i20 = c02 * id, i21 = (m01 * m20 - m00 * m21) * id, i22 = (m00 * m11 - m01 * m10) * id;
  const tx = A[a + 3], ty = A[a + 7], tz = A[a + 11];
  B[b] = i00; B[b + 1] = i01; B[b + 2] = i02; B[b + 3] = -(i00 * tx + i01 * ty + i02 * tz);
  B[b + 4] = i10; B[b + 5] = i11; B[b + 6] = i12; B[b + 7] = -(i10 * tx + i11 * ty + i12 * tz);
  B[b + 8] = i20; B[b + 9] = i21; B[b + 10] = i22; B[b + 11] = -(i20 * tx + i21 * ty + i22 * tz);
  return true;
}

/** out[o..o+2] = M(offset m) * (x, y, z, 1). */
export function xform(M, m, x, y, z, out, o = 0) {
  out[o] = M[m] * x + M[m + 1] * y + M[m + 2] * z + M[m + 3];
  out[o + 1] = M[m + 4] * x + M[m + 5] * y + M[m + 6] * z + M[m + 7];
  out[o + 2] = M[m + 8] * x + M[m + 9] * y + M[m + 10] * z + M[m + 11];
}

/** Blend bone matrices of pose B with weights (idx[k], w[k]) into out (offset o). */
export function blend(B, idx, w, k0, count, out, o) {
  for (let q = 0; q < 12; q++) out[o + q] = 0;
  for (let k = k0; k < k0 + count; k++) {
    const wk = w[k];
    if (!(wk > 0)) continue;
    const b = 12 * idx[k];
    for (let q = 0; q < 12; q++) out[o + q] += wk * B[b + q];
  }
}

/**
 * Interpolation of two poses: rotation parts lerped and re-orthonormalised (Gram-Schmidt, so a large
 * jump, e.g. a seek blended over a few frames, does not shrink the limbs half way), translations lerped.
 */
export function lerpPose(A, B, t, out) {
  const s = 1 - t;
  for (let i = 0; i < out.length; i++) out[i] = s * A[i] + t * B[i];
  if (t === 0 || t === 1) return;
  for (let o = 0; o < out.length; o += 12) {
    // columns c0 = (o, o+4, o+8), c1 = (o+1, o+5, o+9), c2 = c0 x c1
    let l = Math.hypot(out[o], out[o + 4], out[o + 8]);
    if (!(l > 1e-9)) continue;
    out[o] /= l; out[o + 4] /= l; out[o + 8] /= l;
    const d = out[o] * out[o + 1] + out[o + 4] * out[o + 5] + out[o + 8] * out[o + 9];
    out[o + 1] -= d * out[o]; out[o + 5] -= d * out[o + 4]; out[o + 9] -= d * out[o + 8];
    l = Math.hypot(out[o + 1], out[o + 5], out[o + 9]) || 1;
    out[o + 1] /= l; out[o + 5] /= l; out[o + 9] /= l;
    out[o + 2] = out[o + 4] * out[o + 9] - out[o + 8] * out[o + 5];
    out[o + 6] = out[o + 8] * out[o + 1] - out[o] * out[o + 9];
    out[o + 10] = out[o] * out[o + 5] - out[o + 4] * out[o + 1];
  }
}

/** Identity pose for nb bones. */
export function identityPose(nb, out = new Float64Array(12 * nb)) {
  out.fill(0);
  for (let b = 0; b < nb; b++) { out[12 * b] = 1; out[12 * b + 5] = 1; out[12 * b + 10] = 1; }
  return out;
}

/**
 * Bone remap by name: finger bones -> their hand, foot / toe -> shin; `extra` maps names to names
 * (e.g. { LeftUpLeg: 'Hips' }) applied after that. Returns Int32Array bone -> target bone.
 * fingers: see below; feet: keep Foot / ToeBase as bones of their own.
 */
export function boneRemap(names, extra = {}, { fingers = false, feet = false } = {}) {
  const at = new Map(names.map((n, i) => [n, i]));
  return Int32Array.from(names, (n, i) => {
    let t = n;
    const hand = /^(Left|Right)Hand./.exec(n);
    // fingers: true keeps the finger bones; 'mitt' (collider.js): the thumb rides with the hand, the four
    // fingers are one block that bends at the knuckles (Middle1) and at the middle joints (Middle2)
    if (hand && fingers === 'mitt') { const f = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)(\d)$/.exec(n); t = !f || f[2] === 'Thumb' ? `${hand[1]}Hand` : `${f[1]}HandMiddle${f[3] === '1' ? 1 : 2}`; }
    else if (hand && !fingers) t = `${hand[1]}Hand`;
    else if (!feet && /^(Left|Right)(Foot|ToeBase)$/.test(n)) t = `${n.startsWith('Left') ? 'Left' : 'Right'}Leg`; // feet: true keeps the foot and toe bones (a bottom's collider: trouser hems lie on the feet)
    if (extra[t]) t = extra[t];
    return at.get(t) ?? i;
  });
}

export class ClusterSet {
  constructor() {
    this.map = new Map();
    this.list = []; // [b0, w0, b1, w1, b2, w2]
    this.count = 0;
  }

  /** Cluster of a skin weight vector (4 bones from idx / w at offset o), remapped and quantised. */
  add(idx, w, o, remap) {
    const acc = [];
    for (let k = o; k < o + 4; k++) {
      if (!(w[k] > 0)) continue;
      const b = remap[idx[k]];
      const e = acc.find((a) => a[0] === b);
      if (e) e[1] += w[k]; else acc.push([b, w[k]]);
    }
    acc.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const top = acc.slice(0, 3);
    const sum = top.reduce((s, a) => s + a[1], 0) || 1;
    let q = top.map((a) => [a[0], Math.round((QUANT * a[1]) / sum)]).filter((a) => a[1] > 0);
    if (!q.length) q = [[top[0]?.[0] ?? 0, QUANT]];
    const qs = q.reduce((s, a) => s + a[1], 0);
    q[0][1] += QUANT - qs; // exact sum
    q.sort((a, b) => a[0] - b[0]);
    const key = q.map((a) => `${a[0]}:${a[1]}`).join(',');
    let id = this.map.get(key);
    if (id === undefined) {
      id = this.count++;
      this.map.set(key, id);
      this.list.push(q);
    }
    return id;
  }

  /** Allocate the per-cluster arrays (call after the last add). */
  finalize() {
    const C = this.count;
    this.bi = new Int32Array(3 * C);
    this.bw = new Float64Array(3 * C);
    this.list.forEach((q, c) => q.forEach(([b, n], k) => { this.bi[3 * c + k] = b; this.bw[3 * c + k] = n / QUANT; }));
    // room for pair clusters (pair()): the mean of two clusters, made on demand
    const N = C + PAIRS;
    this.base = C;
    this.pa = new Int32Array(PAIRS); this.pb = new Int32Array(PAIRS);
    this.pairs = new Map();
    this.M = new Float64Array(12 * N);
    this.Mi = new Float64Array(12 * N);
    this.Mp = new Float64Array(12 * N);
    this.Mpi = new Float64Array(12 * N);
    return this;
  }

  /**
   * Cluster with the mean skin weights of clusters a and b (linear blend skinning is linear in the
   * weights, so its matrix is the mean of theirs). For points that lie between two clusters: the
   * weights are quantised, and where two bones that have turned far apart blend about half and
   * half, the inverse skinning of a point flips between the two neighbouring clusters (a 2-cycle,
   * rest positions ~3 cm apart). Returns -1 when the table is full.
   */
  pair(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    const key = a * 65536 + b;
    let id = this.pairs.get(key);
    if (id !== undefined) return id;
    const k = this.count - this.base;
    if (k >= PAIRS || a >= this.base || b >= this.base) return -1;
    id = this.count++;
    this.pa[k] = a; this.pb[k] = b;
    this.pairs.set(key, id);
    this._pair(k, this.M, this.Mi); this._pair(k, this.Mp, this.Mpi);
    return id;
  }

  _pair(k, M, Mi) {
    const o = 12 * (this.base + k), a = 12 * this.pa[k], b = 12 * this.pb[k];
    for (let q = 0; q < 12; q++) M[o + q] = 0.5 * (M[a + q] + M[b + q]);
    if (!invert34(M, o, Mi, o)) { for (let q = 0; q < 12; q++) Mi[o + q] = q % 5 === 0 ? 1 : 0; }
  }

  /** New pose: previous <- current, current <- blend(pose). reset: previous = current (no motion). */
  update(B, reset = false) {
    const { M, Mi, Mp, Mpi, bi, bw } = this;
    if (!reset) { Mp.set(M); Mpi.set(Mi); }
    for (let c = 0, o = 0; c < this.base; c++, o += 12) {
      blend(B, bi, bw, 3 * c, 3, M, o);
      if (!invert34(M, o, Mi, o)) { for (let q = 0; q < 12; q++) Mi[o + q] = q % 5 === 0 ? 1 : 0; }
    }
    for (let k = 0; k < this.count - this.base; k++) this._pair(k, M, Mi);
    if (reset) { Mp.set(M); Mpi.set(Mi); }
  }
}
