// Skin colour and the drawn undergarments (user requests 2026-12-01). Not cloth, not simulated: the
// undergarments are drawn on the body's own surface in its shader.
// - Skin: the body material's base colour, one of SKIN_TONES.
// - Undergarments, defined on the Basis body (rest positions before the morphs, so they move and
//   stretch with the skin like a close-fitting garment when the sliders change the body) and evaluated
//   per fragment (clean edges, not the mesh's vertex pattern): for the female body an underwired bra (two cups on
//   their wires round the breast fold, centre gore, underband, back wings with a hook closure, shoulder
//   straps; the cups are cut fuller as the breast grows) and briefs (waistband, leg openings along the
//   groin crease so the garment stays on the trunk, gusset and side seams); for the male body boxer briefs (woven
//   waistband, pouch and fly seams, side and centre-back seams, hemmed legs). Arms, hands and the head are masked
//   out by skin weight (in the A-pose the hands hang at trunk height). Shading details in PAINT.

import * as THREE from 'three';

export const SKIN_TONES = [
  { id: 'mannequin', label: 'Mannequin', color: null }, // the model's own grey
  { id: 'porcelain', label: 'Porcelain', color: '#f3dccb' },
  { id: 'light', label: 'Light', color: '#e8c3a4' },
  { id: 'medium', label: 'Medium', color: '#cf9f78' },
  { id: 'tan', label: 'Tan', color: '#a9744f' },
  { id: 'brown', label: 'Brown', color: '#7b4e33', underwear: 'light' },
  { id: 'deep', label: 'Deep', color: '#4e2f20', underwear: 'light' },
];

// Two colourways, so the garments read on every skin tone: charcoal on the lighter tones, a warm
// off-white on the two darkest (charcoal on deep brown skin is nearly invisible).
export const UNDERWEAR = {
  dark: {
    color: '#3b414c',       // fabric
    elastic: '#535a67',     // bands and bindings (female), leg hems
    waistband: '#c3c7ce',   // the male waistband
    thread: '#23272e',      // seams and stitching
  },
  light: { color: '#d6d0c7', elastic: '#ece7df', waistband: '#f3f0ea', thread: '#8d867b' },
};

