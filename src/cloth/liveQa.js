// WP21 QA handle (window.mycloset.stitched.live): live stats and deterministic stepping. run()
// poses the clip by seek (paused: the frame loop changes nothing) frame by frame, steps the
// simulation once per frame and waits for the worker, so a sequence is identical however slowly
// the page renders (the desktop browser pane throttles hidden pages).

import { clipName } from '../animation.js';

export function liveQa({ stitched, animator, mannequin, jiggle, render, tick, drive }) {
  const L = () => stitched.live;
  const pose = (clip, t, dt) => {
    // the mixer does not wrap a seek past the end: loop the clip time here
    const d = clip ? animator.clips[clipName(clip, animator.sex)]?.duration : 0;
    animator.seek(clip, d ? ((t % d) + d) % d : t);
    mannequin.root.updateMatrixWorld(true);
    jiggle.update(dt);
  };
  return {
    get stats() { return L().stats; },
    get info() { return stitched.liveInfo; },
    get active() { return L().active; },
    get ready() { return L().ready; },
    get fit() { return stitched.liveFit; },
    get restarts() { return stitched.restarts; },
    async whenReady() {
      for (let i = 0; i < 1500 && !(L().active && L().ready); i++) await new Promise((r) => setTimeout(r, 20));
      return L().ready;
    },
    /**
     * Play `clip` (type or name; null = rest) from `from` s for `frames` frames of `dt`; onFrame(f, t, stats)
     * may be async (capture). The first frame teleports (the cloth keeps its local shape on the new pose).
     */
    async run(clip, from = 0, frames = 60, { dt = 1 / 60, onFrame = null, teleport = true } = {}) {
      if (!(await this.whenReady())) return null;
      const out = [];
      for (let f = 0; f < frames; f++) {
        const t = from + f * dt;
        pose(clip, t, dt);
        const st = await L().step(dt, { teleport: teleport && f === 0 });
        render();
        out.push(st);
        if (onFrame) await onFrame(f, t, st);
      }
      return out;
    },
    /**
     * Ordinary playback at a fixed dt for `seconds`: the app's own frame (tick: garment refresh,
     * re-drape logic, animator with cross-fades, soft motion), one simulation step per frame while
     * the live cloth runs (real time passes while it is not ready, e.g. during a re-drape).
     * events: [{ at: s, fn }] run once at that time (clip switch, size change, pause ...).
     */
    async play(seconds, { dt = 1 / 60, events = [], onFrame = null } = {}) {
      drive(true);
      L().qa = true;
      const out = [];
      const ev = events.slice().sort((a, b) => a.at - b.at);
      try {
        for (let f = 0, t = 0; t < seconds; f++, t += dt) {
          while (ev.length && ev[0].at <= t) await ev.shift().fn();
          tick(dt);
          const l = L();
          if (l.active && l.ready) out.push(await l.step(dt, { tick: true }));
          else { out.push(null); await new Promise((r) => setTimeout(r, 16)); }
          render();
          if (onFrame) await onFrame(f, t, out.at(-1));
        }
      } finally { drive(false); L().release(); }
      return out;
    },
    /** Hand the poses back to the frame loop (after run()). */
    release() { L().release(); },
    /** Worker options: { adapt, substeps, inject: 'nan' } (inject trips the watchdog once). */
    config(opt) { L().opt = { ...L().opt, ...opt }; delete L().opt.inject; stitched.worker?.postMessage({ type: 'live-config', opt }); },
  };
}
