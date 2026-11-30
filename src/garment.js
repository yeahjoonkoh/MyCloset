// True-to-size T-shirt in the viewer (PLAN.md section 15, WP17): three.js side. The rest shape
// comes from garmentMesh.js (pure); here it becomes two SkinnedMeshes that share the body's
// skeleton (shell = the body's own vertices around neck / shoulders / upper arms / chest, tube = a
// generated grid of the lower torso down to the hem), a fabric material with clean edges
// (per-vertex edge distances -> alpha-to-coverage discard), an optional fit-map colouring, and a
// body patch that hides the skin under the shirt (with a margin near every edge).
// Recomputed only when the body solve or the size changes (dirty flag, at most once per frame).

import * as THREE from 'three';
import { prepareShape, prepareBodyFit, fitSizes, computeShirt } from './garmentMesh.js';
import { recommendSize } from './garmentFit.js';

/** Fit-map ramp (colour-blind friendly orange -> pale yellow -> blue) for fit index -2..+2. */
export const FIT_RAMP = ['#b2400b', '#f39c3d', '#efe3a1', '#7fb3d5', '#2a5788'];
const COVER_MARGIN_CM = 3;

const SHIRT_VERT_DECL = 'attribute vec4 gEdge;\nattribute float gFit;\nvarying vec4 vGEdge;\nvarying float vGFit;\n';
const SHIRT_FRAG_DECL = `varying vec4 vGEdge;
varying float vGFit;
uniform float gMapOn;
uniform vec3 gRamp[5];
uniform float gRib;
uniform float gStitch;
vec3 gFitColor(float f) {
  float t = clamp(f + 2.0, 0.0, 4.0);
  float i = min(floor(t), 3.0);
  float k = t - i;
  vec3 a = gRamp[0], b = gRamp[1];
  if (i > 2.5) { a = gRamp[3]; b = gRamp[4]; } else if (i > 1.5) { a = gRamp[2]; b = gRamp[3]; } else if (i > 0.5) { a = gRamp[1]; b = gRamp[2]; }
  return mix(a, b, k);
}
float gLine(float d, float at, float w) {
  float x = abs(d - at);
  float aa = fwidth(d) + 1e-4;
  return 1.0 - smoothstep(w, w + aa, x);
}
`;
const SHIRT_FRAG_APPLY = `
{
  // visible edges (neck, sleeve hems; .z = body hem distance, the tube ends in geometry) are
  // anti-aliased with alpha to coverage; the shell's hidden cut under the tube (.w) is a hard discard
  if (vGEdge.w < 0.0) discard;
  float gE = min(vGEdge.x, min(vGEdge.y, vGEdge.z));
  diffuseColor.a = clamp(0.5 + 0.25 * gE, 0.0, 1.0);
  vec3 base = gMapOn > 0.5 ? gFitColor(vGFit) : diffuseColor.rgb;
  // crew-neck rib band, its seam line, and the twin-needle stitching above the sleeve / body hems
  float rib = 1.0 - smoothstep(gRib - 0.05, gRib + 0.05, vGEdge.x);
  base *= 1.0 - 0.07 * rib;
  float st = max(gLine(vGEdge.x, gRib, 0.05), max(gLine(vGEdge.y, gStitch, 0.05), gLine(vGEdge.z, gStitch, 0.05)));
  st = max(st, max(gLine(vGEdge.y, gStitch + 0.6, 0.04), gLine(vGEdge.z, gStitch + 0.6, 0.04)));
  base *= 1.0 - 0.16 * st;
  if (!gl_FrontFacing) base *= 0.6; // inside of the shirt
  diffuseColor.rgb = base;
}
`;

const _c = new THREE.Color();
function rampUniform() {
  return { value: FIT_RAMP.map((h) => new THREE.Vector3(..._c.set(h).toArray())) };
}

