// Sew-and-drape job (WP20): pattern -> placement -> sewing (seams pulled shut, no gravity) ->
// weld -> drape under gravity on the still body until it settles. Pure (runs in the worker and
// in node). Deterministic: a fixed schedule of fixed substeps; only `advance(n)` chunks it.

import { buildGarmentPattern } from '../patternMesh.js';
import { buildSdf, sdfAt } from './sdf.js';
import { placePattern } from './placement.js';
import { buildCloth, substep, weld, syncWelded, motion, CLOTH } from './solver.js';
import { makeSelfCollision } from './selfcollide.js';
import { edgeFields } from './fields.js';
import { garmentType } from '../pattern.js';

export const SCHEDULE = {
  fps: 60, substeps: 20,
  sewClose: 0.7,      // s: seam pairs pulled from their start distance to 0
  weldAt: 1.0,        // s: weld (shared positions)
  gravityRamp: 0.25,  // s after the weld
  maxTime: 4.0,       // s: hard stop
  minTime: 2.0,       // s: earliest settle check
  settleSpeed: 1.2,   // cm/s: max particle speed that counts as settled
  settleHold: 0.3,    // s the speed must stay below that
  sewDamping: 10, dropDamping: 2.5,
  sewFriction: 1,     // friction share while sewing: a tight hem stretches in place instead of sliding up
  sewGravity: 0.3,    // share of gravity while sewing (pieces hang while the seams close)
  staticAfter: 0.7,   // s after the weld: static (position) friction takes over, no more creeping
  holdRelease: 0.3,   // s over which the dressing hold fades after the weld
  holdStrength: 0.08, // share of the height error removed per substep
  relax: 200,         // quasi-static iterations after the placement
  maxSpeed: 250,      // cm/s velocity clamp (safety)
  // hood (hoodie only): pushed back and down like a hand putting it down, then released
  hoodPush: [0, -1050, -3500], // cm/s^2 at the top of the hood (scaled by the height up the hood)
  hoodPushUntil: 1.5, // s after the weld: released (then only gravity and the fabric)
  hoodExtraTime: 1.5, // s added to maxTime for a garment with a hood
  bottomExtraTime: 1.5, // s added to maxTime for a lower-body garment (the legs fall ~20 cm onto the feet and fold there)
  // a lower-body garment (WP25b): 20 substeps as a top (15 also settles every test case, 10 does not), with
  // (1) the isometric bending solved as XPBD constraints in the position pass (solver.js bendProject)
  // instead of an explicit force: in the folds of a trouser leg (and the stiff hem on the foot) the
  // bending pressure is held by the nearly inextensible edges; as an explicit force it gave every
  // substep a velocity kick (~6 cm/s on a still fold particle at 20 substeps) that the one stretch pass
  // only partly took back, a motion growing with bending stiffness x dt^2 (x4 stiffness at 40 substeps
  // behaved as x1 at 20), though the bending alone is stable (omega_max 378 /s, dt < 5.3 ms);
  // (2) cloth-on-cloth contact every substep: the leg tubes touch between the thighs and stack on the
  // feet, and a contact pushed apart only every other substep reads as a period-2 velocity of 10-60
  // cm/s on cloth that does not move (frame displacement < 0.01 cm/s), which never passes the settle check
  bottomSubsteps: 20,
  bottomSelfEvery: 1,
  bottomBendImplicit: true,
  // a bottom: the body's push-out at an edge midpoint is a contact with friction on both ends
  // (solver.js edgeFriction). A waistband stretched round the body touches it mostly at its edges'
  // midpoints (chords of a convex surface): with only particle contacts carrying friction ~10-15 % of
  // the band's particles held it, and an XXL band slid 15-50 cm down past the hip just after the
  // dressing hold was released (a 94 cm band 21 % stretched on the belly presses on the body with
  // ~2 pi T ~ 25-30 N, friction mu 0.45 holds ~12 N; it was dragged over a 124 cm hip by < 4 N of weight).
  bottomEdgeFriction: true,
};

