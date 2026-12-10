// Live cloth simulation while a clip plays (WP21). Pure (runs in the worker and in node).
// Starts from the settled rest drape (DrapeJob) and keeps stepping the same XPBD cloth with the
// body moving under it. Time: fixed frames of 1/fps s with `substeps` substeps, driven by pose
// messages { T (s, monotonic), bone matrices }; the bones are interpolated linearly between the
// last two poses at every substep. Collision: collider.js (animated body, moving surface friction).
// Damping is relative to the body ("carrier" = the particle's skin weights with the legs moved to
// the hips) plus a little absolute air drag, so the cloth is carried but loose parts lag and swing.
// Output: cloth positions in the body's REST space (inverse of each vertex's skin matrix at the
// simulated pose); the page skins them with the current bones, so the cloth stays on the body even
// though the simulation runs a frame behind the display.
// Robustness: teleport (re-skin the current local shape onto a new pose) on seek / jumps, bounded
// catch-up, sleep when settled on a still pose, watchdog with reset and fall back.

import { solveDistances, syncWelded, bendForces, wasmSubarray, forgetCompliance } from './solver.js';
import { edgeFields } from './fields.js';
import { FAR } from './collider.js';
import { ClusterSet, boneRemap, blend, invert34, xform, lerpPose, identityPose } from './clusters.js';
import { makeSelfCollision, makeLayerContact } from './selfcollide.js';

export const LIVE = {
  fps: 60, substeps: 12, ladder: [12, 10], budgetMs: 9, // ladder floor 10: at 8 / 6 substeps long sleeves tore in fast arm motion (dance -> arm raise: x2.8 / x5.4); a slow machine drops time (maxCatchUp) instead
  selfEvery: 3,         // substeps between self-collision passes
  triSelf: null, // a bottom: point-triangle cloth contact (selfcollide.js makeTriangleContact, { h, every }); off: ~1.3 ms a substep
  stretchIters: 1,      // Gauss-Seidel passes over the stretch constraints per substep
  maxCatchUp: 8,        // frames simulated per pose message at most
  maxBehind: 2,         // s the cloth's time may lag the body's before the pose is taken as a jump
  discoverEvery: 8,     // substeps between collider discoveries
  damping: 1.5,         // 1/s, relative to the body
  air: 0.15,            // 1/s, absolute
  dragCd: 0.5,          // quadratic air drag a = 0.5 rho_air Cd |v| v / (areal density), Cd averaged over orientations
  friction: 0.45, staticFriction: 0.45,
  bendScale: 0.5,       // bending compliance x this while moving: 12 single-pass substeps (the drape uses 20) left the
                        // fabric crinkly (paper-like 2 cm creases); jersey folds are rounder
  maxSkip: 3,           // most body-contact tests in a row a particle clear of the body may skip (0 = test every substep)
  midpoints: false,     // edge-midpoint collision samples on long sleeves (off: the collider's hand is solid blocks, COLLIDE.fingers 'mitt', nothing thin is left)
  midReach: 22,         // cm from the sleeve hem (on the pattern): edges nearer than this get a midpoint collision sample (the part of a long sleeve that can lie over the hand)
  thickness: 0.45,      // cm skin offset while moving (the rest drape uses 0.3): the 2 cm cloth triangles must clear a curved, skinned surface
  maxRelSpeed: 500,     // cm/s relative to the body
  teleportCm: 15,       // a bone moving more than this + jumpSpeed x the elapsed time between two poses = jump
  jumpSpeed: 600,       // cm/s: faster than any bone in the clips; slower pose messages are ordinary motion, not jumps
  blendFrames: 15,      // frames simulated through a pose jump (0.25 s)
  dressFrames: 30,      // frames from the rest pose to the first pose (start / recovery)       // a bone moving more than this between two poses = jump (seek, clip switch while paused)
  sleepSpeed: 0.8, sleepAfter: 0.8,
  // stretch: a run-away = more than stretchCount edges beyond `stretch` or one edge beyond `blowup`. In
  // ordinary motion single edges pinched in an armpit / elbow crease reach x4-5 and up to ~45 edges
  // pass x1.6 for a frame (tight sizes, dance); they recover by themselves and must not trip it
  wd: { grace: 20, stretch: 2, stretchCount: 60, blowup: 8, deepCm: 2.5, deepCount: 25, speed: 600, window: 8, maxTrips: 3 },
};
// a bottom (collider legs 'split'): defaults over LIVE (see the constructor)
// layers: the cloth contact between layers (selfcollide.js makeLayerContact, WP26g): particle pairs within `reach` cm
// (every `every` passes) give each particle the triangles near it; each pass pushes a particle to `h` cm on its side
// of them. The particles it moved get the body contact again (step): where a pleat closes in the front hip crease the
// layers on the skin were pushed under it by the cloth contact, the body contact pushed them back through the other
// layer, and the pleat turned inside out (the lip of WP26). h 0.8: at 0.4 the closing pleat still jammed through.
// LIVE { layers: null }: the old particle contact.
export const BOTTOM = { layers: { reach: 1.6, margin: 1.0, every: 4, h: 0.8 }, stretchIters: 2, stretchOrder: 'hem', bandPass: { cm: 12, iters: 3 }, smoothPose: true };
const HIST = 32; // poses kept (see LiveSim.H)
const LEGS = { LeftUpLeg: 'Hips', RightUpLeg: 'Hips', LeftLeg: 'Hips', RightLeg: 'Hips' };