export class Garment {
  /** @param {object} data  public/garments/<id>.json @param {import('./jiggle.js').Jiggle} jiggle */
  constructor(data, jiggle) {
    this.data = data;
    this.jiggle = jiggle;
    this.size = data.defaultSize ?? data.sizes[0].id; // the user's pick; never overridden by the recommendation
    this.on = true;
    this.mapOn = false;
    this.dirty = true;
    this.bodyDirty = true;
    this.per = new WeakMap();   // body mesh -> { S, shell, tube, ... }
    this.cur = null;
    this.result = null;         // last computeShirt() result
    this.fits = null;           // fitSizes() per size
    this.recommended = null;    // { size, reason }
    this.lastMs = null;
    this.stitched = false;      // WP20: the simulated shirt is shown instead of the shell
    this.coverOverride = null;  // WP20: body cover field of the stitched shirt
    this.lastBody = null;       // last refresh() input (the stitched shirt drapes on it)
    this.uniforms = {
      gMapOn: { value: 0 }, gRamp: rampUniform(),
      gRib: { value: data.shape.ribWidth }, gStitch: { value: data.shape.stitchFromEdge },
      gBands: { value: new THREE.Vector3() }, gZip: { value: 0 }, gZipCol: { value: new THREE.Color('#b9b6ae') },
      gPatch: { value: new THREE.Vector4() }, gPatchCol: { value: new THREE.Color() }, gPatchLine: { value: new THREE.Color() },
    };
    this._trims(data);
    this.cover = { gCoverOn: { value: 1 }, gCoverMargin: { value: COVER_MARGIN_CM } };
    this.material = this._material();
    this.depthMaterial = this._depthMaterial();
  }

  _material() {
    const col = new THREE.Color(this.data.color);
    const mat = new THREE.MeshPhysicalMaterial({
      color: col, roughness: 0.92, metalness: 0, side: THREE.DoubleSide, alphaTest: 0.5, alphaToCoverage: true,
      sheen: 0.5, sheenRoughness: 0.75, sheenColor: col.clone().lerp(new THREE.Color('#ffffff'), 0.35),
    });
    mat.onBeforeCompile = (sh) => {
      this.jiggle.patch(sh);
      Object.assign(sh.uniforms, this.uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${SHIRT_VERT_DECL}`)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGEdge = gEdge;\nvGFit = gFit;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${SHIRT_FRAG_DECL}`)
        .replace('#include <alphatest_fragment>', `${SHIRT_FRAG_APPLY}\n#include <alphatest_fragment>`);
    };
    mat.customProgramCacheKey = () => 'garment-shirt-v1';
    return mat;
  }

