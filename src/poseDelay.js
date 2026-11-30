// Shows the body a little late, by exactly the delay of the live cloth (2026-12-01).
// The cloth simulation runs in a worker: the frame for a pose comes back one or two frames after
// the pose was sent, and the page interpolates between simulated frames, so the cloth it can show
// is always 50-110 ms old (liveClient.js `delay`). It used to draw that old cloth on the CURRENT
// body pose: wherever the cloth does not simply ride on the body (a hem pushed by the thigh, a hand
// brushing the shirt) it was drawn where it had been relative to the body a few frames ago. Measured
// (test/lib/bench.mjs LAG=1): the drawn hem was 3-5 cm from the simulated one in the walk, 7-11 cm in
// the run: the hem did not follow the legs and hands passed through cloth that had already moved.
// Now the animator's pose goes to the simulation at once, and the body is drawn with the pose of
// `lag` seconds ago, the same moment the shown cloth frame belongs to. Clip switches reach the screen
// that much later (under a tenth of a second).

const _q = { x: 0, y: 0, z: 0, w: 1 };

export class PoseDelay {
  /** @param {number} seconds  history kept (the largest lag that can be shown) */
  constructor(seconds = 0.6) {
    this.keep = seconds;
    this.frames = []; // { t, q: Float32Array(4 nb), h: [x, y, z] }
    this.pool = [];
    this.t = 0;
    this.lag = 0;     // the lag being shown (slews towards the wanted one)
    this.bones = null; this.hips = null;
  }

  /** The skeleton whose pose is recorded / replaced (bones matched by reference). */
  attach(bones) {
    this.bones = bones;
    this.hips = bones.find((b) => b.name === 'Hips') ?? null;
    this.reset();
  }

  /** Forget the history (seek, pause, sex switch): the next shown pose is the current one. */
  reset() { this.pool.push(...this.frames); this.frames.length = 0; }

  /**
   * Record the current pose of the bones (the animator has just written it) and replace it by the
   * pose of `want` seconds ago. The shown lag follows `want` at 15 % of real time at most (no jump
   * when the cloth simulation starts or stops); off = no delay at all (QA). Returns the lag actually
   * shown (s); the caller updates the world matrices when it is > 0.
   */
  step(dt, want = 0, off = false) {
    const bones = this.bones;
    if (!bones) return 0;
    this.t += dt;
    const nb = bones.length;
    let f = this.pool.pop();
    if (!f || f.q.length !== 4 * nb) f = { t: 0, q: new Float32Array(4 * nb), h: [0, 0, 0] };
    f.t = this.t;
    for (let i = 0; i < nb; i++) { const q = bones[i].quaternion; f.q[4 * i] = q.x; f.q[4 * i + 1] = q.y; f.q[4 * i + 2] = q.z; f.q[4 * i + 3] = q.w; }
    if (this.hips) { f.h[0] = this.hips.position.x; f.h[1] = this.hips.position.y; f.h[2] = this.hips.position.z; }
    this.frames.push(f);
    while (this.frames.length > 2 && this.frames[1].t < this.t - this.keep) this.pool.push(this.frames.shift());
    if (off) { this.lag = 0; return 0; } // (the pose is still recorded)
    const step = 0.15 * dt;
    this.lag += Math.max(-step, Math.min(step, Math.max(0, want) - this.lag));
    if (this.lag < 1e-4) { this.lag = 0; return 0; }
    // the two recorded poses around t - lag
    const at = this.t - this.lag, F = this.frames;
    let k = F.length - 1;
    while (k > 0 && F[k - 1].t >= at) k--;
    const b = F[k], a = F[Math.max(0, k - 1)];
    const u = b.t > a.t ? Math.min(1, Math.max(0, (at - a.t) / (b.t - a.t))) : 1, s = 1 - u;
    for (let i = 0; i < nb; i++) {
      const o = 4 * i;
      // nlerp along the shorter arc (the two poses are one frame apart)
      const dot = a.q[o] * b.q[o] + a.q[o + 1] * b.q[o + 1] + a.q[o + 2] * b.q[o + 2] + a.q[o + 3] * b.q[o + 3], sg = dot < 0 ? -1 : 1;
      _q.x = s * a.q[o] + sg * u * b.q[o]; _q.y = s * a.q[o + 1] + sg * u * b.q[o + 1]; _q.z = s * a.q[o + 2] + sg * u * b.q[o + 2]; _q.w = s * a.q[o + 3] + sg * u * b.q[o + 3];
      const l = Math.hypot(_q.x, _q.y, _q.z, _q.w) || 1;
      bones[i].quaternion.set(_q.x / l, _q.y / l, _q.z / l, _q.w / l);
    }
    if (this.hips) this.hips.position.set(s * a.h[0] + u * b.h[0], s * a.h[1] + u * b.h[1], s * a.h[2] + u * b.h[2]);
    return this.lag;
  }
}