export class LiveSim {
  /**
   * @param {object} job  finished DrapeJob (its cloth is reused)
   * @param {import('./collider.js').Collider} collider
   * @param {{ SI: Uint16Array, SW: Float32Array }} bind  render skin weights per cloth vertex (4 each)
   * @param {string[]} names  bone names
   * @param {{ u0?: Float32Array, G?: object }} opt  u0: the settled drape (default: the cloth's positions); G: pattern (own self-collision rate)
   */
  constructor(job, collider, bind, names, opt = {}) {
    this.P = { ...LIVE, ...opt, wd: { ...LIVE.wd, ...opt.wd } };
    const c = (this.c = job.D.cloth);
    if (opt.thickness === undefined) this.P.thickness = Math.max(LIVE.thickness, c.P.thickness + 0.15); // thick fabric: larger skin offset
    this.coll = collider;
    // a bottom: vertex-triangle cloth contact too (selfcollide.js makeTriangleContact: trouser folds at the hip
    // and behind the knee went through themselves and showed their inside)
    const bottom = collider.C?.legs === 'split';
    const tri = this.P.triSelf !== undefined ? this.P.triSelf : bottom ? LIVE.triSelf : null;
    const layers = bottom && this.P.G && !tri ? (this.P.layers !== undefined ? this.P.layers : BOTTOM.layers) : null;
    this.self = layers ? makeLayerContact(c, this.P.G, { every: this.P.selfEvery, ...layers }) : this.P.G ? makeSelfCollision(c, this.P.G, { every: this.P.selfEvery, tri }) : job.D.self;
    // ... run after the body contact, as the last position change of the substep: the body contact puts every
    // particle within `thickness` of the skin at that offset, so where two layers lie on the skin (a fold in
    // the hip crease, behind the knee, between the thighs) it pushed the outer one to the inner one's offset
    // and through it (thousands of new edge-face crossings per frame, undone and redone each substep). The
    // cloth contact after it puts the outer layer back on top; the next substep's body contact then meets
    // the layers in order.
    this.selfLast = this.P.selfLast === true || (Boolean(tri || layers) && this.P.selfLast !== false);
    this.foldEnd = bottom && this.P.foldEnd === true; // opt-in: measured no net gain (WP26c)
    // the scaled bending compliance lives next to the cloth's arrays (WebAssembly memory when homed)
    this.bendComp = c.bendCompLive && c.bendCompLive.length === c.bendComp.length ? c.bendCompLive : new Float64Array(c.bendComp.length);
    for (let i = 0; i < c.bendComp.length; i++) this.bendComp[i] = c.bendComp[i] * this.P.bendScale;
    this.SI = bind.SI; this.SW = bind.SW;
    const n = (this.n = c.n), nb = (this.nb = names.length);
    // preferred collider part per particle: sleeves their arm (+x = left; a long sleeve's forearm part
    // the forearm: nearer the elbow -> wrist segment than the shoulder -> elbow one at rest), body
    // pieces and the hood the torso
    const vk = this.P.G?.mesh.vertexKind, u0x = this.P.u0 ?? c.x, arms = this.P.arms;
    const segD = (p, a, b) => { const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
      const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2 || 1)));
      return Math.hypot(ap[0] - t * ab[0], ap[1] - t * ab[1], ap[2] - t * ab[2]); };
    const armPart = (i) => {
      const left = u0x[3 * i] > 0, A = arms?.[left ? 0 : 1];
      if (A?.elbow && A?.wrist) { const p = [u0x[3 * i], u0x[3 * i + 1], u0x[3 * i + 2]]; if (segD(p, A.elbow, A.wrist) < segD(p, A.J, A.elbow)) return left ? 5 : 6; }
      return left ? 1 : 2;
    };
    // the hood (worn down on the neck / upper back) collides with the torso part only (shoulders, neck,
    // head): the upper arms swinging up next to it must not pinch it between arm and torso and fling it
    // armhole-seam particles: weld groups with both sleeve and body vertices
    let junction = null;
    if (vk) {
      const has = new Uint8Array(n);
      for (let i = 0; i < n; i++) has[c.rep[i]] |= vk[i] === 1 ? 1 : vk[i] === 0 ? 2 : 0;
      const seam = [];
      for (let i = 0; i < n; i++) if (has[c.rep[i]] === 3 && c.rep[i] === i) seam.push(i);
      // the armpit crease band: within 3 cm (at rest) of the armhole seam
      junction = Uint8Array.from({ length: n }, (_, i) => {
        if (vk[i] === 2) return 0;
        for (const j of seam) if ((u0x[3 * i] - u0x[3 * j]) ** 2 + (u0x[3 * i + 1] - u0x[3 * j + 1]) ** 2 + (u0x[3 * i + 2] - u0x[3 * j + 2]) ** 2 < 9) return 1;
        return 0;
      });
    }
    // Edge-midpoint samples on the forearm part of a long sleeve: the collider tests them like
    // particles (indices n .. n + m) and their push-out goes to the edge's two particles. The thumb,
    // the fingers and the edge of the hand are thinner than the cloth's 2 cm triangles: they passed
    // between particles that were all outside them, and the cuff closed round the palm with the thumb
    // through the fabric and slid on over the hand (2026-12-04, hoodie M: sleeve end 12 cm past the wrist).
    // a bottom's leg panels (kind 3): below the crotch line of the pattern their own leg's thigh (3 / 4) or
    // shin (7 / 8: nearer the knee -> ankle segment than the hip -> knee one at rest; collider LEG_PARTS),
    // above it (pelvis, seat, waistband) the torso. The own part is searched first, wins the carry in a
    // pinch (the inseam between two thighs that press together: both layers are held between the thighs,
    // each carried by its own leg) and decides the carrier below.
    const G = this.P.G, legs = this.P.legs, split = collider.C?.legs === 'split';
    const legBone = names.map((nm) => /^(Left|Right)(UpLeg|Leg|Foot|ToeBase)$/.test(nm));
    const legPart = (i) => {
      const pc = G.pattern.pieces[G.mesh.pieceOrder[G.mesh.vertexPiece[i]]];
      if (!split || pc?.wrap?.around !== 'leg') return 0;
      // on the leg: below the crotch line, or bound mostly to the leg bones (the front of the thigh up to
      // the hip crease lies above the crotch line: carried by the torso, the rising thigh shoved it up
      // into the crease as a lip, the cloth's inside showing, in the run)
      let lw = 0;
      for (let q = 0; q < 4; q++) if (legBone[bind.SI[4 * i + q]]) lw += bind.SW[4 * i + q];
      if (!(G.mesh.vertices[2 * i + 1] < pc.levels.crotch) && !(lw > 0.5)) return 0;
      const s = pc.wrap.side === 'L' ? 0 : 1, Lg = legs?.[s];
      if (Lg?.hip && Lg?.knee && Lg?.ankle) { const p = [u0x[3 * i], u0x[3 * i + 1], u0x[3 * i + 2]]; if (segD(p, Lg.knee, Lg.ankle) < segD(p, Lg.hip, Lg.knee)) return 7 + s; }
      return 3 + s;
    };
    const pref = vk ? Int8Array.from({ length: n }, (_, i) => (vk[i] === 1 ? armPart(i) : vk[i] === 3 ? legPart(i) : 0)) : null;
    this.pref = pref;
    const mid = [], hemD = this.P.G ? edgeFields(this.P.G) : null; // (fields: [neckline, sleeve hem, body hem, seam] distance per vertex, cm)
    if (pref && this.P.midpoints) for (let e = 0; e < c.edges.length; e += 2) { const a = c.edges[e], b = c.edges[e + 1]; if (pref[a] >= 5 && pref[a] === pref[b] && c.w[a] + c.w[b] > 0 && (!hemD || Math.min(hemD[4 * a + 1], hemD[4 * b + 1]) < this.P.midReach)) mid.push(a, b); }
    const m = mid.length / 2, ne = n + m;
    this.mid = Int32Array.from(mid);
    if (m) { this.xe = new Float64Array(3 * ne); this.pe = new Float64Array(3 * ne); this.we = new Float64Array(ne); this.we.set(c.w.subarray(0, n)); this.we.fill(1, n); }
    const ext = (A, f) => { if (!A || !m) return A; const o = new A.constructor(ne); o.set(A); for (let j = 0; j < m; j++) o[n + j] = f(mid[2 * j]); return o; };
    collider.attach(ne, ext(pref, (a) => pref[a]), ext(vk ? Int8Array.from({ length: n }, (_, i) => (vk[i] === 2 ? 0 : -1)) : null, () => -1), ext(junction, () => 0));
    this.u0 = Float32Array.from(this.P.u0 ?? c.x); // the settled drape = local shape at the rest pose
    // the floor (a bottom: long trousers reach it; drape.js sets cloth.floorY): world y, the body's feet stand on it
    this.floorY = split && Number.isFinite(c.floorY) ? c.floorY : null;
    // a bottom: BOTTOM over LIVE (WP26d). Twill trousers hang ~100 cm of heavy (260 g/m^2) cloth from the
    // waistband; with one stretch pass per substep the hanging legs bounced on the band like a spring and
    // walked it down the hips. What holds the band up is friction, and friction is limited by the normal
    // push of the band's hoop tension on the hips; with the edges in pattern order the hanging legs' passes
    // came last and pulled the band slack again just before the body contact (measured: pelvis-frame top
    // edge -1.2 cm in 6 s walk, -3.6 cm in the run, back -6.4, 163/68 M; still going). Now:
    //   stretchOrder 'hem'  edges (and bending wings, hinges) solved from the leg hems up to the band, so the
    //                       band's own constraints are the last ones before the contact (also ~10 % faster:
    //                       neighbouring constraints neighbours in memory)
    //   bandPass {cm, iters} the edges within cm of the waist edge get iters more passes: the band's hoop
    //                       tension is converged when the contact and its friction see it
    //   stretchIters 2      passes over all edges (3: +1.3 ms/frame for -0.24 % leg p90 stretch)
    //   smoothPose          the body pose between recorded poses on a C1 curve (hermitePose): linear between
    //                       30 Hz keys put +-7-8 g spikes into the pelvis's acceleration, each a jolt of
    //                       the hanging legs on the band
    // With them: top edge +0.06 cm after 6 s walk, -0.09 cm after 6 s run.
    if (split) for (const [k, v] of Object.entries(BOTTOM)) if (opt[k] === undefined) this.P[k] = v;
    if (split && hemD && this.P.stretchOrder) {
      reorderEdges(c, hemD, this.P.stretchOrder);
      for (let i = 0; i < c.bendComp.length; i++) this.bendComp[i] = c.bendComp[i] * this.P.bendScale; // (re-ordered with the wing distances)
      forgetCompliance(this.bendComp);
    }
    // (opt bandPass { cm, iters }, with stretchOrder 'hem': the edges within cm of the waist edge, the tail of the
    // re-ordered list, get iters more passes just before the body contact)
    if (split && hemD && this.P.bandPass) {
      const E = c.edges, cm = this.P.bandPass.cm, near = (k) => Math.min(hemD[4 * E[2 * k] + 2], hemD[4 * E[2 * k + 1] + 2]) < cm;
      const sub = (k0, k1) => ({ E: wasmSubarray(E, 2 * k0, 2 * k1), R: wasmSubarray(c.edgeRest, k0, k1), C: c.edgeComp ? wasmSubarray(c.edgeComp, k0, k1) : null });
      const m0 = c.edgeRest.length;
      let range = null;
      if (this.P.stretchOrder === 'hem') { let k0 = m0; while (k0 > 0 && near(k0 - 1)) k0--; range = sub(k0, m0); }
      else if (this.P.stretchOrder === 'waist') { let k1 = 0; while (k1 < m0 && near(k1)) k1++; range = sub(0, k1); }
      else { const ks = []; for (let k = 0; k < m0; k++) if (near(k)) ks.push(k); range = { E: Int32Array.from(ks.flatMap((k) => [E[2 * k], E[2 * k + 1]])), R: Float64Array.from(ks, (k) => c.edgeRest[k]), C: c.edgeComp ? Float64Array.from(ks, (k) => c.edgeComp[k]) : null }; }
      this.band = { ...range, iters: this.P.bandPass.iters ?? 1 };
    }
    if (this.floorY !== null) this.floorPen = new Float64Array(n);
    this.car = new ClusterSet();
    // carrier: a top's (and a bottom's pelvis part) with the legs moved to the hips, so a hem over the
    // thighs is not dragged along by them; a trouser leg (below the crotch) is ON the leg: its own skin
    // weights (feet kept). With the hips as its carrier the damping pulled every trouser leg back towards
    // the pelvis's motion (1.5 / s x the leg's speed: up to ~500 cm/s^2 in the run), a force no real
    // trouser leg feels, and the shin had to push the cloth through it.
    const remap = boneRemap(names, LEGS), remapLeg = boneRemap(names, {}, { feet: true });
    this.carId = Int32Array.from({ length: n }, (_, i) => this.car.add(bind.SI, bind.SW, 4 * i, pref && pref[i] >= 3 && pref[i] !== 5 && pref[i] !== 6 ? remapLeg : remap));
    this.car.finalize();
    this.PA = new Float64Array(12 * nb); this.PB = new Float64Array(12 * nb); this.Pc = new Float64Array(12 * nb);
    this.TA = 0; this.TB = 0; this.T = 0;
    // pose history (time, pose) of the last HIST messages: the simulation may run several messages
    // behind the newest pose (after the dressing, a hitch, on a slow display), and every substep takes
    // the body pose of ITS OWN time. With only the last two poses, a frame that lay before them was
    // simulated on the older one, clamped: the body jumped ahead at the start of every frame and
    // stood still for the rest of it, which threw the cloth about (hem swing in the run 14 -> 36-60 cm
    // whenever the simulation was one message behind).
    this.H = []; this.Hpool = [];
    this.Jc = new Float64Array(27); this.Jp = new Float64Array(27); // soft-tissue slot offsets (cm): now, one substep ago
    this.started = false;
    this.p = new Float64Array(3 * n); this.vs = new Float64Array(3 * n);
    this.M = new Float64Array(24);
    this.grace = 0;
    this.substeps = this.P.substeps;
    this.adapt = true;
    this.frames = 0; this.calm = 0; this.asleep = false; this.resets = 0;
    this.trips = 0; this.tripTimes = []; this.failed = false; this.lastTrip = '';
    this.st = { ms: 0, msEma: 0, minD: 9, inside: 0, deep: 0, maxEdge: 1, maxRel: 0, steps: 0 };
    this.slow = 0; this.fast = 0;
    // QA: hem particles (in the Hips frame, relative to the settled drape) and the Hips bone
    this.hem = this.P.hem ?? null; this.hips = Math.max(0, names.indexOf('Hips'));
    this.hemMean = new Float64Array(3); this.hemMax = 0;
  }

  _hemStats() {
    const { hem, c, Pc, u0 } = this, x = c.x, o = 12 * this.hips, m = this.hemMean;
    m.fill(0); this.hemMax = 0;
    if (!hem?.length) return;
    for (let q = 0; q < hem.length; q++) {
      const i = 3 * hem[q], dx = x[i] - Pc[o + 3], dy = x[i + 1] - Pc[o + 7], dz = x[i + 2] - Pc[o + 11];
      const lx = Pc[o] * dx + Pc[o + 4] * dy + Pc[o + 8] * dz - u0[i], ly = Pc[o + 1] * dx + Pc[o + 5] * dy + Pc[o + 9] * dz - u0[i + 1], lz = Pc[o + 2] * dx + Pc[o + 6] * dy + Pc[o + 10] * dz - u0[i + 2];
      m[0] += lx; m[1] += ly; m[2] += lz;
      this.hemMax = Math.max(this.hemMax, Math.sqrt(lx * lx + ly * ly + lz * lz));
    }
    for (let k = 0; k < 3; k++) m[k] /= hem.length;
  }

  /** Local (rest space) positions of every vertex at the current pose into out (Float32 3n). */
  localize(out) {
    const { c, SI, SW, Pc, M } = this, x = c.x;
    for (let i = 0; i < this.n; i++) {
      blend(Pc, SI, SW, 4 * i, 4, M, 0);
      invert34(M, 0, M, 12);
      xform(M, 12, x[3 * i], x[3 * i + 1], x[3 * i + 2], out, 3 * i);
    }
    return out;
  }

  /** Local (rest space) position of vertex i at the current pose into out[0..2] (QA). */
  localizeOne(i, out) {
    const { c, SI, SW, Pc, M } = this, x = c.x;
    blend(Pc, SI, SW, 4 * i, 4, M, 0);
    invert34(M, 0, M, 12);
    xform(M, 12, x[3 * i], x[3 * i + 1], x[3 * i + 2], out, 0);
    return out;
  }

  /**
   * Put the cloth at the settled rest drape on the rest pose (where it is exact) and simulate a
   * short move to pose B (`frames` frames): start, recovery. The cloth is never placed onto a
   * pose it was not simulated into (placing tangles it in the armpits and between the legs).
   */
  _dress(B, frames) {
    this.resets++;
    const { c } = this;
    identityPose(this.nb, this.Pc);
    for (let i = 0; i < 3 * this.n; i++) c.x[i] = this.u0[i];
    c.p.set(c.x); c.v.fill(0);
    this.self.reset?.(); // (the triangle contact's side memory: the settled drape)
    this.car.update(this.Pc, true);
    this.coll.setPose(this.Pc, true);
    this._discover();
    this._blend(B, frames);
  }

  /** Simulate `frames` frames moving the body from the current pose to B (a jump: seek, switch while paused, tab woke up). */
  _blend(B, frames) {
    const dtF = 1 / this.P.fps;
    this.PA.set(this.Pc); this.PB.set(B);
    this.TA = 0; this.TB = frames * dtF; this.T = 0;
    this.blending = true;
    this.grace = frames + this.P.wd.grace;
    for (let f = 0; f < frames; f++) this._frame(dtF);
    this.blending = false;
    this.PA.set(B); this.Pc.set(B);
    this.calm = 0; this.asleep = false;
  }

  /**
   * New pose at time T (s). teleport (or a detected jump): the body jumped; the cloth is simulated
   * through a short blend from the old pose to the new one before time goes on. Returns the frames simulated.
   */
  pose(T, B, teleport = false, J = null) {
    this._Jin = J;
    const P = this.P, dtF = 1 / P.fps;
    if (!this.started || teleport || this._jump(B, T - this.TB)) {
      if (!this.started) this._dress(B, P.dressFrames); else { this.resets++; this._blend(B, P.blendFrames); }
      this.TA = this.TB = this.T = T;
      this.started = true;
      this._hist(T, B, true);
      return 0;
    }
    this.PA.set(this.PB); this.TA = this.TB;
    this.PB.set(B); this.TB = T;
    this._hist(T, B);
    if (this.asleep && this._still()) { this.T = T; return 0; }
    this.asleep = false;
    // Behind (the worker was busy: dressing, a slow frame, thick fabric, a slow machine). Never skip
    // time under the cloth (the body jumps: jolts) and never squeeze the body's motion into less
    // cloth time (2026-12-01, one night: after the ~0.3 s the dressing takes, 20 frames of the run
    // were swept in 3, the shirt was flung up to the chest and stayed there).
    // - up to maxCatchUp frames: all of them, at the normal step (the simulation is about twice as
    //   fast as real time, so the backlog is gone within a few messages);
    // - further behind: maxCatchUp frames per message, the cloth's time stays behind (see below);
    // - seconds behind (maxBehind): the body is taken to the new pose through the short blend used for seeks.
    // A machine that cannot keep up at all is handled on the page: the animation itself runs
    // slower (liveClient.js rate), so this stays the exception.
    const elapsed = T - this.T;
    let steps = 0;
    const t0 = now();
    if (elapsed <= P.maxCatchUp * dtF + 1e-9) {
      while (this.T + dtF <= T + 1e-9) { this._frame(dtF); steps++; }
    } else if (elapsed <= P.maxBehind) {
      // Further behind: as many frames as one message may take, at the normal step, and the cloth's
      // (Longer frames instead, up to 2 x, were also used until 2026-12-04: at 50 ms per frame they tripped
      // the watchdog in the run, and the re-dressed hoodie had the arm outside the sleeve.)
      // time stays behind the body's. The page plays the animation slower until the backlog is gone
      // (liveClient.js rate). Until 2026-12-04 the body was swept to the new pose through a short
      // blend here: several times faster than it really moved. On a loaded machine (35-50 ms per
      // frame) that put the forearm through the wall of a long sleeve, which then hung empty beside
      // the arm for good.
      for (let k = 0; k < P.maxCatchUp; k++) { this._frame(dtF); steps++; }
    } else {
      this.resets++;
      this._blend(B, 2 * P.blendFrames); // seconds behind (the tab was away): a jump, from the last simulated pose
      this.TA = this.TB = this.T = T;
      this._hist(T, B, true);
      return 0;
    }
    if (steps) this._account(now() - t0, steps);
    return steps;
  }

  /** Record pose B at time T (clear: forget the older ones, the body was moved there by a blend). */
  _hist(T, B, clear = false) {
    const H = this.H;
    if (clear) { this.Hpool.push(...H.map((h) => h.P)); H.length = 0; }
    while (H.length >= HIST) this.Hpool.push(H.shift().P);
    const P = this.Hpool.pop() ?? new Float64Array(B.length);
    P.set(B);
    const J = new Float64Array(27);
    if (this._Jin) J.set(this._Jin);
    H.push({ T, P, J });
  }

  /** Body pose at time t from the history (linear between the two recorded poses around t) into Pc. */
  _poseAt(t, out = this.Pc, jiggle = true) {
    const H = this.H;
    let k = H.length - 1;
    while (k > 0 && H[k - 1].T >= t) k--;
    const b = H[k], a = H[Math.max(0, k - 1)];
    const u = b.T > a.T ? Math.min(1, Math.max(0, (t - a.T) / (b.T - a.T))) : 1;
    const smooth = this.P.smoothPose && u > 0 && u < 1 && k >= 2;
    if (smooth) hermitePose(H[k - 2], a, b, u, out);
    else lerpPose(a.P, b.P, u, out);
    // (two recorded poses further apart than ~1.5 frames: a slow machine, the page feeding poses at 10 - 20 Hz, or
    // the first poses after the start. The matrices' translation columns were interpolated on their own, but they are
    // the joint's posed position minus the rotation applied to its rest position, ~100 cm from the origin: with the
    // rotation turned by the normalised lerp and the column lerped, a bone's joint left its parent by
    // (1 - cos(angle / 2)) x ~100 cm (163/68 at 50 ms per frame: the fingers 34 cm, the thigh 3 cm off the hip;
    // the hands drawn as long spikes in the contact sheets). Here each joint's posed position is interpolated (with the
    // same weights) and the translation follows from it and the interpolated rotation. At 60 poses a second (the
    // gap one frame) the rotations change little and the old interpolation is kept unchanged.)
    if (this.P.anchorJoints === true && u > 0 && u < 1 && b.T - a.T > 1.5 / this.P.fps && this.coll.heads) anchorJoints(out, this.coll.heads, smooth ? H[k - 2] : null, a, b, u);
    if (jiggle) for (let q = 0; q < 27; q++) this.Jc[q] = a.J[q] + u * (b.J[q] - a.J[q]); // soft-tissue offsets of that moment
  }

  /**
   * A jump (seek, clip switch while paused) moves bones further than real motion could in the time
   * between the two poses. Time-aware: when pose messages come further apart (a slow frame, a slow
   * machine) the bones have legitimately moved further; a fixed distance turned that into a 15-frame
   * blend, which made the next message later still (a spiral down to ~3 cloth updates per second).
   */
  _jump(B, dt) {
    if (!this.started) return false;
    let m = 0;
    // how far each collider bone's joint moved. (Until 2026-12-04 this compared the matrices' translation
    // columns: for a bone that only turns, that column changes by |rotation x the joint's rest position|,
    // 100+ cm from the origin, so an ordinary fast arm swing counted as a jump and the body was swept
    // through a 15-frame blend: the forearm went through the sleeve.)
    const cap = this.coll.cap, A = this.PB;
    for (const part of this.coll.parts) for (const b of part.bones) {
      const o = 12 * b, x = cap[7 * b], y = cap[7 * b + 1], z = cap[7 * b + 2];
      for (let r = 0; r < 12; r += 4) m = Math.max(m, Math.abs((B[o + r] - A[o + r]) * x + (B[o + r + 1] - A[o + r + 1]) * y + (B[o + r + 2] - A[o + r + 2]) * z + B[o + r + 3] - A[o + r + 3]));
    }
    return m > this.P.teleportCm + this.P.jumpSpeed * Math.max(0, dt);
  }

  /**
   * The body's self-contact corrective for the pose the collider is in (the end of the last frame),
   * handed to the collision: the belly pushed off a raised thigh is where the cloth must lie (fold.js,
   * collider.js setFold). Only the thigh pairs: in the armpit the two skins are moved INTO the body and
   * the cloth is already held on their interface.
   */
  _fold(Bend = null) {
    const F = this.P.fold;
    if (!F || !this.coll.B) return;
    if (!this.foldD) {
      const only = F.q.only, legs = [];
      for (let s = 0; s < F.idx.length; s++) if (only[s] >= 3) legs.push(s);
      this.foldLegs = Int32Array.from(legs);
      this.foldOut = new Float32Array(3 * F.idx.length);
      this.foldA = new Float32Array(3 * legs.length); this.foldB = new Float32Array(3 * legs.length); // last frame's, this frame's
      this.foldD = new Float32Array(F.bodyPos.length);
      // rest-space bounds of that skin (+ 3 cm): the field is only looked up there (torso part)
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], bp = F.bodyPos;
      for (const s of legs) for (let q = 0; q < 3; q++) { const v = bp[3 * F.idx[s] + q]; box[q] = Math.min(box[q], v - 3); box[3 + q] = Math.max(box[3 + q], v + 3); }
      this.coll.setFold(this.foldD, box, Int32Array.from(legs, (s) => F.idx[s]));
    }
    this.foldA.set(this.foldB);
    F.compute(Bend ?? this.coll.B, this.foldOut);
    const L = this.foldLegs;
    for (let q = 0; q < L.length; q++) { const o = 3 * L[q]; this.foldB[3 * q] = this.foldOut[o]; this.foldB[3 * q + 1] = this.foldOut[o + 1]; this.foldB[3 * q + 2] = this.foldOut[o + 2]; }
  }

  /**
   * _fold for the pose at time t (the end of the frame). The corrective's thigh/torso search runs on the
   * collider's clusters, so they are put in that pose for it and then given back exactly as they were
   * (their previous-pose copy is the body's velocity for the friction and must not see the jump).
   */
  _foldEnd(t) {
    const K = this.coll.clusters, B0 = this.coll.B;
    if (!this.Pend) { this.Pend = new Float64Array(this.Pc.length); this.foldSave = [K.M, K.Mi, K.Mp, K.Mpi].map((a) => new Float64Array(a.length)); }
    if (this.blending || this.H.length < 2) { const a = this.TB > this.TA ? Math.min(1, Math.max(0, (t - this.TA) / (this.TB - this.TA))) : 1; lerpPose(this.PA, this.PB, a, this.Pend); }
    else this._poseAt(t, this.Pend, false);
    const S = this.foldSave, A = [K.M, K.Mi, K.Mp, K.Mpi];
    for (let k = 0; k < 4; k++) S[k].set(A[k]);
    this.coll.setPose(this.Pend, true);
    this._fold(this.Pend);
    for (let k = 0; k < 4; k++) A[k].set(S[k]);
    this.coll.B = B0;
  }

  /** The corrective at fraction u of the frame: it moves with the skin, not in one jump per frame. */
  _foldAt(u) {
    const L = this.foldLegs, idx = this.P.fold.idx, A = this.foldA, B = this.foldB, d = this.foldD;
    for (let q = 0; q < L.length; q++) {
      const o = 3 * idx[L[q]], e = 3 * q;
      d[o] = A[e] + u * (B[e] - A[e]); d[o + 1] = A[e + 1] + u * (B[e + 1] - A[e + 1]); d[o + 2] = A[e + 2] + u * (B[e + 2] - A[e + 2]);
    }
    this.coll.foldVer++; // (collider.js: the corrective changed)
  }

  _still() { for (let i = 0; i < this.PA.length; i++) if (Math.abs(this.PA[i] - this.PB[i]) > 1e-5) return false; return true; }

  _frame(dtF) {
    const S = this.substeps, dt = dtF / S, P = this.P;
    // a bottom: the corrective of the pose at the END of this frame, ramped from the one at its start. (The
    // corrective of the frame's start pose, ramped from the frame before, is one frame late: the drawn skin at
    // the hips moves up to 1-2 cm in a frame there, and the cloth was tested against last frame's skin.)
    if (this.foldEnd && this.P.fold && this.coll.B) this._foldEnd(this.T + dtF);
    else this._fold();
    for (let s = 0; s < S; s++) {
      const t = this.T + ((s + 1) / S) * dtF;
      if (this.blending || this.H.length < 2) {
        const a = this.TB > this.TA ? Math.min(1, Math.max(0, (t - this.TA) / (this.TB - this.TA))) : 1;
        lerpPose(this.PA, this.PB, a, this.Pc);
      } else { this.Jp.set(this.Jc); this._poseAt(t); this.coll.setJiggle(this.Jc, this.Jp); }
      if (this.foldD) this._foldAt((s + 1) / S);
      this.coll.setPose(this.Pc);
      this.car.update(this.Pc);
      if (s % P.discoverEvery === 0) this._discover();
      this._substep(dt);
    }
    this.T += dtF;
    this.frames++;
    if (this.inject === 'nan') { this.c.x[3 * (this.n >> 1) + 1] = NaN; this.inject = null; } // QA: watchdog test
    syncWelded(this.c);
    this._watch(dtF);
  }

  _substep(dt) {
    const { c, p, vs, carId, P } = this, { x, v, w } = c, car = this.car, n = this.n;
    const dt2 = dt * dt, kd = Math.max(0, 1 - P.damping * dt), ka = Math.max(0, 1 - P.air * dt), g = 981 * dt;
    const kq = (0.5 * 1.2e-3 * P.dragCd) / c.P.density * dt; // quadratic air drag (1/cm), semi-implicit below
    const M = car.M, Mpi = car.Mpi, q = this.M;
    if (c.isoC.length || c.isoSC.length) bendForces(c, dt);
    for (let i = 0; i < n; i++) {
      const ix = 3 * i;
      p[ix] = x[ix]; p[ix + 1] = x[ix + 1]; p[ix + 2] = x[ix + 2];
      if (w[i] === 0) continue;
      const o = 12 * carId[i];
      xform(Mpi, o, x[ix], x[ix + 1], x[ix + 2], q, 0);
      xform(M, o, q[0], q[1], q[2], q, 3);
      const sx = (q[3] - x[ix]) / dt, sy = (q[4] - x[ix + 1]) / dt, sz = (q[5] - x[ix + 2]) / dt;
      vs[ix] = sx; vs[ix + 1] = sy; vs[ix + 2] = sz;
      v[ix + 1] -= g;
      v[ix] = (sx + (v[ix] - sx) * kd) * ka; v[ix + 1] = (sy + (v[ix + 1] - sy) * kd) * ka; v[ix + 2] = (sz + (v[ix + 2] - sz) * kd) * ka;
      const kv = 1 / (1 + kq * Math.sqrt(v[ix] * v[ix] + v[ix + 1] * v[ix + 1] + v[ix + 2] * v[ix + 2])); // still air: drag on the world velocity
      v[ix] *= kv; v[ix + 1] *= kv; v[ix + 2] *= kv;
      x[ix] += v[ix] * dt; x[ix + 1] += v[ix + 1] * dt; x[ix + 2] += v[ix + 2] * dt;
    }
    for (let k = 0; k < P.stretchIters; k++) solveDistances(x, w, c.edges, c.edgeRest, c.P.stretch, c.edgeComp, dt2);
    if (this.band) for (let k = 0; k < this.band.iters; k++) solveDistances(x, w, this.band.E, this.band.R, c.P.stretch, this.band.C, dt2);
    solveDistances(x, w, c.bends, c.bendRest, 0, this.bendComp, dt2);
    solveDistances(x, w, c.seamBends, c.seamBendRest, c.P.seamBend * P.bendScale, null, dt2);
    c.selfPrev = p; if (!this.selfLast) this.self(c);
    if (this.mid.length) {
      const xe = this.xe, E = this.mid, m = E.length / 2, ct = this.coll.contact;
      this._ext(x, xe); this._ext(p, this.pe);
      this.coll.project(xe, this.pe, this.we, P.thickness, P.staticFriction, dt);
      for (let j = 0; j < m; j++) { // a midpoint's push-out, less what its two particles' own push-outs already gave it
        if (!ct[n + j]) continue;
        const a = 3 * E[2 * j], b = 3 * E[2 * j + 1], o = 3 * (n + j), wa = w[E[2 * j]], wb = w[E[2 * j + 1]];
        const mx = 0.5 * (x[a] + x[b]), my = 0.5 * (x[a + 1] + x[b + 1]), mz = 0.5 * (x[a + 2] + x[b + 2]);
        const dx = xe[o] - mx, dy = xe[o + 1] - my, dz = xe[o + 2] - mz, dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dl < 1e-9) continue;
        const ex = 0.5 * (xe[a] + xe[b]) - mx, ey = 0.5 * (xe[a + 1] + xe[b + 1]) - my, ez = 0.5 * (xe[a + 2] + xe[b + 2]) - mz;
        const r = dl - (ex * dx + ey * dy + ez * dz) / dl;
        if (r <= 0) continue;
        const ka = (2 * wa / (wa + wb)) * r / dl, kb = (2 * wb / (wa + wb)) * r / dl;
        xe[a] += ka * dx; xe[a + 1] += ka * dy; xe[a + 2] += ka * dz; xe[b] += kb * dx; xe[b + 1] += kb * dy; xe[b + 2] += kb * dz;
      }
      x.set(xe.subarray(0, 3 * n));
    } else this.coll.project(x, p, w, P.thickness, P.staticFriction, dt);
    if (this.floorY !== null) this._floor(x, p, w, P.staticFriction);
    if (this.selfLast) this.self(c); // (a bottom: after the body contact, see the constructor)
    // (a bottom's layers: the particles the cloth contact moved get the body contact again, see BOTTOM)
    if (this.self.moved?.n) this.coll.project(x, p, w, P.thickness, P.staticFriction, dt, this.self.moved);
    const vmax = P.maxRelSpeed;
    const far = this.coll.far, skipN = this.coll.skipN, skipCm = 0.5 * (FAR - P.thickness);
    let rel = 0, relSum = 0;
    for (let i = 0; i < n; i++) {
      if (w[i] === 0) continue;
      const ix = 3 * i;
      v[ix] = (x[ix] - p[ix]) / dt; v[ix + 1] = (x[ix + 1] - p[ix + 1]) / dt; v[ix + 2] = (x[ix + 2] - p[ix + 2]) / dt;
      const rx = v[ix] - vs[ix], ry = v[ix + 1] - vs[ix + 1], rz = v[ix + 2] - vs[ix + 2], r2 = rx * rx + ry * ry + rz * rz;
      if (r2 > rel) rel = r2;
      if (far[i]) skipN[i] = Math.min(P.maxSkip, (skipCm / (Math.sqrt(r2) * dt + 1e-9)) | 0); // clear of the body: no contact test until it could have come half-way to the skin
      relSum += Math.sqrt(r2);
      if (r2 > vmax * vmax) { const f = vmax / Math.sqrt(r2); v[ix] = vs[ix] + rx * f; v[ix + 1] = vs[ix + 1] + ry * f; v[ix + 2] = vs[ix + 2] + rz * f; }
    }
    this._rel = Math.sqrt(rel); this._relMean = relSum / n;
    this.coll.friction(v, dt, P.friction);
    if (this.floorY !== null) this._floorFriction(v, dt, P.friction);
  }

  /** The floor (still): push up to the fabric's skin offset, position friction mu x depth (as solver.js floorContact). */
  _floor(x, p, w, mu) {
    const y0 = this.floorY + this.c.P.thickness, fp = this.floorPen;
    for (let i = 0; i < this.n; i++) {
      const ix = 3 * i;
      fp[i] = 0;
      if (w[i] === 0 || x[ix + 1] >= y0) continue;
      const pen = y0 - x[ix + 1];
      x[ix + 1] = y0; fp[i] = pen;
      const tx = x[ix] - p[ix], tz = x[ix + 2] - p[ix + 2], tl = Math.sqrt(tx * tx + tz * tz);
      if (tl > 1e-12) { const k = Math.min(1, (mu * pen) / tl); x[ix] -= k * tx; x[ix + 2] -= k * tz; }
    }
  }

  /** Floor contact velocities: no restitution, Coulomb friction against the still floor. */
  _floorFriction(v, dt, mu) {
    const fp = this.floorPen;
    for (let i = 0; i < this.n; i++) {
      if (!(fp[i] > 0)) continue;
      const ix = 3 * i;
      v[ix + 1] = 0; // (the push-out does not throw it up, as collider.js friction)
      const tl = Math.sqrt(v[ix] * v[ix] + v[ix + 2] * v[ix + 2]);
      if (tl < 1e-12) continue;
      const k = Math.min(1, (mu * fp[i]) / dt / tl);
      v[ix] -= k * v[ix]; v[ix + 2] -= k * v[ix + 2];
    }
  }

  /** Positions + edge midpoints (the collider's samples). */
  _ext(x, xe) {
    const n = this.n, E = this.mid;
    xe.set(x.subarray(0, 3 * n));
    for (let j = 0, o = 3 * n; j < E.length; j += 2, o += 3) { const a = 3 * E[j], b = 3 * E[j + 1]; xe[o] = 0.5 * (x[a] + x[b]); xe[o + 1] = 0.5 * (x[a + 1] + x[b + 1]); xe[o + 2] = 0.5 * (x[a + 2] + x[b + 2]); }
    return xe;
  }

  _discover(list = null) {
    if (this.mid.length) this.coll.discover(this._ext(this.c.x, this.xe), this.we, list); else this.coll.discover(this.c.x, this.c.w, list);
  }

  /** Stats, sleep and the watchdog (after every frame). */
  _watch(dtF) {
    const { c, st, P } = this, wd = P.wd, x = c.x;
    const m = this.coll.measure(x, c.w, this.n);
    let deep = 0, bad = false;
    const dm = this.coll.dmin;
    for (let i = 0; i < this.n; i++) if (dm[i] < -wd.deepCm) deep++;
    let maxEdge = 0, over = 0;
    const E = c.edges, R = c.edgeRest;
    for (let q = 0; q < E.length; q += 2) {
      const a = 3 * E[q], b = 3 * E[q + 1];
      const L = Math.sqrt((x[a] - x[b]) ** 2 + (x[a + 1] - x[b + 1]) ** 2 + (x[a + 2] - x[b + 2]) ** 2) / R[q >> 1];
      if (L > maxEdge) { maxEdge = L; this.edgeAt = E[q]; }
      if (L > wd.stretch) over++;
      if (L !== L) bad = true;
    }
    st.minD = m.minD; st.inside = m.inside; st.deep = deep; st.maxEdge = maxEdge; st.over = over; st.maxRel = this._rel ?? 0;
    let why = bad ? 'NaN' : over > wd.stretchCount || maxEdge > wd.blowup ? `stretch: ${over} edges > x${wd.stretch}, max x${maxEdge.toFixed(2)}` : deep > wd.deepCount ? `${deep} particles inside the body` : (this._relMean ?? 0) > wd.speed ? `mean speed ${this._relMean.toFixed(0)} cm/s` : '';
    if (this.grace > 0) { this.grace--; if (!bad) why = ''; } // a teleport may start stretched / pinched: let it relax
    if (why) return this._trip(why);
    // sleep when the pose is still and the cloth has stopped moving relative to the body
    this.calm = this._still() && st.maxRel < P.sleepSpeed ? this.calm + dtF : 0;
    if (this.calm > P.sleepAfter) this.asleep = true;
  }

  _trip(why) {
    const t = this.T, wd = this.P.wd;
    this.trips++;
    this.lastTrip = why;
    this.tripTimes = this.tripTimes.filter((q) => t - q < wd.window);
    this.tripTimes.push(t);
    if (this.tripTimes.length >= wd.maxTrips) this.failed = true;
    if (this.blending || this.failed) return; // the page falls back / restarts (stitched.js)
    const T = this.T, B = Float64Array.from(this.PB);
    this._dress(B, this.P.dressFrames); // re-dress from the settled drape at rest
    this.TA = this.TB = this.T = T;
  }

  _account(ms, steps) {
    const st = this.st, P = this.P;
    st.ms = ms / steps; st.steps = steps;
    st.msEma = st.msEma ? 0.9 * st.msEma + 0.1 * st.ms : st.ms;
    if (!this.adapt) return;
    const L = P.ladder, k = L.indexOf(this.substeps);
    if (st.msEma > P.budgetMs) { if (++this.slow > 30 && k < L.length - 1) { this.substeps = L[k + 1]; this.slow = 0; st.msEma = 0; } } else this.slow = 0;
    if (st.msEma < 0.45 * P.budgetMs) { if (++this.fast > 240 && k > 0) { this.substeps = L[k - 1]; this.fast = 0; } } else this.fast = 0;
  }

  /** Numbers for the page (QA). */
  stats() {
    const st = this.st;
    this._hemStats();
    return { simMs: st.ms, simMsEma: st.msEma, substeps: this.substeps, steps: st.steps, maxPenetrationCm: Math.max(0, -st.minD), minDistCm: st.minD,
      inside: st.inside, deep: st.deep, maxEdgeStretch: st.maxEdge - 1, maxEdgeAt: this.edgeAt, edgesOver: st.over, maxRelSpeed: st.maxRel, meanRelSpeed: this._relMean ?? 0, trips: this.trips, lastTrip: this.lastTrip,
      failed: this.failed, asleep: this.asleep, frames: this.frames, T: this.T, hemMean: Array.from(this.hemMean), hemMax: this.hemMax };
  }
}