const DECL_V = 'attribute vec4 uwRest;\nattribute float uwLeg;\nvarying vec4 vUwRest;\nvarying float vUwLeg;';
// uwA = (hips y, crotch y, half hip width, side-seam z); uwB = (underbust y, nipple y, nipple x, half chest width at the underbust)
// uwC = (waist y, shoulder y at the strap, male 0 / 1, on 0 / 1); uwD = (side-seam z at the chest, breast fold y,
// wire half width, nipple z); all in metres on the Basis body
const DECL_F = `
uniform vec3 uwColor; uniform vec3 uwElastic; uniform vec3 uwWaist; uniform vec3 uwThread;
uniform vec4 uwA; uniform vec4 uwB; uniform vec4 uwC; uniform vec4 uwD; uniform vec4 uwE; uniform vec4 uwF;
varying vec4 vUwRest; varying float vUwLeg;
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
    // briefs: waistband, leg openings along the groin crease (the garment stays on the trunk: the
    // front opening is where the skin starts to belong to the thigh), gusset seam, side seams
    float top = hipsY + 0.072;
    float side = hipsY + 0.034;                                    // where the leg opening meets the side seam
    float legF = crotchY - 0.030 + (side - crotchY + 0.030) * pow(smoothstep(0.020, 0.97 * hipHalf, a), 0.52);
    float legB = crotchY - 0.022 + (side - crotchY + 0.022) * pow(smoothstep(0.045, 0.97 * hipHalf, a), 2.4);
    float leg = mix(legB, legF, front);
    float dTop = top - p.y, dLeg = p.y - leg;
    // ... and not on the thigh: the front opening runs along the groin crease (fitted on this body) and
    // turns down into the gusset between the legs
    float crease = uwE.x + uwE.y * a + uwE.z * a * a + 0.004 - 0.10 * (1.0 - smoothstep(0.008, 0.040, a));
    dLeg = min(dLeg, mix(1.0, 0.8 * (p.y - crease), front * step(0.5, uwE.w)));
    dLeg = min(dLeg, p.y - (uwF.y - 0.003));                       // and never below the crotch itself: that is inner thigh
    float d = min(dTop, dLeg);
    if (d > depth) { depth = d; bind = dLeg < dTop ? 0.0060 : 0.012; }
    seam = max(seam, front * uwLine(p.y - (crotchY + 0.040 + 0.6 * a * a / 0.05), 0.0011) * step(a, 0.055));   // gusset
    seam = max(seam, uwLine(p.z - uwA.w, 0.0011) * step(0.7 * hipHalf, a) * step(side - 0.004, p.y));           // side seams
  }

  // ---- underwired bra (female): two cups on their wires, centre gore, underband and wings, straps
  float wire = 0.0;
  if (male < 0.5 && uwB.x > 0.0) {
    float ub = uwB.x, ny = uwB.y, nx = uwB.z;
    float zs = uwD.x, fold = uwD.y, R = uwD.z, zf = zs + 0.030;
    float bottom = fold - 0.016, Ry = ny - fold + 0.003;
    // the wire: lower half of an ellipse round the breast, from the gore to under the arm
    float ex = (a - nx) / R, ey = (p.y - ny) / Ry;
    float dWire = (1.0 - sqrt(ex * ex + ey * ey)) * min(R, Ry);
    float grow = uwF.x;                                           // 0 at the Basis breast .. 1 at the largest: a fuller cup
    float a0 = nx - R, y0 = ny + 0.002 + 0.030 * grow, a1 = nx + 0.016, y1 = ny + 0.070, sideTop = ny - 0.014;
    // neckline: from the top of the gore up to the strap, then down the side to the wing
    float topIn = y0 + (y1 - y0) * pow(clamp((a - a0) / (a1 - a0), 0.0, 1.0), 0.85 - 0.25 * grow);
    float backTop = bottom + 0.032;
    // ... (outside the strap the edge is a function of depth: there the surface turns to the side)
    float wingTop = backTop + (sideTop - backTop) * smoothstep(zs - 0.07, zs + 0.02, p.z);
    float rise = max(smoothstep(zf, uwD.w - 0.015, p.z), (1.0 - smoothstep(a1, a1 + 0.035, a)) * smoothstep(zf, zf + 0.02, p.z));
    float topC = a < a1 ? topIn : wingTop + (y1 - wingTop) * rise;
    float dLow = p.y < ny ? dWire : a - a0;
    float dTopC = 0.8 * (topC - p.y);
    float dCup = min(min(dLow, dTopC), p.z - zf);
    // band: under the wires in front, the wings round the back
    float wireLow = ny - Ry * sqrt(max(0.0, 1.0 - ex * ex));
    float frontTop = a < a0 ? y0 : min(max(fold + 0.004, wireLow + 0.004), a < nx ? y0 : sideTop);
    float bandTop = p.z > zf ? frontTop : wingTop;
    float dBand = min(bandTop - p.y, p.y - bottom);
    // straps: from the top of the cup / from the wing, over the shoulder
    float sx = 0.088, sy = uwC.y;
    float from = mix(backTop - 0.004, y1 - 0.010, front);
    float xs = mix(mix(0.072, a1, front), sx, clamp((p.y - from) / (sy - from), 0.0, 1.0));
    float dS = min(min(0.0062 - abs(a - xs), p.y - from), sy + 0.03 - p.y);
    float dB = max(dCup, dBand);
    float d = max(dB, dS);
    if (d > depth) {
      depth = d;
      if (dS > dB) { bind = 0.0; stitch = max(stitch, uwStitch(abs(a - xs) - 0.0045, p.y)); }
      else if (dCup >= dBand) bind = dTopC < dLow ? 0.0050 : 0.0;                 // neckline binding
      else bind = p.y - bottom < bandTop - p.y ? 0.011 : 0.0045;                  // underband elastic : wing top
    }
    float inB = step(0.0, dB), fr = step(zf, p.z);
    // the wire channel (with its two rows of stitching) and the cup seam
    wire = inB * fr * step(p.y, ny + 0.004) * uwLine(dWire - 0.001, 0.0058);
    stitch = max(stitch, inB * fr * step(p.y, ny + 0.004) * max(uwStitch(dWire - 0.0034, a + p.y), uwStitch(dWire + 0.0014, a + p.y)));
    seam = max(seam, step(0.006, dCup) * uwLine(p.y - (ny - 0.002 + 0.16 * (a - nx) + 1.6 * (a - nx) * (a - nx)), 0.0010));   // cup seam
    seam = max(seam, inB * fr * uwLine(a - a0, 0.0010) * step(p.y, y0) * step(fold, p.y));                                    // gore
    seam = max(seam, inB * (1.0 - front) * uwLine(a - 0.011, 0.0011));                                                        // hook-and-eye closure
    seam = max(seam, inB * uwLine(p.z - zs, 0.0011) * step(0.75 * uwB.w, a));                                                 // side seams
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
  fabric = mix(fabric, uwElastic * 1.04, wire);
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
      const arm = names.map((nm) => /^(Left|Right)(Arm|ForeArm|Hand)|^Head/.test(nm)); // (the head: a strap must not reach the ears)
      const thigh = names.map((nm) => /^(Left|Right)(UpLeg|Leg)/.test(nm));
      const legW = new Float32Array(n);
      const si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
      const rest = new Float32Array(4 * n);
      for (let i = 0; i < n; i++) {
        let aw = 0;
        for (let k = 0; k < 4; k++) { const bn = si.getComponent(i, k), wk = sw.getComponent(i, k); if (arm[bn]) aw += wk; if (thigh[bn]) legW[i] += wk; }
        rest[4 * i] = pos.getX(i); rest[4 * i + 1] = pos.getY(i); rest[4 * i + 2] = pos.getZ(i); rest[4 * i + 3] = 1 - aw;
      }
      g.setAttribute('uwRest', new THREE.BufferAttribute(rest, 4));
      g.setAttribute('uwLeg', new THREE.BufferAttribute(legW, 1));
      const H = body.landmarks.heightsCm, U = UNDERWEAR.dark, L = body.landmarks.points;
      const crotch = (body.sliders.find((x) => x.id === 'legLength')?.default ?? H.thigh + 2) / 100;
      // half widths and the side-seam depth on the Basis: widest torso vertex near a height
      const widest = (yCm) => { let bx = 0, bz = 0; for (let i = 0; i < n; i++) { if (rest[4 * i + 3] < 0.5 || Math.abs(rest[4 * i + 1] - yCm / 100) > 0.012) continue; const ax = Math.abs(rest[4 * i]); if (ax > bx) { bx = ax; bz = rest[4 * i + 2]; } } return [bx, bz]; };
      const [hipHalf, sideZ] = widest(H.hips);
      const female = Boolean(H.underbust);
      const [chestHalf, chestZ] = female ? widest(H.underbust) : [0, 0];
      // the breast fold: under the nipple, where the front surface is deepest between the mound and the
      // ribcage (the landmark in bodies.json is the tape height, 3 cm lower: wires drawn there hung
      // below the breast)
      let foldY = (body.landmarks.breastFoldHeightCm ?? H.underbust + 1.5) / 100;
      if (female) {
        const nxL = Math.abs(L.nipple[0]), nyL = L.nipple[1];
        let best = Infinity, by = foldY;
        for (let y = nyL - 0.02; y >= nyL - 0.10; y -= 0.005) {
          let z = -Infinity;
          for (let i = 0; i < n; i++) if (Math.abs(Math.abs(rest[4 * i]) - nxL) < 0.012 && Math.abs(rest[4 * i + 1] - y) < 0.006 && rest[4 * i + 2] > z) z = rest[4 * i + 2];
          if (!(z > -1)) continue;
          if (z < best - 0.0005) { best = z; by = y; } else if (z > best + 0.002) break;   // the first (highest) minimum
        }
        foldY = Math.max(by, foldY);
      }
      // shoulder height where the strap crosses it (highest torso vertex near x = 7.8 cm)
      let shoulderY = 0;
      for (let i = 0; i < n; i++) if (rest[4 * i + 3] > 0.5 && Math.abs(Math.abs(rest[4 * i]) - 0.088) < 0.01) shoulderY = Math.max(shoulderY, rest[4 * i + 1]);
      // the groin crease on the front: where the skin goes from trunk to thigh by weight; y = c0 + c1 a + c2 a^2
      const E = new THREE.Vector4(0, 0, 0, 0);
      {
        const M = [0, 0, 0, 0, 0], Rv = [0, 0, 0]; let cnt = 0;
        for (let i = 0; i < n; i++) {
          const ax = Math.abs(rest[4 * i]), y = rest[4 * i + 1];
          if (legW[i] < 0.35 || legW[i] > 0.65 || rest[4 * i + 2] < sideZ + 0.01 || ax < 0.03 || y > H.hips / 100 + 0.08 || y < crotch - 0.05) continue;
          let q = 1; for (let k = 0; k < 5; k++) { M[k] += q; if (k < 3) Rv[k] += q * y; q *= ax; }
          cnt++;
        }
        if (cnt >= 6) {
          // normal equations of the quadratic fit (3 x 3, Cramer)
          const [s0, s1, s2, s3, s4] = M, det = s0 * (s2 * s4 - s3 * s3) - s1 * (s1 * s4 - s3 * s2) + s2 * (s1 * s3 - s2 * s2);
          if (Math.abs(det) > 1e-14) {
            const c0 = (Rv[0] * (s2 * s4 - s3 * s3) - s1 * (Rv[1] * s4 - s3 * Rv[2]) + s2 * (Rv[1] * s3 - s2 * Rv[2])) / det;
            const c1 = (s0 * (Rv[1] * s4 - s3 * Rv[2]) - Rv[0] * (s1 * s4 - s3 * s2) + s2 * (s1 * Rv[2] - Rv[1] * s2)) / det;
            const c2 = (s0 * (s2 * Rv[2] - Rv[1] * s3) - s1 * (s1 * Rv[2] - Rv[1] * s2) + Rv[0] * (s1 * s3 - s2 * s2)) / det;
            E.set(c0, c1, c2, 1);
          }
        }
      }
      // the crotch itself: the lowest trunk skin on the centre line
      let crotchTrue = Infinity;
      for (let i = 0; i < n; i++) if (legW[i] < 0.5 && rest[4 * i + 3] > 0.5 && Math.abs(rest[4 * i]) < 0.012 && rest[4 * i + 1] > crotch - 0.08) crotchTrue = Math.min(crotchTrue, rest[4 * i + 1]);
      if (!Number.isFinite(crotchTrue)) crotchTrue = crotch;
      const uniforms = {
        uwColor: { value: new THREE.Color(U.color) }, uwElastic: { value: new THREE.Color(U.elastic) },
        uwWaist: { value: new THREE.Color(U.waistband) }, uwThread: { value: new THREE.Color(U.thread) },
        uwA: { value: new THREE.Vector4(H.hips / 100, crotch, hipHalf, sideZ) },
        uwB: { value: new THREE.Vector4(female ? H.underbust / 100 : 0, L.nipple[1], Math.abs(L.nipple[0]), chestHalf) },
        uwC: { value: new THREE.Vector4(H.waist / 100, shoulderY, female ? 0 : 1, 1) },
        uwE: { value: E },
        uwF: { value: new THREE.Vector4(0, crotchTrue, 0, 0) },
        uwD: { value: new THREE.Vector4(chestZ, foldY, female ? Math.min(0.08, Math.abs(L.nipple[0]) - 0.012) : 0, L.nipple[2]) },
      };
      const mat = mesh.material;
      const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey?.() ?? '';
      mat.onBeforeCompile = (sh, r) => {
        prev?.call(mat, sh, r);
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', `#include <common>\n${DECL_V}`)
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvUwRest = uwRest; vUwLeg = uwLeg;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>\n${DECL_F}`)
          .replace('#include <color_fragment>', `#include <color_fragment>\nfloat uwInside = 0.0;\n${PAINT}`)
          .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${ROUGH}`);
      };
      mat.customProgramCacheKey = () => `${key}+skin-v8`;
      mat.needsUpdate = true;
      p = { uniforms, mat, base: mat.color.clone() };
      this.per.set(mesh, p);
    }
    this.cur = p;
    this._apply();
  }

  setTone(id) { if (SKIN_TONES.some((t) => t.id === id)) { this.tone = id; this._apply(); } }
  /** Breast size for the cut of the cups: the solved breast_max influence (0 Basis .. 1 largest). */
  setBust(u) { this.bust = Math.min(1, Math.max(0, u || 0)); this._apply(); }
  setUnderwear(on) { this.underwear = Boolean(on); this._apply(); }

  _apply() {
    const p = this.cur;
    if (!p) return;
    const t = SKIN_TONES.find((x) => x.id === this.tone);
    if (t?.color) p.mat.color.set(t.color); else p.mat.color.copy(p.base);
    const U = UNDERWEAR[t?.underwear ?? 'dark'];
    p.uniforms.uwColor.value.set(U.color); p.uniforms.uwElastic.value.set(U.elastic);
    p.uniforms.uwWaist.value.set(U.waistband); p.uniforms.uwThread.value.set(U.thread);
    p.uniforms.uwC.value.w = this.underwear ? 1 : 0;
    p.uniforms.uwF.value.x = this.bust ?? 0;
  }
}