export class Drape {
  /**
   * @param {object} garmentData  tshirt.json
   * @param {string} size
   * @param {object} body  clothBodyInput(): { pos, nrm, tris, B }
   * @param {{ h?: number, sdf?: object, cloth?: object }} opt
   */
  constructor(garmentData, size, body, opt = {}) {
    const t0 = now();
    this.size = size;
    this.G = buildGarmentPattern(garmentData, size, { h: opt.h ?? 2 });
    const t1 = now();
    this.sdf = opt.sdf ?? buildSdf(body.pos, body.nrm, body.tris, { cell: 0.5, band: 1.5 });
    const t2 = now();
    this.B = body.B;
    const pl = placePattern(this.G, this.B, this.sdf);
    this.placement = { inside: pl.inside, minD: pl.minD, maxGap: pl.maxGap };
    this.bottom = this.G.pattern.family === 'bottom';
    if (pl.info) this.placement.info = { Y0: pl.info.Y0, Y0raw: pl.info.Y0raw, waistY: pl.info.waistY, yHem: pl.info.yHem };
    // an elastic waistband gathers the panels' top edge (the casing) onto the relaxed elastic (patternPants.js)
    // (the gathers fade out down to the hip line, where the panel is as wide as the hip: solver.js waistGatherFade)
    const wbP = this.bottom ? this.G.pattern.params.waistband : null, gather = wbP?.elastic ? wbP.gather : 0;
    const gatherOpt = gather > 1 ? { waistGather: gather, waistGatherFade: Math.max(0, this.G.pattern.params.hipBelowWaist - wbP.width) } : {};
    this.cloth = buildCloth(this.G, pl.X, { ...fabricOptions(garmentData), ...gatherOpt, ...opt.cloth });
    if (this.bottom && Number.isFinite(this.B.floorY)) this.cloth.floorY = this.B.floorY; // trousers can reach the floor
    // a bottom: cloth-on-cloth contact resolved every substep (the leg tubes touch between the thighs and
    // stack on the feet: a contact pushed apart only every other substep leaves a period-2 velocity there)
    this.self = this.bottom ? makeSelfCollision(this.cloth, this.G, { every: SCHEDULE.bottomSelfEvery }) : makeSelfCollision(this.cloth, this.G);
    // dressing aid: the lower body pieces are held at their placed height (y only) while the
    // seams close, like pulling a shirt down while putting it on; released after the weld
    this.hold = makeHold(this.G, this.cloth);
    this.hoodPush = makeHoodPush(this.G, this.cloth);
    this.substeps = this.bottom ? SCHEDULE.bottomSubsteps : SCHEDULE.substeps;
    this.maxTime = SCHEDULE.maxTime + (this.hoodPush ? SCHEDULE.hoodExtraTime : 0) + (this.bottom ? SCHEDULE.bottomExtraTime : 0);
    // quasi-static relaxation of the placement distortion (no velocities, no seam pull)
    const relax = { dt: 1 / (SCHEDULE.fps * SCHEDULE.substeps), gravity: 0, damping: 0, seamFrac: 1, friction: 0, self: this.self, hold: this.hold.fn(1) };
    if (this.bottom) relax.bendImplicit = SCHEDULE.bottomBendImplicit;
    for (let k = 0; k < SCHEDULE.relax; k++) { substep(this.cloth, this.sdf, relax); this.cloth.v.fill(0); }
    const t3 = now();
    this.ms = { pattern: t1 - t0, sdf: t2 - t1, place: t3 - t2, sim: 0 };
    this.t = 0;
    this.frame = 0;
    this.calm = 0;
    this.done = false;
    this.weldGap = null;
    this.phase = 'sewing';
  }

