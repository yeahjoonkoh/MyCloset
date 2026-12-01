// The breast in a wired bra (user request 2026-12-01). A bra is drawn on the body (skin.js); worn, it
// changes the breast's shape, and it changes how a larger breast grows: unsupported tissue hangs
// (the breast key lengthens downwards and outwards as it grows), in an underwired cup the same
// volume is carried: lifted off the fold, gathered towards the centre and moved into the upper pole.
// This is that reshaping as a displacement of the morphed rest positions: Mannequin.restPositions
// includes it (so cloth, collision and the body corrective all see the supported breast) and the
// body's vertex shader adds the same vectors (attribute gBra) with the matching normal change (gBraN).
// The measurement solver is not affected (it works on the key effects from bodies.json: the tape
// values stay those of the calibrated body).

import * as THREE from 'three';

export const BRA = {
  liftCm: [0.4, 3.4],     // lift of the lower pole and nipple: smallest .. largest breast
  centreCm: [0.2, 1.2],   // towards the centre line
  upperCm: [0.0, 0.5],    // forward fill of the upper pole (the lifted volume; 0.2 .. 1.5 pushed the breast out in front)
  lowerCm: [0.0, 0.3],    // the underside is taken in by the cup
  radiusCm: 5,            // nipple to fold on the Basis: the height scale of the profile
};

