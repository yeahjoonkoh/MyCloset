// Mannequin: loads the per-sex skinned GLB (bodies.json -> model) and applies a solver result
// (morph influences, joint heads moved by the weighted keyJointDeltas, uniform root scale).
// No fallback body: load errors are thrown.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { prepareSkeleton, jointHeads, applyJoints } from './skeleton.js';

const GLB_MAGIC = 0x46546c67; // 'glTF' little-endian

/** Fetch a URL and return its bytes; throws unless it really is a binary glTF. */
async function fetchGlb(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buffer = await res.arrayBuffer();
  // The Vite dev server answers a missing public file with 200 + index.html, hence the magic check.
  if (buffer.byteLength < 12 || new DataView(buffer).getUint32(0, true) !== GLB_MAGIC) {
    throw new Error(`${url}: not a binary glTF file`);
  }
  return buffer;
}

/** Load any GLB (bytes checked) with GLTFLoader. */
export async function loadGlb(url) {
  const buffer = await fetchGlb(url);
  return new GLTFLoader().parseAsync(buffer, THREE.LoaderUtils.extractUrlBase(url));
}

const _v = new THREE.Vector3();

export class Mannequin {
  constructor() {
    this.root = new THREE.Group(); // uniform height scale is applied here
    this.root.name = 'MannequinRoot';
    this.sex = null;
    this.model = null;
    this.mesh = null;
    this._cache = new Map();       // sex -> loaded scene
    this._box = new THREE.Box3();
    this._statureDirty = true;
    this._statureCm = 0;
    this.skel = null;              // prepareSkeleton() of the shown body
    this.heads = null;             // current joint heads (model metres, scale 1)
    this.shaper = null;            // BraShape: reshapes the morphed rest positions
  }