  /** Advance by up to `frames` frames (each = this.substeps substeps: SCHEDULE.substeps, a bottom SCHEDULE.bottomSubsteps). */
  advance(frames = 1) {
    const S = SCHEDULE, dtF = 1 / S.fps, dt = dtF / this.substeps;
    const t0 = now();
    for (let f = 0; f < frames && !this.done; f++) {
      const t = this.t;
      if (!this.cloth.welded && t >= S.weldAt) { this.weldGap = weld(this.cloth); this.phase = 'draping'; }
      const welded = this.cloth.welded;
      const gr = welded ? 981 * Math.max(S.sewGravity, Math.min(1, (t - S.weldAt) / S.gravityRamp)) : 981 * S.sewGravity;
      const st = {
        dt, gravity: gr, damping: welded ? S.dropDamping : S.sewDamping,
        seamFrac: welded ? null : Math.max(0, 1 - t / S.sewClose),
        friction: this.cloth.P.friction * (welded ? 1 : S.sewFriction), self: this.self, maxSpeed: S.maxSpeed,
        posFriction: welded && t > S.weldAt + S.staticAfter ? this.cloth.P.friction : 0,
        hold: welded ? (t < S.weldAt + S.holdRelease ? this.hold.fn(1 - (t - S.weldAt) / S.holdRelease) : null) : this.hold.fn(1),
      };
      if (this.bottom) { st.bendImplicit = S.bottomBendImplicit; st.edgeFriction = S.bottomEdgeFriction; }
      if (this.hoodPush && t < S.weldAt + S.hoodPushUntil) { const h0 = st.hold, hp = this.hoodPush(dt); st.hold = h0 ? (cl) => { h0(cl); hp(cl); } : hp; }
      for (let k = 0; k < this.substeps; k++) substep(this.cloth, this.sdf, st);
      this.t += dtF;
      this.frame++;
      if (welded && this.t > S.minTime) {
        const { vmax } = motion(this.cloth);
        this.calm = vmax < S.settleSpeed ? this.calm + dtF : 0;
        if (this.calm >= S.settleHold) this.done = true;
      }
      if (this.t >= this.maxTime) this.done = true;
    }
    if (this.done) this.phase = 'settled';
    syncWelded(this.cloth);
    this.ms.sim += now() - t0;
    return this.done;
  }

  /** Progress 0..1 (by schedule time; the settle check may end it early). */
  get progress() { return this.done ? 1 : Math.min(0.99, this.t / this.maxTime); }

  /** Positions as Float32Array (cm). */
  positions(out = new Float32Array(3 * this.cloth.n)) {
    const x = this.cloth.x;
    for (let i = 0; i < out.length; i++) out[i] = x[i];
    return out;
  }

  /** Deepest particle inside the skin offset (cm, > 0 = inside the body surface itself). */
  penetration() {
    const x = this.cloth.x;
    let worst = -Infinity, count = 0;
    for (let i = 0; i < this.cloth.n; i++) {
      const d = sdfAt(this.sdf, x[3 * i], x[3 * i + 1], x[3 * i + 2]);
      worst = Math.max(worst, -d);
      if (d < 0) count++;
    }
    return { maxDepth: worst, inside: count };
  }
}

/**
 * Hood push (dressing aid, hoodie only): an extra acceleration back and down on the hood, growing
 * with the height up the hood (0 at the neck seam), applied as a position nudge per substep so the
 * solver turns it into velocity. Without it the hood, with no head inside, flops forward over the
 * face and its two panels crush into each other. null if the garment has no hood.
 */
function makeHoodPush(G, c) {
  const m = G.mesh, V = m.vertices, ids = [], lat = [];
  const H = G.pattern.params.hood?.height;
  if (!H) return null;
  for (let g = 0; g < m.vertexCount; g++) if (m.vertexKind[g] === 2 && V[2 * g + 1] > 0.5) { ids.push(g); lat.push(Math.min(1, V[2 * g + 1] / H)); }
  const idx = Int32Array.from(ids), k = Float64Array.from(lat), a = SCHEDULE.hoodPush;
  return (dt) => {
    const d2 = dt * dt;
    return (cl) => { for (let q = 0; q < idx.length; q++) { const i = cl.rep ? cl.rep[idx[q]] : idx[q]; if (cl.w[i] === 0) continue; const s = k[q] * d2; cl.x[3 * i] += a[0] * s; cl.x[3 * i + 1] += a[1] * s; cl.x[3 * i + 2] += a[2] * s; } };
  };
}