const mixr = (r, u) => r[0] + (r[1] - r[0]) * u;
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export class BraShape {
  constructor() {
    this.enabled = true;
    this.per = new WeakMap();
  }

  /** Prepare a body mesh (shader patch; call with the other body patches). */
  attach(mesh, body) {
    if (this.per.has(mesh)) return;
    const g = mesh.geometry, n = g.attributes.position.count, dict = mesh.morphTargetDictionary;
    const key = dict.breast_max !== undefined ? g.morphAttributes.position[dict.breast_max] : null;
    const p = { on: false, idx: null };
    this.per.set(mesh, p);
    if (!key || !g.morphTargetsRelative) return;
    // where the breast is: the size key's own displacement, normalised
    let mx = 0;
    const mag = new Float32Array(n);
    for (let i = 0; i < n; i++) { mag[i] = Math.hypot(key.getX(i), key.getY(i), key.getZ(i)); if (mag[i] > mx) mx = mag[i]; }
    const idx = [], w = [];
    for (let i = 0; i < n; i++) { const t = sstep(0.04, 0.55, mag[i] / mx); if (t > 0) { idx.push(i); w.push(t); } }
    p.idx = Int32Array.from(idx); p.w = Float32Array.from(w);
    // nipple vertex per side (nearest Basis vertex to the landmark and its mirror)
    const P = g.attributes.position, np = body.landmarks.points.nipple;
    p.nip = [1, -1].map((sx) => { let b = -1, bd = Infinity; for (const i of idx) { const d = Math.hypot(P.getX(i) - sx * Math.abs(np[0]), P.getY(i) - np[1], P.getZ(i) - np[2]); if (d < bd) { bd = d; b = i; } } return b; });
    // triangles touching the region, with vertices welded by Basis position (split UV / normal seams)
    const weld = new Map(), canon = new Int32Array(n);
    for (let i = 0; i < n; i++) { const k = `${Math.round(P.getX(i) * 1e5)},${Math.round(P.getY(i) * 1e5)},${Math.round(P.getZ(i) * 1e5)}`; const c = weld.get(k); if (c === undefined) { weld.set(k, i); canon[i] = i; } else canon[i] = c; }
    const inR = new Uint8Array(n); for (const i of idx) inR[i] = 1;
    const I = g.index.array, tris = [];
    for (let t = 0; t < I.length; t += 3) if (inR[I[t]] || inR[I[t + 1]] || inR[I[t + 2]]) tris.push(I[t], I[t + 1], I[t + 2]);
    p.tris = Uint32Array.from(tris); p.canon = canon;
    p.d = new Float32Array(3 * idx.length);
    p.n0 = new Float32Array(3 * n); p.n1 = new Float32Array(3 * n);
    g.setAttribute('gBra', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
    g.setAttribute('gBraN', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
    for (const mat of [mesh.material, mesh.customDepthMaterial].filter(Boolean)) {
      const prev = mat.onBeforeCompile, ck = mat.customProgramCacheKey?.() ?? '';
      mat.onBeforeCompile = (sh, r) => {
        prev?.call(mat, sh, r);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nattribute vec3 gBra;\nattribute vec3 gBraN;')
          .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal += gBraN;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += gBra;');
      };
      mat.customProgramCacheKey = () => `${ck}+bra-v1`;
      mat.needsUpdate = true;
    }
  }

  _normals(p, pos, out) {
    const T = p.tris, c = p.canon;
    for (let t = 0; t < T.length; t++) { const v = 3 * c[T[t]]; out[v] = 0; out[v + 1] = 0; out[v + 2] = 0; }
    for (let t = 0; t < T.length; t += 3) {
      const a = 3 * T[t], b = 3 * T[t + 1], d = 3 * T[t + 2];
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const vx = pos[d] - pos[a], vy = pos[d + 1] - pos[a + 1], vz = pos[d + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const q of [T[t], T[t + 1], T[t + 2]]) { const v = 3 * c[q]; out[v] += nx; out[v + 1] += ny; out[v + 2] += nz; }
    }
    for (let k = 0; k < p.idx.length; k++) {
      const v = 3 * c[p.idx[k]], l = Math.hypot(out[v], out[v + 1], out[v + 2]) || 1;
      out[v] /= l; out[v + 1] /= l; out[v + 2] /= l;
    }
  }

  /**
   * Add the supported shape to the morphed rest positions `out` (metres, 3 per vertex) of `mesh`
   * and write the shader attributes. influences: the solved morph weights by name.
   */
  apply(mesh, influences, out) {
    const p = this.per.get(mesh);
    if (!p?.idx) return;
    const g = mesh.geometry, A = g.attributes.gBra, AN = g.attributes.gBraN;
    const on = this.enabled;
    if (!on) {
      if (p.on) { A.array.fill(0); AN.array.fill(0); A.needsUpdate = true; AN.needsUpdate = true; p.on = false; }
      return;
    }
    const s = (influences.breast_max ?? 0) - (influences.breast_min ?? 0);       // -1 smallest, 0 Basis, 1 largest
    const u = s > 0 ? 0.35 + 0.65 * Math.min(1, s) : 0.35 * (1 + Math.max(-1, s));
    const lift = mixr(BRA.liftCm, u) / 100, cen = mixr(BRA.centreCm, u) / 100, up = mixr(BRA.upperCm, u) / 100, low = mixr(BRA.lowerCm, u) / 100;
    const R = BRA.radiusCm / 100, { idx, w, d, canon } = p;
    this._normals(p, out, p.n0);
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k], x = out[3 * i], side = x > 0 ? 0 : 1;
      const t = (out[3 * i + 1] - out[3 * p.nip[side] + 1]) / R;                 // -1 at the fold, 0 at the nipple
      const dy = lift * (1 - 0.4 * sstep(0, 1.2, t));
      const dz = up * sstep(-0.2, 0.5, t) * (1 - sstep(0.9, 1.7, t)) - low * sstep(-0.2, -0.9, t);
      d[3 * k] = -(x > 0 ? 1 : -1) * cen * w[k]; d[3 * k + 1] = dy * w[k]; d[3 * k + 2] = dz * w[k];
    }
    for (let k = 0; k < idx.length; k++) { const i = 3 * idx[k]; out[i] += d[3 * k]; out[i + 1] += d[3 * k + 1]; out[i + 2] += d[3 * k + 2]; }
    this._normals(p, out, p.n1);
    const a = A.array, an = AN.array;
    for (let k = 0; k < idx.length; k++) {
      const i = 3 * idx[k], c = 3 * canon[idx[k]];
      a[i] = d[3 * k]; a[i + 1] = d[3 * k + 1]; a[i + 2] = d[3 * k + 2];
      an[i] = p.n1[c] - p.n0[c]; an[i + 1] = p.n1[c + 1] - p.n0[c + 1]; an[i + 2] = p.n1[c + 2] - p.n0[c + 2];
    }
    A.needsUpdate = true; AN.needsUpdate = true; p.on = true;
    p.dn = an;
  }

  /** Add the normal change to morphed rest normals (unit, 3 per vertex) and renormalise those. */
  applyNormals(mesh, out) {
    const p = this.per.get(mesh);
    if (!p?.idx || !p.on) return;
    for (const v of p.idx) {
      const i = 3 * v;
      const x = out[i] + p.dn[i], y = out[i + 1] + p.dn[i + 1], z = out[i + 2] + p.dn[i + 2], l = Math.hypot(x, y, z) || 1;
      out[i] = x / l; out[i + 1] = y / l; out[i + 2] = z / l;
    }
  }
}
