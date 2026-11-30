// Skin colour and the drawn undergarments (user requests 2026-12-01). Not cloth, not simulated: the
// undergarments are drawn on the body's own surface in its shader.
// - Skin: the body material's base colour, one of SKIN_TONES.
// - Undergarments, defined on the Basis body (rest positions before the morphs, so they move and
//   stretch with the skin like a close-fitting garment when the sliders change the body) and evaluated
//   per fragment (clean edges, not the mesh's vertex pattern): for the female body a bra (cups with a
//   plunge neckline, underband, back wings with a hook closure, shoulder straps) and briefs (waistband,
//   high-cut elastic leg openings, gusset and side seams); for the male body boxer briefs (woven
//   waistband, pouch and fly seams, side and centre-back seams, hemmed legs). Arms and hands are masked
//   out by skin weight (in the A-pose the hands hang at trunk height). Shading details in PAINT.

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
  color: '#3b414c',       // fabric
  elastic: '#535a67',     // bands and bindings (female), leg hems
  waistband: '#c3c7ce',   // the male waistband
  thread: '#23272e',      // seams and stitching
};

const DECL_V = 'attribute vec4 uwRest;\nvarying vec4 vUwRest;';
// uwA = (hips y, crotch y, half hip width, side-seam z); uwB = (underbust y, nipple y, nipple x, half chest width at the underbust)
// uwC = (waist y, shoulder y at the strap, male 0 / 1, on 0 / 1); all in metres on the Basis body
const DECL_F = `
uniform vec3 uwColor; uniform vec3 uwElastic; uniform vec3 uwWaist; uniform vec3 uwThread;
uniform vec4 uwA; uniform vec4 uwB; uniform vec4 uwC;
varying vec4 vUwRest;
float uwLine(float d, float w) { return 1.0 - smoothstep(0.5 * w, 0.5 * w + 0.0006, abs(d)); }
float uwHash(vec2 q) { return fract(sin(dot(q, vec2(127.1, 311.7))) * 43758.5453); }
// running stitch: dashes along s (m) on the line d = 0
float uwStitch(float d, float s) { return uwLine(d, 0.0007) * step(0.35, fract(s / 0.0032)); }
`;
// The garments are drawn from signed "depths" (m, > 0 inside the garment, measured to its nearest
// edge), so every edge gets the same treatment: fabric inside, an elastic binding along the edge with
// a row of stitching, a faint lip of light on the edge and a soft contact shadow on the skin just
// outside it (what makes a real garment read as lying ON the skin; flat colour reads as body paint).
const PAINT = `
{
  vec3 p = vUwRest.xyz;
  float a = abs(p.x), front = smoothstep(-0.012, 0.012, p.z - uwA.w), male = uwC.z;
  float depth = -1.0;      // > 0 inside a garment
  float bind = 0.0;        // width of the elastic binding along the nearest edge
  float seam = 0.0, stitch = 0.0, waist = 0.0;

  // ---- lower garment
  float hipsY = uwA.x, crotchY = uwA.y, hipHalf = uwA.z;
  if (male > 0.5) {
    // boxer briefs: waistband, legs to mid thigh, pouch seams, side seams, centre back seam
    float top = hipsY + 0.105, bottom = crotchY - 0.085;
    float d = min(top - p.y, p.y - bottom);
    if (d > depth) { depth = d; bind = 0.0; }
    float wb = top - 0.034;                                        // lower edge of the waistband
    waist = step(wb, p.y) * step(0.0, d);
    stitch = max(stitch, uwStitch(p.y - (wb - 0.0025), a + p.z));  // waistband attachment
    stitch = max(stitch, uwStitch(p.y - (bottom + 0.016), a + p.z)); // leg hem (double row)
    stitch = max(stitch, uwStitch(p.y - (bottom + 0.012), a + p.z));
    float t = clamp((p.y - crotchY) / (wb - crotchY), 0.0, 1.0);
    float pouch = 0.012 + 0.058 * sqrt(t);                        // the two curved pouch seams
    seam = max(seam, front * uwLine(a - pouch, 0.0012) * step(crotchY - 0.01, p.y) * step(p.y, wb));
    seam = max(seam, front * uwLine(a, 0.0012) * step(crotchY - 0.01, p.y) * step(p.y, wb) * step(a, 0.004)); // fly
    seam = max(seam, (1.0 - front) * uwLine(a, 0.0012) * step(p.y, wb));                                       // centre back
    seam = max(seam, uwLine(p.z - uwA.w, 0.0012) * step(0.6 * hipHalf, a) * step(p.y, wb));                    // side seams
  } else {
    // briefs: waistband, high-cut legs with elastic binding, gusset seam, side seams
    float top = hipsY + 0.072;
    float side = hipsY + 0.030;                                    // where the leg opening meets the side seam
    float legF = crotchY - 0.018 + (side - crotchY + 0.018) * pow(smoothstep(0.030, 0.97 * hipHalf, a), 0.80);
    float legB = crotchY - 0.022 + (side - crotchY + 0.022) * pow(smoothstep(0.045, 0.97 * hipHalf, a), 2.4);
    float leg = mix(legB, legF, front);
    float dTop = top - p.y, dLeg = p.y - leg;
    float d = min(dTop, dLeg);
    if (d > depth) { depth = d; bind = dLeg < dTop ? 0.0065 : 0.013; }
    seam = max(seam, front * uwLine(p.y - (crotchY + 0.040 + 0.6 * a * a / 0.05), 0.0011) * step(a, 0.055));   // gusset
    seam = max(seam, uwLine(p.z - uwA.w, 0.0011) * step(0.7 * hipHalf, a) * step(side - 0.004, p.y));           // side seams
  }

  // ---- bra (female): cups, underband, back wings, straps
  if (male < 0.5 && uwB.x > 0.0) {
    float ub = uwB.x, ny = uwB.y, nx = uwB.z, chestW = uwB.w;
    float bandTop = ub + 0.040, bottom = ub - 0.024;
    float gore = ny - 0.022, strapBase = ny + 0.062;
    float topF = a < nx ? gore + (strapBase - gore) * pow(a / nx, 1.5) : mix(strapBase, bandTop, smoothstep(nx, 0.86 * chestW, a));
    float top = mix(bandTop, topF, front);
    float dB = min(top - p.y, p.y - bottom);
    // strap: from the top of the cup (front) / the back wing over the shoulder
    float from = mix(bandTop - 0.004, strapBase - 0.012, front);
    float xs = mix(nx, 0.078, clamp((p.y - from) / (uwC.y - from), 0.0, 1.0));
    float dS = min(0.0075 - abs(a - xs), p.y - from);
    float d = max(dB, dS);
    if (d > depth) {
      depth = d;
      bind = dS > dB ? 0.0 : (p.y - bottom < top - p.y ? 0.016 : 0.006);   // underband : neckline binding
      if (dS > dB) stitch = max(stitch, uwStitch(abs(a - xs) - 0.0055, p.y));
    }
    float inBody = step(0.0, dB);
    seam = max(seam, inBody * front * uwLine(p.y - (ny - 0.004 + 0.10 * (a - nx)), 0.0011) * step(0.028, a) * step(a, 0.95 * chestW) * step(ub + 0.004, p.y)); // cup seam
    seam = max(seam, inBody * front * uwLine(a - 0.012, 0.0011) * step(p.y, gore + 0.004));                                                                   // centre gore
    seam = max(seam, inBody * (1.0 - front) * uwLine(a - 0.011, 0.0011));                                                                                      // hook-and-eye closure
    seam = max(seam, inBody * uwLine(p.z - uwA.w, 0.0011) * step(0.75 * chestW, a));                                                                            // side seams
  }

  float body = smoothstep(0.45, 0.55, vUwRest.w) * uwC.w;         // not on the arms / hands
  float inside = smoothstep(-0.0005, 0.0005, depth) * body;
  // fabric: base colour, a fine knit grain, elastic bindings with their row of stitching
  float grain = 0.94 + 0.10 * uwHash(floor(p.xy * 1400.0) + floor(p.z * 1400.0));
  vec3 fabric = uwColor * grain;
  if (bind > 0.0) {
    float onBind = 1.0 - smoothstep(bind - 0.0004, bind + 0.0004, depth);
    float rib = 0.90 + 0.14 * step(0.5, fract((a + p.z) / 0.0016));  // ribbed elastic
    fabric = mix(fabric, uwElastic * rib, onBind);
    stitch = max(stitch, uwStitch(depth - (bind - 0.0022), a + p.z + p.y));
  }
  if (waist > 0.5) {
    float rib = 0.93 + 0.09 * step(0.5, fract((a + p.z) / 0.0018));
    fabric = uwWaist * rib;
    fabric = mix(fabric, uwThread, 0.55 * (uwLine(p.y - (uwA.x + 0.105 - 0.009), 0.0022) + uwLine(p.y - (uwA.x + 0.105 - 0.025), 0.0022))); // two woven stripes
  }
  fabric = mix(fabric, uwThread, 0.75 * clamp(seam, 0.0, 1.0));
  fabric = mix(fabric, mix(uwThread, vec3(0.75), 0.35), 0.8 * clamp(stitch, 0.0, 1.0));
  fabric *= 1.0 + 0.22 * (1.0 - smoothstep(0.0, 0.0016, depth));    // light catching the edge
  // contact shadow on the skin just outside the edge
  float shadow = body * (1.0 - inside) * smoothstep(-0.0045, 0.0, depth);
  diffuseColor.rgb = mix(diffuseColor.rgb * (1.0 - 0.42 * shadow), fabric, inside);
  uwInside = inside;
}`;
// fabric is matt next to skin
const ROUGH = 'roughnessFactor = mix(roughnessFactor, 0.93, uwInside);';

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
      const H = body.landmarks.heightsCm, U = UNDERWEAR, L = body.landmarks.points;
      const crotch = (body.sliders.find((x) => x.id === 'legLength')?.default ?? H.thigh + 2) / 100;
      // half widths and the side-seam depth on the Basis: widest torso vertex near a height
      const widest = (yCm) => { let bx = 0, bz = 0; for (let i = 0; i < n; i++) { if (rest[4 * i + 3] < 0.5 || Math.abs(rest[4 * i + 1] - yCm / 100) > 0.012) continue; const ax = Math.abs(rest[4 * i]); if (ax > bx) { bx = ax; bz = rest[4 * i + 2]; } } return [bx, bz]; };
      const [hipHalf, sideZ] = widest(H.hips);
      const female = Boolean(H.underbust);
      const [chestHalf] = female ? widest(H.underbust) : [0];
      // shoulder height where the strap crosses it (highest torso vertex near x = 7.8 cm)
      let shoulderY = 0;
      for (let i = 0; i < n; i++) if (rest[4 * i + 3] > 0.5 && Math.abs(Math.abs(rest[4 * i]) - 0.078) < 0.01) shoulderY = Math.max(shoulderY, rest[4 * i + 1]);
      const uniforms = {
        uwColor: { value: new THREE.Color(U.color) }, uwElastic: { value: new THREE.Color(U.elastic) },
        uwWaist: { value: new THREE.Color(U.waistband) }, uwThread: { value: new THREE.Color(U.thread) },
        uwA: { value: new THREE.Vector4(H.hips / 100, crotch, hipHalf, sideZ) },
        uwB: { value: new THREE.Vector4(female ? H.underbust / 100 : 0, L.nipple[1], Math.abs(L.nipple[0]), chestHalf) },
        uwC: { value: new THREE.Vector4(H.waist / 100, shoulderY, female ? 0 : 1, 1) },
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
          .replace('#include <color_fragment>', `#include <color_fragment>\nfloat uwInside = 0.0;\n${PAINT}`)
          .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${ROUGH}`);
      };
      mat.customProgramCacheKey = () => `${key}+skin-v2`;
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
    p.uniforms.uwC.value.w = this.underwear ? 1 : 0;
  }
}