/**
 * Height hold (y of the placement): a top's body pieces below the chest line; a bottom's waistband
 * (the band of the waist edge, pattern.params.waistband.width), like holding trousers up by the
 * waistband while the seams are closed. Released after the weld (Drape.advance): afterwards only
 * gravity, the band's tension and friction keep a bottom up.
 */
function makeHold(G, c) {
  const m = G.mesh, V = m.vertices, ids = [];
  if (G.pattern.family === 'bottom') {
    const F = edgeFields(G), wb = G.pattern.params.waistband?.width ?? 3;
    for (let g = 0; g < m.vertexCount; g++) if (m.vertexKind[g] === 3 && F[4 * g + 2] < wb) ids.push(g);
  } else {
    const below = G.pattern.pieces.front.levels.chest - 4;
    for (let g = 0; g < m.vertexCount; g++) if (m.vertexKind[g] === 0 && V[2 * g + 1] < below) ids.push(g);
  }
  const idx = Int32Array.from(ids), y0 = Float64Array.from(ids, (g) => c.x[3 * g + 1]);
  const cache = new Map();
  return {
    fn(k) {
      const kk = Math.round(Math.max(0, k) * 20) / 20;
      if (kk <= 0) return null;
      if (!cache.has(kk)) cache.set(kk, (cl) => { const a = SCHEDULE.holdStrength * kk; for (let q = 0; q < idx.length; q++) { const i = idx[q]; if (cl.w[i] === 0) continue; cl.x[3 * i + 1] += a * (y0[q] - cl.x[3 * i + 1]); } });
      return cache.get(kk);
    },
  };
}

/**
 * Solver options from the garment's fabric (garment JSON "fabric"): areal density from g/m^2,
 * bending compliance divided by bendStiffness (a heavy fleece bends ~6x harder than the jersey),
 * skin offset = the fabric's thickness, rib bands (cuffs / waistband / hood opening) as the stiff
 * bands along the free edges. Nothing given = the jersey defaults (CLOTH).
 */
export function fabricOptions(data) {
  const f = data?.fabric ?? {}, o = {};
  if (f.gsm) o.density = f.gsm / 1e4;
  if (f.bendStiffness) { o.bend = CLOTH.bend / f.bendStiffness; o.seamBend = CLOTH.seamBend / f.bendStiffness; }
  if (f.bendingRigidity) { // gf*cm^2/cm (KES-FB2) -> dyn*cm: physical isometric bending
    o.bendRigidity = f.bendingRigidity * 980.665;
    o.bandRigidity = f.rib?.bendingRigidity ? f.rib.bendingRigidity / f.bendingRigidity : 1;
  }
  if (f.thickness) o.thickness = f.thickness;
  if (f.rib?.stretchCompliance) o.ribStretch = f.rib.stretchCompliance;
  if (f.selfFriction) o.selfFriction = f.selfFriction;
  if (data?.trim?.zip && f.zip?.halfWidth) { o.zipHalfWidth = f.zip.halfWidth; o.zipRigidity = f.zip.bendingRigidityFactor ?? 10; }
  if (f.rib?.width) { o.ribWidth = f.rib.width.opening ?? CLOTH.ribWidth; o.hemWidth = Math.max(f.rib.width.cuff ?? 0, f.rib.width.hem ?? 0) || CLOTH.hemWidth; }
  // a bottom: the waistband (slot 2, the top band of the panels) and the leg hems (slot 1) are separate
  // bands: the waistband is elastic when the pattern says so (rest length = the chart's relaxed waist),
  // the leg hems are plain turned-up hems unless the pattern has a rib hem (joggers: hemRib)
  if (data?.type && garmentType(data).family === 'bottom') {
    const wb = data.pattern?.waistband ?? {}, hr = data.pattern?.hemRib ?? null;
    o.waistWidth = wb.width ?? f.rib?.width?.waist ?? CLOTH.hemWidth;
    o.waistRib = wb.elastic !== false;
    o.limbHemWidth = hr?.width ?? CLOTH.hemWidth;
    o.limbRib = Boolean(hr);
  }
  return o;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
export { CLOTH };
