// Soft-tissue springs (PLAN.md section 13, WP11). Pure module (no three.js), tested in node by
// test/spring.test.mjs.
//
// Each spring is a 3-DOF damped oscillator for the offset x of a lump of soft tissue relative to
// an anchor point that moves rigidly with a bone:  x'' = -k x - c x' - g a_anchor.
// The anchor is sampled once per rendered frame and treated as moving linearly within the frame,
// so its acceleration is a velocity impulse at each frame boundary: u -= g * (v_n - v_{n-1}).
// The impulse is clamped (teleports, frame hitches) and the ODE is integrated with fixed sub-steps
// of `h` seconds (semi-implicit Euler, stable for omega*h << 2), so the result does not depend on
// the frame rate. A small leftover time is carried to the next frame. Offsets snap to exactly 0
// once the motion has died out, so a body at rest is exactly the rest mesh.

const TAU = 2 * Math.PI;

/**
 * @param {{ hz: number, zeta: number, gain: number }[]} params  natural frequency (Hz), damping
 *   ratio and how much of the anchor acceleration the tissue feels (0..1), per spring
 */
export class Springs {
  constructor(params, { h = 1 / 240, maxDt = 1, maxDv = 2.5, maxX = 0.12 } = {}) {
    this.n = params.length;
    this.k = params.map((p) => (TAU * p.hz) ** 2);
    this.c = params.map((p) => 2 * p.zeta * TAU * p.hz);
    this.g = params.map((p) => p.gain);
    this.h = h;
    this.maxDt = maxDt;   // s: longer frames are integrated as this long (still sub-stepped)
    this.maxDv = maxDv;   // m/s: clamp of the per-frame anchor velocity change
    this.maxX = maxX;     // m: hard bound of the state (output is soft-clamped separately)
    this.x = new Float64Array(3 * this.n);
    this.u = new Float64Array(3 * this.n);
    this.prev = new Float64Array(3 * this.n);
    this.vPrev = new Float64Array(3 * this.n);
    this.acc = 0;
    this.fresh = true;     // next frame only records the anchors
    this.skip = false;     // next frame swallows the anchor velocity change (body / clip jump)
    this.prime = false;    // next frame records velocities without an impulse
    this.atRest = true;
  }

  /** Hard reset: offsets and velocities 0, the next frame only records the anchors. */
  reset() {
    this.x.fill(0);
    this.u.fill(0);
    this.vPrev.fill(0);
    this.acc = 0;
    this.fresh = true;
    this.atRest = true;
  }

  /** Keep the current offsets (no pop) but ignore the anchor jump of the next frame. */
  skipImpulse() { this.skip = true; }

  /**
   * Advance by `dt` seconds with the anchors' new world positions (Float64Array / array, 3 per
   * spring, metres).
   */
  step(dt, anchors) {
    const n3 = 3 * this.n;
    if (this.fresh || this.skip || !(dt > 0)) {
      // Record the anchors only. After a reset the next frame primes the velocities; after a
      // body / clip jump the previous velocities are kept, so neither produces a kick.
      for (let i = 0; i < n3; i++) this.prev[i] = anchors[i];
      if (this.fresh) { this.prime = true; this.vPrev.fill(0); }
      this.fresh = false;
      if (dt > 0) { this.skip = false; this.acc += Math.min(dt, this.maxDt); }
    } else {
      for (let s = 0; s < this.n; s++) {
        const j = 3 * s;
        const vx = (anchors[j] - this.prev[j]) / dt;
        const vy = (anchors[j + 1] - this.prev[j + 1]) / dt;
        const vz = (anchors[j + 2] - this.prev[j + 2]) / dt;
        if (!this.prime) {
          const dvx = vx - this.vPrev[j];
          const dvy = vy - this.vPrev[j + 1];
          const dvz = vz - this.vPrev[j + 2];
          const m = Math.hypot(dvx, dvy, dvz);
          const g = this.g[s] * (m > this.maxDv ? this.maxDv / m : 1);
          this.u[j] -= g * dvx;
          this.u[j + 1] -= g * dvy;
          this.u[j + 2] -= g * dvz;
        }
        this.vPrev[j] = vx; this.vPrev[j + 1] = vy; this.vPrev[j + 2] = vz;
        this.prev[j] = anchors[j]; this.prev[j + 1] = anchors[j + 1]; this.prev[j + 2] = anchors[j + 2];
      }
      this.prime = false;
      this.acc += Math.min(dt, this.maxDt);
    }
    const h = this.h;
    while (this.acc >= h) {
      this.acc -= h;
      for (let s = 0; s < this.n; s++) {
        const k = this.k[s];
        const c = this.c[s];
        for (let a = 0; a < 3; a++) {
          const i = 3 * s + a;
          this.u[i] += h * (-k * this.x[i] - c * this.u[i]);
          this.x[i] += h * this.u[i];
          if (this.x[i] > this.maxX) { this.x[i] = this.maxX; this.u[i] = Math.min(0, this.u[i]); }
          if (this.x[i] < -this.maxX) { this.x[i] = -this.maxX; this.u[i] = Math.max(0, this.u[i]); }
        }
      }
    }
    // Snap to exactly zero once the motion has died out (no impulse this frame, tiny state).
    let e = 0;
    for (let i = 0; i < n3; i++) e = Math.max(e, Math.abs(this.x[i]), Math.abs(this.u[i]) * 0.05);
    let still = true;
    for (let i = 0; i < n3; i++) if (Math.abs(this.vPrev[i]) > 1e-4) { still = false; break; }
    this.atRest = still && e < 5e-5; // 0.05 mm: invisible
    if (this.atRest) { this.x.fill(0); this.u.fill(0); }
  }

  /** Offset of spring `s` (metres) into `out` (array of 3). */
  offset(s, out) {
    out[0] = this.x[3 * s];
    out[1] = this.x[3 * s + 1];
    out[2] = this.x[3 * s + 2];
    return out;
  }
}

/** Smooth bound: ~v for |v| << m, approaches m. Applied to a vector magnitude. */
export function softClamp(len, m) {
  return m > 0 ? m * Math.tanh(len / m) : 0;
}
