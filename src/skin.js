// Skin colour and the painted undergarment (user request 2026-12-01). Not cloth, not simulated: the
// undergarment is a colour drawn on the body's own surface in its shader.
// - Skin: the body material's base colour, one of SKIN_TONES.
// - Undergarment: regions defined on the Basis body (rest positions before the morphs, so the paint
//   moves and stretches with the skin like a tight garment when the sliders change the body):
//   trunks from `rise` above the hips line down to `leg` below the crotch (both sexes), and for the
//   female body a band top from below the underbust line to above the bust. Arms and hands are
//   masked out by skin weight (in the A-pose the hands hang at trunk height). The edges are evaluated
//   per fragment (smooth lines, not the mesh's vertex pattern).

import * as THREE from 'three';

export const SKIN_TONES = [
  { id: 'mannequin', label: 'Mannequin', color: null }, // the model's own grey
  { id: 'porcelain', label: 'Porcelain', color: '#f3dccb' },
  { id: 'light', label: 'Light', color: '#e8c3a4' },
  { id: 'medium', label: 'Medium', color: '#cf9f78' },
  { id: 'tan', label: 'Tan', color: '#a9744f' },
  { id: 'brown', label: 'Brown', color: '#7b4e33' },
  { id: 'deep', label: 'Deep', color: '#4e2f20' },
];

export const UNDERWEAR = {
  color: '#3f4550',
  riseM: 0.085,    // trunks: top this far above the hips line
  legM: 0.035,     // ... leg hem this far below the crotch
  topBelowM: 0.02, // band top: lower edge this far below the underbust line
  topAboveM: 0.075, // ... upper edge this far above the bust line
  edgeM: 0.0015,   // half-width of the edge blend
};

const DECL_V = 'attribute vec4 uwRest;\nvarying vec4 vUwRest;';
const DECL_F = 'uniform vec3 uwColor;\nuniform vec4 uwTrunks;\nuniform vec4 uwTop;\nuniform float uwOn;\nvarying vec4 vUwRest;';
// uwTrunks / uwTop = (lower y, upper y, edge, enabled); vUwRest = Basis position (m) + body mask
const PAINT = `
{
  float uwBand = smoothstep(uwTrunks.x - uwTrunks.z, uwTrunks.x + uwTrunks.z, vUwRest.y) * (1.0 - smoothstep(uwTrunks.y - uwTrunks.z, uwTrunks.y + uwTrunks.z, vUwRest.y)) * uwTrunks.w;
  uwBand = max(uwBand, smoothstep(uwTop.x - uwTop.z, uwTop.x + uwTop.z, vUwRest.y) * (1.0 - smoothstep(uwTop.y - uwTop.z, uwTop.y + uwTop.z, vUwRest.y)) * uwTop.w);
  diffuseColor.rgb = mix(diffuseColor.rgb, uwColor, uwOn * uwBand * smoothstep(0.45, 0.55, vUwRest.w));
}`;

export class Skin {
  constructor() {
    this.tone = 'mannequin';
    this.underwear = true;
    this.per = new WeakMap(); // mesh -> { uniforms, base colour }
    this.cur = null;
  }

  /** Prepare a body mesh (call after Jiggle.attach and Garment.attach: the shader patches chain). */
  attach(mesh, body) {
    let p = this.per.get(mesh);
    if (!p) {
      const g = mesh.geometry, pos = g.attributes.position, n = pos.count;
      const names = mesh.skeleton.bones.map((b) => b.name);
      const arm = names.map((nm) => /^(Left|Right)(Arm|ForeArm|Hand)/.test(nm));
      const si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
      const rest = new Float32Array(4 * n);
      for (let i = 0; i < n; i++) {
        let aw = 0;
        for (let k = 0; k < 4; k++) if (arm[si.getComponent(i, k)]) aw += sw.getComponent(i, k);
        rest[4 * i] = pos.getX(i); rest[4 * i + 1] = pos.getY(i); rest[4 * i + 2] = pos.getZ(i); rest[4 * i + 3] = 1 - aw;
      }
      g.setAttribute('uwRest', new THREE.BufferAttribute(rest, 4));
      const H = body.landmarks.heightsCm, U = UNDERWEAR;
      const crotch = (body.sliders.find((s) => s.id === 'legLength')?.default ?? H.thigh + 2) / 100;
      const uniforms = {
        uwColor: { value: new THREE.Color(U.color) },
        uwTrunks: { value: new THREE.Vector4(crotch - U.legM, H.hips / 100 + U.riseM, U.edgeM, 1) },
        uwTop: { value: new THREE.Vector4((H.underbust ?? 0) / 100 - U.topBelowM, H.chest / 100 + U.topAboveM, U.edgeM, H.underbust ? 1 : 0) },
        uwOn: { value: 1 },
      };
      const mat = mesh.material;
      const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey?.() ?? '';
      mat.onBeforeCompile = (sh, r) => {
        prev?.call(mat, sh, r);
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', `#include <common>\n${DECL_V}`)
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvUwRest = uwRest;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>\n${DECL_F}`)
          .replace('#include <color_fragment>', `#include <color_fragment>\n${PAINT}`);
      };
      mat.customProgramCacheKey = () => `${key}+skin-v1`;
      mat.needsUpdate = true;
      p = { uniforms, mat, base: mat.color.clone() };
      this.per.set(mesh, p);
    }
    this.cur = p;
    this._apply();
  }

  setTone(id) { if (SKIN_TONES.some((t) => t.id === id)) { this.tone = id; this._apply(); } }
  setUnderwear(on) { this.underwear = Boolean(on); this._apply(); }

  _apply() {
    const p = this.cur;
    if (!p) return;
    const t = SKIN_TONES.find((x) => x.id === this.tone);
    if (t?.color) p.mat.color.set(t.color); else p.mat.color.copy(p.base);
    p.uniforms.uwOn.value = this.underwear ? 1 : 0;
  }
}