/**
 * Pose between the recorded poses a and b at fraction u on a C1 curve (cubic Hermite): through both
 * poses, the velocity at a = the mean velocity a0 -> a (the end velocity of the previous segment), at
 * b = the mean velocity a -> b. Causal (no later pose is needed) and the body's velocity is continuous
 * from one recorded pose to the next. The rotation part re-orthonormalised as lerpPose does.
 */
/**
 * The translations of an interpolated pose (rotations already in out) from the interpolated posed joint positions:
 * joint k at rest head h_k is at P_k h_k in each recorded pose; its interpolation (lerp, or hermitePose's weights when
 * a0 is given) is where out puts it.
 */
function anchorJoints(out, heads, a0, a, b, u) {
  let ca = 1 - u, cb = u, c0 = 0;
  if (a0) {
    const D = b.T - a.T, u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    const ta = a.T > a0.T ? D / (a.T - a0.T) : 0;
    ca = h00 + (ta ? h10 * ta : -h10) - h11; cb = h01 + (ta ? 0 : h10) + h11; c0 = ta ? -h10 * ta : 0;
  }
  const PA = a.P, PB = b.P, P0 = a0?.P;
  for (let o = 0, k = 0; o < out.length; o += 12, k++) {
    const hx = heads[3 * k], hy = heads[3 * k + 1], hz = heads[3 * k + 2];
    for (let r = 0; r < 3; r++) {
      const q = o + 4 * r;
      let p = ca * (PA[q] * hx + PA[q + 1] * hy + PA[q + 2] * hz + PA[q + 3]) + cb * (PB[q] * hx + PB[q + 1] * hy + PB[q + 2] * hz + PB[q + 3]);
      if (c0) p += c0 * (P0[q] * hx + P0[q + 1] * hy + P0[q + 2] * hz + P0[q + 3]);
      out[q + 3] = p - (out[q] * hx + out[q + 1] * hy + out[q + 2] * hz);
    }
  }
}