  _depthMaterial() {
    const mat = new THREE.MeshDepthMaterial();
    mat.onBeforeCompile = (sh) => {
      this.jiggle.patch(sh);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${SHIRT_VERT_DECL}`)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGEdge = gEdge;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec4 vGEdge;')
        .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (min(min(vGEdge.x, vGEdge.y), min(vGEdge.z, vGEdge.w)) < 0.0) discard;');
    };
    mat.customProgramCacheKey = () => 'garment-shirt-depth-v1';
    return mat;
  }

  /** Hide the body's skin where the shirt covers it (body material + its custom depth material). */
  _patchBody(mesh) {
    const cover = this.cover;
    const patch = (sh) => {
      Object.assign(sh.uniforms, cover);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float gCover;\nattribute vec3 gFold;\nvarying float vGCover;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGCover = gCover;\ntransformed += gFold;'); // gFold: armpit corrective (cloth/fold.js), rest space
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float gCoverOn;\nuniform float gCoverMargin;\nvarying float vGCover;')
        .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (gCoverOn > 0.5 && vGCover > gCoverMargin) discard;');
    };
    for (const mat of [mesh.material, mesh.customDepthMaterial].filter(Boolean)) {
      const prev = mat.onBeforeCompile;
      const key = mat.customProgramCacheKey?.() ?? '';
      mat.onBeforeCompile = (sh, r) => { prev?.call(mat, sh, r); patch(sh); };
      mat.customProgramCacheKey = () => `${key}+garment-cover-v2`;
      mat.needsUpdate = true;
    }
    const n = mesh.geometry.attributes.position.count;
    mesh.geometry.setAttribute('gCover', new THREE.BufferAttribute(new Float32Array(n).fill(-100), 1));
    mesh.geometry.setAttribute('gFold', new THREE.BufferAttribute(new Float32Array(3 * n), 3));
  }

  /** Prepare a body mesh (after Jiggle.attach, which adds jiggleW / jiggleArm) and show its shirt. */
  attach(mesh, body) {
    let p = this.per.get(mesh);
    if (!p) {
      const g = mesh.geometry;
      const S = prepareShape({
        index: g.index.array, basePos: g.attributes.position.array, skinIndex: g.attributes.skinIndex.array,
        skinWeight: g.attributes.skinWeight.array, boneNames: mesh.skeleton.bones.map((b) => b.name), landmarks: body.landmarks,
      });
      this._patchBody(mesh);
      const shell = this._shellMesh(mesh, S);
      const tube = this._tubeMesh(mesh);
      p = { S, shell, tube, mesh };
      this.per.set(mesh, p);
    }
    if (this.cur && this.cur !== p) for (const m of [this.cur.shell, this.cur.tube]) m.removeFromParent();
    this.cur = p;
    for (const m of [p.shell, p.tube]) if (m.parent !== mesh.parent) mesh.parent.add(m);
    this.bodyDirty = true;
    this.dirty = true;
    this._visibility();
  }

  _skinned(geo, mesh, name) {
    const m = new THREE.SkinnedMesh(geo, this.material);
    m.name = name;
    m.bind(mesh.skeleton, mesh.bindMatrix);
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    m.customDepthMaterial = this.depthMaterial;
    return m;
  }

  _shellMesh(mesh, S) {
    const g = mesh.geometry;
    const ids = [];
    for (let i = 0; i < S.n; i++) if (S.inSet[i]) ids.push(i);
    const map = new Int32Array(S.n).fill(-1);
    ids.forEach((i, k) => { map[i] = k; });
    const ns = ids.length;
    const geo = new THREE.BufferGeometry();
    const copy = (name, size, Type) => {
      const src = g.attributes[name]?.array;
      const a = new Type(size * ns);
      if (src) ids.forEach((i, k) => { for (let q = 0; q < size; q++) a[size * k + q] = src[size * i + q]; });
      return new THREE.BufferAttribute(a, size);
    };
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * ns), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(3 * ns), 3));
    geo.setAttribute('skinIndex', copy('skinIndex', 4, Uint16Array));
    geo.setAttribute('skinWeight', copy('skinWeight', 4, Float32Array));
    geo.setAttribute('jiggleW', copy('jiggleW', 4, Float32Array));
    geo.setAttribute('jiggleArm', copy('jiggleArm', 1, Float32Array));
    geo.setAttribute('gEdge', new THREE.BufferAttribute(new Float32Array(4 * ns), 4));
    geo.setAttribute('gFit', new THREE.BufferAttribute(new Float32Array(ns), 1));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(S.index.length), 1));
    const m = this._skinned(geo, mesh, 'ShirtShell');
    m.userData = { ids, map };
    return m;
  }

  _tubeMesh(mesh) {
    const geo = new THREE.BufferGeometry();
    for (const [name, size] of [['position', 3], ['normal', 3], ['gEdge', 4], ['gFit', 1], ['skinWeight', 4], ['jiggleW', 4], ['jiggleArm', 1]]) {
      geo.setAttribute(name, new THREE.BufferAttribute(new Float32Array(0), size));
    }
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint16Array(0), 4));
    return this._skinned(geo, mesh, 'ShirtTube');
  }

  _visibility() {
    if (!this.cur) return;
    this.cur.shell.visible = this.on && !this.stitched;
    this.cur.tube.visible = this.on && !this.stitched;
    this.cover.gCoverOn.value = this.on ? 1 : 0;
    this.uniforms.gMapOn.value = this.mapOn ? 1 : 0;
  }

  /**
   * Swap the garment (another product of the same pattern type, e.g. a cart item: other colour,
   * fit and size chart). The body caches stay; the fit, the recommendation and the shirt are
   * recomputed. The selected size is kept when the new chart has it.
   */
  setData(data, size) {
    this.data = data;
    const ids = data.sizes.map((x) => x.id);
    this.size = ids.includes(size) ? size : ids.includes(this.size) ? this.size : (data.defaultSize ?? ids[0]);
    this.uniforms.gRib.value = data.shape.ribWidth;
    this.uniforms.gStitch.value = data.shape.stitchFromEdge;
    this._trims(data);
    this.setColor(data.color);
    this.markBodyDirty();
  }

  /** Trim uniforms of the stitched cloth: rib bands, centre-front zip, the sleeve patch (wappen). */
  _trims(data) {
    const u = this.uniforms, rib = data.fabric?.rib?.width, w = data.trim?.wappen;
    u.gBands.value.set(rib?.cuff ?? 0, rib?.hem ?? 0, rib?.opening ? Math.max(1.6, rib.opening + 0.8) : 0);
    u.gZip.value = data.trim?.zip ? 1 : 0;
    if (w) {
      u.gPatch.value.set(0, -(w.belowCapTop ?? 9) - 0.5 * w.size[1], w.size[0], w.size[1]);
      u.gPatchCol.value.set(w.color); u.gPatchLine.value.set(w.border);
    } else u.gPatch.value.set(0, 0, 0, 0);
  }

  /** Fabric colour of every shirt material (shell + the stitched cloth via onColor listeners). */
  setColor(hex) {
    const col = new THREE.Color(hex);
    this.material.color.copy(col);
    this.material.sheenColor.copy(col.clone().lerp(new THREE.Color('#ffffff'), 0.35));
    for (const f of this.colorListeners ?? []) f(col);
  }

  onColor(f) { (this.colorListeners ??= []).push(f); }

  /** The body changed (solve): body hulls, all-size fit and the shirt are recomputed. */
  markBodyDirty() { this.bodyDirty = true; this.dirty = true; }

  setSize(id) {
    if (!this.data.sizes.some((s) => s.id === id)) throw new Error(`unknown size ${id}`);
    if (id !== this.size) { this.size = id; this.dirty = true; }
  }

  /** WP20: show the stitched shirt instead of the shell (the shell's fit numbers stay valid). */
  setStitched(on) { this.stitched = Boolean(on); this._writeCover(); this._visibility(); }

  /** WP20: the stitched shirt's body cover field (null = nothing hidden while it is sewn). */
  setCoverOverride(cover) { this.coverOverride = cover; this._writeCover(); }

  /**
   * Armpit corrective from the live simulation (cloth/fold.js): rest-space displacement d (cm, 3 per
   * entry of idx) of the body vertices idx; k = cm per model unit. null clears it (no simulation running).
   */
  setFold(idx, d = null, k = 1) {
    const at = this.cur?.mesh.geometry.attributes.gFold;
    if (!at) return;
    if (!idx) { if (this.folded) { at.array.fill(0); at.needsUpdate = true; this.folded = false; } return; }
    const a = at.array, s = 1 / k;
    for (let q = 0; q < idx.length; q++) { const o = 3 * idx[q]; a[o] = d[3 * q] * s; a[o + 1] = d[3 * q + 1] * s; a[o + 2] = d[3 * q + 2] * s; }
    at.needsUpdate = true;
    this.folded = true;
  }

  _writeCover() {
    if (!this.cur) return;
    const cv = this.cur.mesh.geometry.attributes.gCover;
    if (this.stitched) {
      if (this.coverOverride && this.coverOverride.length === cv.array.length) cv.array.set(this.coverOverride); else cv.array.fill(-100);
    } else if (this.result) cv.array.set(this.result.cover);
    cv.needsUpdate = true;
  }

  setOn(on) { this.on = Boolean(on); if (this.on) this.dirty = true; this._visibility(); }
  setMap(on) { this.mapOn = Boolean(on); this._visibility(); }

  /**
   * Recompute if needed. `body` = { rest, normals, heads, scale, solution } of the shown body.
   * Returns true when something was recomputed (the caller re-fits the arm hang to the dressed body).
   */
  refresh(body) {
    if (!this.cur || !this.dirty) return false;
    const t0 = performance.now();
    this.lastBody = body;
    const p = this.cur, g = p.mesh.geometry;
    const inp = {
      rest: body.rest, normals: body.normals, heads: body.heads, scale: body.scale, size: this.size, garment: this.data,
      skinIndex: g.attributes.skinIndex.array, skinWeight: g.attributes.skinWeight.array,
      jiggleW: g.attributes.jiggleW?.array, jiggleArm: g.attributes.jiggleArm?.array,
      bodyChestCm: body.solution.derived?.bust ?? body.solution.predicted.chest, bodyWaistCm: body.solution.predicted.waist,
      bodyArmLengthCm: body.solution.predicted.armLength,
    };
    if (this.bodyDirty || !p.fit) {
      p.fit = prepareBodyFit(p.S, inp);
      this.fits = fitSizes(p.S, p.fit, inp);
      this.recommended = recommendSize(this.data, Object.fromEntries(Object.entries(this.fits).map(([k, v]) => [k, v.regions])));
      this.bodyDirty = false;
    }
    this.dirty = false;
    if (!this.on) { this.result = null; this.lastMs = performance.now() - t0; return true; }
    const r = computeShirt(p.S, p.fit, inp);
    this.result = r;
    this._upload(p, r);
    this.lastMs = performance.now() - t0;
    return true;
  }

  _upload(p, r) {
    // shell: the body-vertex subset
    const sg = p.shell.geometry, { ids, map } = p.shell.userData;
    const P = sg.attributes.position.array, N = sg.attributes.normal.array, E = sg.attributes.gEdge.array, Fi = sg.attributes.gFit.array;
    ids.forEach((i, k) => {
      for (let q = 0; q < 3; q++) { P[3 * k + q] = r.pos[3 * i + q]; N[3 * k + q] = r.nrm[3 * i + q]; }
      for (let q = 0; q < 4; q++) E[4 * k + q] = r.edges[4 * i + q];
      Fi[k] = r.fit[i];
    });
    const I = sg.index.array;
    for (let t = 0; t < r.shellIndex.length; t++) I[t] = map[r.shellIndex[t]];
    sg.setDrawRange(0, r.shellIndex.length);
    for (const a of ['position', 'normal', 'gEdge', 'gFit']) sg.attributes[a].needsUpdate = true;
    sg.index.needsUpdate = true;
    // tube: generated grid (fixed topology, attributes rewritten)
    const tg = p.tube.geometry, t = r.tube;
    const set = (name, arr, size) => {
      const a = tg.attributes[name];
      if (a.array.length !== arr.length) tg.setAttribute(name, new THREE.BufferAttribute(arr.slice(), size));
      else { a.array.set(arr); a.needsUpdate = true; }
    };
    set('position', t.pos, 3); set('normal', t.nrm, 3); set('gEdge', t.edges, 4); set('gFit', t.fit, 1);
    set('skinIndex', t.skinIndex, 4); set('skinWeight', t.skinWeight, 4); set('jiggleW', t.jiggleW, 4); set('jiggleArm', t.jiggleArm, 1);
    if (!tg.index || tg.index.count !== t.index.length) tg.setIndex(new THREE.BufferAttribute(t.index, 1));
    // body skin hidden under the shirt (the stitched shirt has its own cover field)
    this._writeCover();
  }

  /** Body rest positions with the cloth substituted where covered (for the arm-hang fit), or null. */
  get dressedRest() { return this.on && this.result ? this.result.dressed : null; }

  /** QA / UI numbers: selected size, recommendation, per-size regions, geometry numbers. */
  report() {
    const r2 = (x) => Math.round(x * 10) / 10;
    const regions = (f) => Object.fromEntries(Object.entries(f ?? {}).map(([k, v]) => [k, { ease: r2(v.ease), verdict: v.verdict, garment: r2(v.garment), body: r2(v.body) }]));
    return {
      on: this.on, size: this.size, fitMap: this.mapOn, recommended: this.recommended,
      fit: regions(this.fits?.[this.size]?.regions),
      sizes: Object.fromEntries(Object.entries(this.fits ?? {}).map(([k, v]) => [k, Object.fromEntries(Object.entries(v.regions).map(([q, x]) => [q, r2(x.ease)]))])),
      geometry: this.result ? Object.fromEntries(Object.entries(this.result.numbers).map(([k, v]) => [k, r2(v)])) : null,
      recomputeMs: this.lastMs === null ? null : r2(this.lastMs),
    };
  }
}
