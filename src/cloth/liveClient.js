// Main-thread side of the live cloth (WP21). Once per displayed frame (after the body is posed):
// the body's skinning matrices (bindMatrixInverse x bone.matrixWorld x boneInverse x bindMatrix,
// translation in cm) go to the worker with a monotonic time T (s). At most one pose message is in
// flight; while one is, the newest pose simply waits (the worker interpolates between the poses it
// gets, so nothing is lost). Replies carry the cloth in the body's REST space; the cloth mesh is a
// SkinnedMesh with the body's weights, so it is drawn on the CURRENT pose and stays on the body
// even though the simulation is a frame behind. Display = the rest-space frames interpolated at
// T - DELAY (smooth when the simulation rate and the display rate differ). Buffers are recycled
// (transferred back and forth): no per-frame allocations.

import * as THREE from 'three';

// s the display trails the newest simulated frame. The newest frame is up to ~2 frames old when it
// arrives (fixed 1/60 s grid + one pose in flight), so with 1/60 the display had no later frame to
// interpolate towards and held / jumped frames (choppy, worst on 120-144 Hz screens). 3/60 always
// interpolates between two simulated frames; the cloth is drawn on the current pose, so it stays on
// the body and only its own swing is shown 50 ms late (no change to the simulation).
const DELAY = 3 / 60;
// ... and more when the simulation is slower than the display (thick fabric, a slow or busy machine):
// frames then arrive older and further apart, and a fixed 50 ms again left nothing to interpolate
// towards. The delay follows the measured age of a frame on arrival plus the gap between frames.
const DELAY_MAX = 0.3;
const RING = 6;
const _m = new THREE.Matrix4();

export class LiveClient {
  /** @param {{ onStats(stats, fit), onFail(why), onReady(info) }} h */
  constructor(h) {
    this.h = h;
    this.worker = null;
    this.active = false;    // started for the current drape
    this.ready = false;     // the worker built its collider
    this.job = 0;
    this.T = 0;
    this.inflight = false;
    this.tele = true;
    this.qa = false;        // QA drives the poses (step()) instead of the frame loop
    this.waiter = null;
    this.stats = null;
  }

  /**
   * Start for a settled drape. cloth: ClothMesh (bound), body: the body SkinnedMesh, k: cm per model
   * unit, heads: rest joint heads by name (model units), skin: { SI, SW } of the cloth.
   */
  start(worker, job, cloth, body, k, heads, skin, opt = this.opt ?? {}) {
    this.stop();
    this.worker = worker;
    this.job = job; this.cloth = cloth; this.body = body; this.k = k;
    const bones = body.skeleton.bones, nb = bones.length, n = cloth.n;
    this.nb = nb;
    this.pool = [new Float32Array(12 * nb), new Float32Array(12 * nb)];
    this.ring = Array.from({ length: RING }, () => ({ T: -Infinity, u: new Float32Array(3 * n) }));
    this.show = new Float32Array(3 * n);
    this.recycle = null;
    this.newest = -1;
    const names = bones.map((b) => b.name);
    const hd = new Float32Array(3 * nb);
    names.forEach((nm, i) => { const p = heads[nm] ?? [0, 0, 0]; for (let q = 0; q < 3; q++) hd[3 * i + q] = p[q] * k; });
    const g = body.geometry.attributes;
    worker.postMessage({ type: 'live-start', job, SI: skin.SI, SW: skin.SW, names, heads: hd,
      skin: { index: Uint16Array.from(g.skinIndex.array), weight: Float32Array.from(g.skinWeight.array) },
      soft: g.jiggleW ? { w: Float32Array.from(g.jiggleW.array), arm: Float32Array.from(g.jiggleArm.array) } : null, opt });
    this.active = true; this.ready = false; this.inflight = false; this.tele = true;
    this.delay = DELAY; this.age = 0; this.gap = 1 / 60; this.lastT = -Infinity;
    this.rate = 1; this.simT = -Infinity;
  }

