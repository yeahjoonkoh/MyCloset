// The body's self-contact corrective on the page (2026-12-01): where the rig lets two parts of the
// body pass through each other (inner upper arm and flank, a raised thigh and the lower belly) the
// skin of both is moved to meet on the surface between them (cloth/fold.js). Runs for the body at all
// times, with or without a garment, in its own worker: the part fields of the body are rebuilt after
// every body change (debounced), and every displayed pose is answered with the displacements, which
// the body's vertex shader adds in rest space before skinning (attribute gFold).

import * as THREE from 'three';

const DEBOUNCE_MS = 300;
const _m = new THREE.Matrix4();

export class BodyFold {
  constructor() {
    this.worker = null;
    this.id = 0;          // body version sent to the worker
    this.ready = 0;       // body version the worker has built
    this.idx = null;
    this.mesh = null;
    this.inflight = false;
    this.timer = null;
    this.patched = new WeakSet();
    this.enabled = true;
    this.stats = { moved: 0, maxCm: 0 };
  }

  /** The body mesh being shown (call after the other shader patches: jiggle, skin). */
  attach(mesh) {
    if (!this.patched.has(mesh)) {
      const n = mesh.geometry.attributes.position.count;
      mesh.geometry.setAttribute('gFold', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
      for (const mat of [mesh.material, mesh.customDepthMaterial].filter(Boolean)) {
        const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey?.() ?? '';
        mat.onBeforeCompile = (sh, r) => {
          prev?.call(mat, sh, r);
          sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nattribute vec3 gFold;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += gFold;');
        };
        mat.customProgramCacheKey = () => `${key}+fold-v1`;
        mat.needsUpdate = true;
      }
      this.patched.add(mesh);
    }
    if (this.mesh && this.mesh !== mesh) this._clear();
    this.mesh = mesh;
  }

  /**
   * The body changed (sliders, sex): rebuild its part fields. rest / normals: morphed rest mesh
   * (model units), heads: joint heads by name (model units), scale: root scale, key: identifies the body shape.
   */
  setBody({ rest, normals, heads, scale, key = null }) {
    if (!this.mesh) return;
    if (key !== null && key === this.key && this.keyMesh === this.mesh) return; // the same body again (QA refresh): keep the fields
    this.key = key; this.keyMesh = this.mesh;
    this.id++;
    this._clear();
    clearTimeout(this.timer);
    const id = this.id;
    this.timer = setTimeout(() => {
      if (id !== this.id || !this.enabled) return;
      this._ensureWorker();
      const mesh = this.mesh, g = mesh.geometry, k = 100 * scale, n = rest.length / 3;
      const pos = new Float32Array(3 * n);
      for (let i = 0; i < 3 * n; i++) pos[i] = rest[i] * k;
      const names = mesh.skeleton.bones.map((b) => b.name);
      const hd = new Float32Array(3 * names.length);
      names.forEach((nm, i) => { const p = heads[nm] ?? [0, 0, 0]; for (let q = 0; q < 3; q++) hd[3 * i + q] = p[q] * k; });
      // torso, arms and thighs only (no head, no lower legs): from the knees to above the neck joint
      const lo = (heads.LeftLeg?.[1] ?? 0) * k - 4, hi = (heads.Neck?.[1] ?? 2) * k + 6;
      const I = g.index.array, tris = [];
      for (let t = 0; t < I.length; t += 3) {
        const yc = (pos[3 * I[t] + 1] + pos[3 * I[t + 1] + 1] + pos[3 * I[t + 2] + 1]) / 3;
        if (yc > lo && yc < hi) tris.push(I[t], I[t + 1], I[t + 2]);
      }
      this.k = k;
      this.worker.postMessage({ type: 'body', id, pos, nrm: Float32Array.from(normals), tris: Uint32Array.from(tris), names, heads: hd,
        skin: { index: Uint16Array.from(g.attributes.skinIndex.array), weight: Float32Array.from(g.attributes.skinWeight.array) } });
    }, DEBOUNCE_MS);
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    const at = this.mesh?.geometry.attributes.gFold;
    if (!on && at) { at.array.fill(0); at.needsUpdate = true; this.shown = false; this.stats.moved = 0; this.stats.maxCm = 0; }
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./bodyFold.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._message(e.data);
    this.worker.onerror = (e) => console.error(`body corrective: ${e.message}`);
  }

  _clear() {
    const at = this.mesh?.geometry.attributes.gFold;
    if (at && this.shown) { at.array.fill(0); at.needsUpdate = true; }
    this.shown = false;
    this.ready = 0; this.idx = null;
  }

  _message(m) {
    if (m.type === 'ready') { if (m.id === this.id) { this.ready = m.id; this.idx = m.idx; } return; }
    if (m.type === 'error') { console.error(`body corrective: ${m.message}`); return; }
    if (m.type !== 'fold') return;
    this.inflight = false;
    this.pool = m.B;
    if (!m.d || m.id !== this.id || !this.idx || !this.enabled) return;
    const at = this.mesh.geometry.attributes.gFold, a = at.array, s = 1 / this.k, idx = this.idx, d = m.d;
    let moved = 0, mx = 0;
    for (let q = 0; q < idx.length; q++) {
      const o = 3 * idx[q], x = d[3 * q], y = d[3 * q + 1], z = d[3 * q + 2];
      a[o] = x * s; a[o + 1] = y * s; a[o + 2] = z * s;
      if (x || y || z) { moved++; const l = Math.hypot(x, y, z); if (l > mx) mx = l; }
    }
    at.needsUpdate = true;
    this.shown = true;
    this.stats.moved = moved; this.stats.maxCm = mx;
  }

  /** Every displayed frame, after the body has its shown pose (matrixWorld up to date). */
  frame() {
    if (!this.worker || !this.enabled || this.ready !== this.id || this.inflight || !this.mesh) return;
    const body = this.mesh, sk = body.skeleton, nb = sk.bones.length, k = this.k;
    const B = this.pool && this.pool.length === 12 * nb ? this.pool : new Float32Array(12 * nb);
    this.pool = null;
    for (let i = 0; i < nb; i++) {
      _m.multiplyMatrices(body.bindMatrixInverse, sk.bones[i].matrixWorld).multiply(sk.boneInverses[i]).multiply(body.bindMatrix);
      const e = _m.elements, o = 12 * i;
      B[o] = e[0]; B[o + 1] = e[4]; B[o + 2] = e[8]; B[o + 3] = e[12] * k;
      B[o + 4] = e[1]; B[o + 5] = e[5]; B[o + 6] = e[9]; B[o + 7] = e[13] * k;
      B[o + 8] = e[2]; B[o + 9] = e[6]; B[o + 10] = e[10]; B[o + 11] = e[14] * k;
    }
    this.inflight = true;
    this.worker.postMessage({ type: 'pose', id: this.id, B }, [B.buffer]);
  }
}