  /** Load (or reuse) the GLB for `sex` and show it. Throws on any load / contract error. */
  async show(sex, url, morphNames, body) {
    let model = this._cache.get(sex);
    if (!model) {
      const gltf = await loadGlb(url);
      model = gltf.scene;
      let mesh = null;
      model.traverse((o) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
        if (o.name === 'Mannequin' || (!mesh && o.morphTargetDictionary)) mesh = o;
      });
      if (!mesh?.morphTargetDictionary) throw new Error(`${url}: no mesh with morph targets`);
      const missing = morphNames.filter((n) => !(n in mesh.morphTargetDictionary));
      if (missing.length) throw new Error(`${url}: missing morph targets ${missing.join(', ')}`);
      if (!mesh.isSkinnedMesh) throw new Error(`${url}: the body mesh is not skinned`);
      const skel = prepareSkeleton(body);
      const unknown = mesh.skeleton.bones.filter((b) => !skel.index.has(b.name)).map((b) => b.name);
      if (unknown.length) throw new Error(`${url}: joints not in bodies.json: ${unknown.join(', ')}`);
      mesh.frustumCulled = false; // clips move the limbs outside the rest-pose bounds
      model.userData.mesh = mesh;
      model.userData.skel = skel;
      this._cache.set(sex, model);
    }
    if (this.model) this.root.remove(this.model);
    this.sex = sex;
    this.model = model;
    this.mesh = model.userData.mesh;
    this.skel = model.userData.skel;
    this.root.add(model);
    this._statureDirty = true;
    this._restDirty = true;
    this._nrmDirty = true;
  }

  /**
   * Apply a solveBody() result: { scale, influences: { morphName: weight } }. Joint heads follow
   * the same influences (rest pose); bone positions and inverse bind matrices are rewritten.
   */
  apply(solution) {
    if (!this.mesh) return;
    const dict = this.mesh.morphTargetDictionary;
    const inf = this.mesh.morphTargetInfluences;
    for (const [name, w] of Object.entries(solution.influences)) {
      if (dict[name] !== undefined) inf[dict[name]] = w;
    }
    this.heads = jointHeads(this.skel, solution.influences);
    applyJoints(this.mesh, this.skel, this.heads);
    this.root.scale.setScalar(solution.scale);
    this._statureDirty = true;
    this._restDirty = true;
    this._nrmDirty = true;
  }

  /** The rest shape must be rebuilt (a shaper setting changed). */
  touch() { this._restDirty = true; this._nrmDirty = true; this._statureDirty = true; }

  /** Current morph influences by name (for QA). */
  get influences() {
    if (!this.mesh) return {};
    const { morphTargetDictionary: dict, morphTargetInfluences: inf } = this.mesh;
    return Object.fromEntries(Object.entries(dict).map(([n, i]) => [n, inf[i]]));
  }

  /** Joint head of a bone (model metres, root scale 1), e.g. 'Hips'. */
  head(name) {
    const b = this.skel?.index.get(name);
    return b === undefined || !this.heads ? null : this.heads[b];
  }

  /**
   * Morphed rest-pose vertex positions (model metres, root scale 1, no skinning), Float32Array of
   * 3 per vertex; recomputed after apply(). Measurements are defined in this pose.
   */
  get restPositions() {
    if (this._restDirty !== false && this.mesh) {
      const geo = this.mesh.geometry;
      const base = geo.attributes.position;
      const n = base.count;
      if (!this._rest || this._rest.length !== 3 * n) this._rest = new Float32Array(3 * n);
      const out = this._rest;
      for (let i = 0; i < n; i++) {
        out[3 * i] = base.getX(i); out[3 * i + 1] = base.getY(i); out[3 * i + 2] = base.getZ(i);
      }
      const targets = geo.morphAttributes.position ?? [];
      const inf = this.mesh.morphTargetInfluences;
      for (let t = 0; t < targets.length; t++) {
        const w = inf[t];
        if (!w) continue;
        const a = targets[t];
        if (geo.morphTargetsRelative) {
          for (let i = 0; i < n; i++) {
            out[3 * i] += w * a.getX(i); out[3 * i + 1] += w * a.getY(i); out[3 * i + 2] += w * a.getZ(i);
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[3 * i] += w * (a.getX(i) - base.getX(i));
            out[3 * i + 1] += w * (a.getY(i) - base.getY(i));
            out[3 * i + 2] += w * (a.getZ(i) - base.getZ(i));
          }
        }
      }
      // a worn bra reshapes the breast (braShape.js): part of the rest shape for everything downstream
      this.shaper?.apply(this.mesh, this.influences, out);
      this._restDirty = false;
    }
    return this._rest;
  }

  /**
   * Morphed rest-pose vertex normals (unit, Float32Array of 3 per vertex): base normals + weighted
   * morph normal deltas, like restPositions (WP17: the shirt rests along them on the shoulders).
   */
  get restNormals() {
    if (this._nrmDirty !== false && this.mesh) {
      const geo = this.mesh.geometry;
      const base = geo.attributes.normal.array;
      if (!this._nrm || this._nrm.length !== base.length) this._nrm = new Float32Array(base.length);
      const out = this._nrm;
      out.set(base);
      const targets = geo.morphAttributes.normal ?? [];
      const inf = this.mesh.morphTargetInfluences;
      for (let t = 0; t < targets.length; t++) {
        const w = inf[t];
        if (!w) continue;
        const a = targets[t].array;
        if (geo.morphTargetsRelative) for (let i = 0; i < out.length; i++) out[i] += w * a[i];
        else for (let i = 0; i < out.length; i++) out[i] += w * (a[i] - base[i]);
      }
      for (let i = 0; i < out.length; i += 3) {
        const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
        out[i] /= l; out[i + 1] /= l; out[i + 2] /= l;
      }
      void this.restPositions;
      this.shaper?.applyNormals(this.mesh, out);
      this._nrmDirty = false;
    }
    return this._nrm;
  }

  /** Current joint heads by bone name (model metres, root scale 1). */
  get headsByName() {
    if (!this.skel || !this.heads) return null;
    return Object.fromEntries(this.skel.names.map((n, i) => [n, this.heads[i]]));
  }

  /**
   * Measured stature in cm in the REST pose (measurements are defined there): world bounding-box
   * height of the morphed vertices without skinning. With identity rest rotations and the inverse
   * binds rebuilt from the same heads, the skinned rest pose equals exactly these positions.
   */
  get statureCm() {
    if (this._statureDirty && this.mesh) {
      this.root.updateWorldMatrix(true, true);
      this._box.makeEmpty();
      const p = this.restPositions;
      for (let i = 0; i < p.length; i += 3) this._box.expandByPoint(_v.set(p[i], p[i + 1], p[i + 2]));
      this._box.applyMatrix4(this.mesh.matrixWorld);
      this._statureCm = (this._box.max.y - this._box.min.y) * 100;
      this._statureDirty = false;
    }
    return this._statureCm;
  }

  /** World-space rest-pose bounding box (metres), morph-aware. */
  get box() {
    void this.statureCm; // refresh
    return this._box;
  }
}