function hermitePose(a0, a, b, u, out) {
  const D = b.T - a.T, u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  const ta = a.T > a0.T ? D / (a.T - a0.T) : 0, A0 = a0.P, PA = a.P, PB = b.P;
  for (let i = 0; i < out.length; i++) {
    const sb = PB[i] - PA[i], ma = ta ? ta * (PA[i] - A0[i]) : sb;
    out[i] = h00 * PA[i] + h10 * ma + h01 * PB[i] + h11 * sb;
  }
  for (let o = 0; o < out.length; o += 12) {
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

/**
 * Re-order a bottom's constraints in place by the distance of their nearest vertex from the waist edge (fields
 * slot 2): 'hem' = from the leg hems up to the waistband (the band's edges are solved last before the body
 * contact), 'waist' = the reverse. Stretch edges, the bending wing distances and the isometric hinges; also
 * neighbouring constraints in memory (the Gauss-Seidel passes run ~10 % faster).
 */
function reorderEdges(c, F, order) {
  const perm = (m, key) => Array.from({ length: m }, (_, k) => k).sort((a, b) => (order === 'hem' ? key[b] - key[a] : key[a] - key[b]) || a - b);
  const pairs = (E, R, C) => {
    const m = R.length, key = Float64Array.from({ length: m }, (_, k) => Math.min(F[4 * E[2 * k] + 2], F[4 * E[2 * k + 1] + 2]));
    const E0 = Int32Array.from(E), R0 = Float64Array.from(R), C0 = C ? Float64Array.from(C) : null;
    perm(m, key).forEach((k, j) => { E[2 * j] = E0[2 * k]; E[2 * j + 1] = E0[2 * k + 1]; R[j] = R0[k]; if (C) C[j] = C0[k]; });
    forgetCompliance(C);
  };
  pairs(c.edges, c.edgeRest, c.edgeComp);
  pairs(c.bends, c.bendRest, c.bendComp);
  if (c.isoC.length) {
    const I = c.isoI, K = c.isoK, Cc = c.isoC, m = Cc.length, key = Float64Array.from({ length: m }, (_, h) => Math.min(F[4 * I[4 * h] + 2], F[4 * I[4 * h + 1] + 2], F[4 * I[4 * h + 2] + 2], F[4 * I[4 * h + 3] + 2]));
    const I0 = Int32Array.from(I), K0 = Float64Array.from(K), C0 = Float64Array.from(Cc);
    perm(m, key).forEach((h, j) => { for (let q = 0; q < 4; q++) { I[4 * j + q] = I0[4 * h + q]; K[4 * j + q] = K0[4 * h + q]; } Cc[j] = C0[h]; });
  }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