  stop() {
    if (this.active && this.worker) this.worker.postMessage({ type: 'live-stop' });
    this.active = false; this.ready = false; this.inflight = false;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(null); }
  }

  /** The body jumped (seek, clip switch while paused, tab woke up): no motion is simulated across it. */
  teleport() { this.tele = true; }

  /** Body skinning matrices (cm) into B. */
  _bones(B) {
    const body = this.body, sk = body.skeleton, k = this.k;
    for (let i = 0; i < this.nb; i++) {
      _m.multiplyMatrices(body.bindMatrixInverse, sk.bones[i].matrixWorld).multiply(sk.boneInverses[i]).multiply(body.bindMatrix);
      const e = _m.elements, o = 12 * i;
      B[o] = e[0]; B[o + 1] = e[4]; B[o + 2] = e[8]; B[o + 3] = e[12] * k;
      B[o + 4] = e[1]; B[o + 5] = e[5]; B[o + 6] = e[9]; B[o + 7] = e[13] * k;
      B[o + 8] = e[2]; B[o + 9] = e[6]; B[o + 10] = e[10]; B[o + 11] = e[14] * k;
    }
  }

  /** The body's soft-tissue slot offsets of this moment (jiggle.js), cm in model space: 9 x 3. */
  _soft() {
    const o = this.h.soft?.();
    if (!o) return null;
    const J = new Float32Array(27);
    for (let q = 0; q < 27; q++) J[q] = o[q] * this.k;
    return J;
  }

  /** captured: send the pose taken by capture() (the frame loop); else the body's bones as they are now (QA). */
  _send(captured = false) {
    const B = this.pool.pop();
    if (!B) return false;
    if (captured && this.cap) B.set(this.cap); else this._bones(B);
    const msg = { type: 'pose', job: this.job, T: captured && this.cap ? this.capT : this.T, B, J: captured && this.cap ? this.capJ : this._soft(), teleport: this.tele, recycle: this.recycle };
    const tr = [B.buffer];
    if (this.recycle) tr.push(this.recycle.buffer);
    this.recycle = null;
    this.tele = false;
    this.inflight = true;
    this.worker.postMessage(msg, tr);
    return true;
  }

  /**
   * Every displayed frame, right after the animator has posed the body (matrixWorld up to date) and
   * BEFORE the body is put back to its delayed pose (poseDelay.js): the newest pose is taken for the
   * simulation. Returns the delay (s) the cloth is shown with, i.e. how late the body must be drawn
   * so that the two belong to the same moment; 0 when nothing is simulated.
   */
  capture(dt) {
    if (!this.active || !this.ready) return 0;
    this.T += dt;
    if (this.qa) { this.rate = 1; return 0; } // QA steps pose and cloth together (step())
    // A machine (or fabric) on which the simulation cannot keep up with real time: the whole scene
    // plays slower (the page scales its time step by `rate`), so body and cloth stay physically
    // consistent; the worker never has to skip or squeeze time. Backlog = how far the simulation is
    // behind the newest pose.
    const back = this.T - this.simT;
    if (Number.isFinite(back)) {
      if (back > Math.max(0.15, 5 * dt)) this.rate = Math.max(0.25, this.rate - dt);
      else if (back < Math.max(0.08, 3 * dt)) this.rate = Math.min(1, this.rate + 0.3 * dt);
    }
    if (!this.cap || this.cap.length !== 12 * this.nb) this.cap = new Float32Array(12 * this.nb);
    this._bones(this.cap);
    this.capT = this.T;
    this.capJ = this._soft();
    const want = Math.min(DELAY_MAX, Math.max(DELAY, this.age + this.gap + 1 / 120));
    this.delay += Math.max(-0.1 * dt, Math.min(0.1 * dt, want - this.delay));
    return this.delay;
  }

  /** Every displayed frame, after capture() and after the body has its shown (delayed) pose: `lag` s late. */
  frame(dt, lag = this.delay) {
    if (!this.active || !this.ready || this.qa) return;
    if (!this.inflight) this._send(true); else this.pending = true;
    this._display(this.T - lag);
  }

  _display(Tr) {
    const R = this.ring;
    let a = null, b = null;
    for (const f of R) {
      if (f.T <= Tr && (!a || f.T > a.T)) a = f;
      if (f.T >= Tr && (!b || f.T < b.T)) b = f;
    }
    if (!a && !b) return;
    const show = this.show;
    if (a && b && b.T > a.T) {
      const t = (Tr - a.T) / (b.T - a.T), s = 1 - t;
      for (let i = 0; i < show.length; i++) show[i] = s * a.u[i] + t * b.u[i];
    } else show.set((a ?? b).u);
    this.cloth.setPositions(show, this.k);
  }

  /** Worker message of the live protocol (returns true if it was one). */
  message(m) {
    if (m.type === 'live-ready') {
      if (m.job !== this.job || !this.active) return true;
      this.ready = true;
      this.h.onReady?.(m.info);
      return true;
    }
    if (m.type === 'live-error') {
      if (m.job !== this.job) return true;
      this.active = false; this.ready = false; this.inflight = false;
      this.h.onFail?.(m.message);
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(null); }
      return true;
    }
    if (m.type !== 'live') return false;
    this.pool.push(m.B);
    this.inflight = false;
    if (m.job !== this.job || !this.active) return true;
    if (m.stats) this.simT = m.T;
    if (m.u) {
      // newest frame into the ring (oldest slot out)
      let old = this.ring[0];
      for (const f of this.ring) if (f.T < old.T) old = f;
      old.u.set(m.u); old.T = m.T;
      this.recycle = m.u;
      if (m.T > this.lastT) {
        const age = Math.max(0, this.T - m.T), gap = Math.min(0.5, m.T - this.lastT);
        this.age += 0.2 * (age - this.age);
        if (Number.isFinite(gap)) this.gap = Math.max(gap, this.gap + 0.2 * (gap - this.gap)); // rises at once, falls slowly
        this.lastT = m.T;
      }
    }
    if (m.fold) this.h.onFold?.(m.fold);
    if (m.stats) {
      this.stats = m.stats;
      this.h.onStats?.(m.stats, m.fit);
      if (m.stats.failed) { this.stop(); this.h.onFail?.(`watchdog: ${m.stats.lastTrip}`); }
    }
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(m.stats); }
    else if (this.active && !this.qa && this.pending) { this.pending = false; this._send(true); }
    return true;
  }

  /** QA: give the poses back to the frame loop. */
  release() { this.qa = false; }

  /** QA: one deterministic frame (the caller has posed the body). Resolves with the stats. */
  async step(dt = 1 / 60, { teleport = false, tick = false } = {}) {
    if (!this.active) return null;
    this.qa = true; // take the poses over first: the frame loop stops sending, so the one in flight can clear
    while (!this.ready || this.inflight) { await new Promise((r) => setTimeout(r, 5)); if (!this.active) return null; }
    if (!tick) this.T += dt; // with tick, the app's frame already advanced T (frame(dt) only counts time in QA mode)
    if (teleport) this.tele = true;
    const done = new Promise((r) => { this.waiter = r; });
    this._send();
    const st = await done;
    this._display(Infinity); // newest frame, no display delay (screenshots)
    return st;
  }
}
