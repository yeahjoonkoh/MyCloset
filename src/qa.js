// QA handle for the animation (window.mycloset.anim): clip controls, a reproducible seek, the
// lowest skinned foot vertex, the clearance / arm-fit tuning constants and the soft-tissue springs
// (`soft`: state, strength, deterministic simulate). Not used by the UI.

import * as THREE from 'three';
import { JIGGLE } from './jiggle.js';
import { clipName } from './animation.js';

const FOOT_Y = 0.12; // m: vertices below this height in the Basis rest mesh count as foot
const _v = new THREE.Vector3();

export function createQa({ animator, mannequin, jiggle, armFit, clearance, armFitConfig, render, refresh, sync, onSeek }) {
  const feet = new WeakMap(); // mesh -> foot vertex indices
  const footIdx = (mesh) => {
    if (!feet.has(mesh)) {
      const pos = mesh.geometry.attributes.position;
      const idx = [];
      for (let i = 0; i < pos.count; i++) if (pos.getY(i) < FOOT_Y) idx.push(i);
      feet.set(mesh, idx);
    }
    return feet.get(mesh);
  };

  /** Lowest world height (cm) of any skinned foot vertex in the current pose. */
  function lowestFootCm() {
    const mesh = mannequin.mesh;
    if (!mesh) return null;
    mannequin.root.updateWorldMatrix(true, true);
    let low = Infinity;
    for (const i of footIdx(mesh)) {
      mesh.getVertexPosition(i, _v).applyMatrix4(mesh.matrixWorld);
      low = Math.min(low, _v.y);
    }
    return Math.round(low * 1000) / 10;
  }

  if (!animator) return { available: false, lowestFootCm };

  return {
    available: true,
    animator,
    clips: Object.fromEntries(Object.entries(animator.clips).map(([id, c]) => [id, c.duration])),
    get selected() { return animator.selected; },
    get clipName() { return animator.current; },
    get time() { return animator.time; },
    get playing() { return animator.playing; },
    select(id) { animator.select(id); refresh(); },
    play() { animator.setPlaying(true); refresh(); },
    pause() { animator.setPlaying(false); refresh(); },
    /** Jump to clip `id` (type like 'walk' or full name like 'walk_male'; null = rest) at `time` s and pause. */
    seek(id, time = 0) { animator.seek(id, time); jiggle?.reset(); onSeek?.(); refresh(); return lowestFootCm(); },
    lowestFootCm,
    /** Lowest foot vertex over `steps` evenly spaced times of a clip type / name (cm); leaves it paused at 0. */
    sweep(id, steps = 30) {
      const d = animator.clips[clipName(id, animator.sex)].duration;
      const per = [];
      for (let f = 0; f < steps; f++) {
        animator.seek(id, (f / steps) * d);
        per.push(lowestFootCm());
      }
      animator.seek(id, 0);
      refresh();
      return { min: Math.min(...per), max: Math.max(...per), per };
    },
    clearance,
    /** Change clearance constants live, e.g. setClearance({ armDegPerCm: 2 }). */
    setClearance(c) { Object.assign(clearance, c); refresh(); return { ...clearance }; },
    setGrounding(on) { animator.grounding = Boolean(on); animator.update(0); return lowestFootCm(); },
    /** Fitted arm angles per clip (deg) and the fit constants; setArmFit({ gapCm }) re-fits. */
    get armFit() { return { deg: armFit?.last, config: { ...armFitConfig } }; },
    setArmFit(c) { Object.assign(armFitConfig, c); refresh(); return armFit?.last; },
    soft: jiggle && softQa(animator, mannequin, jiggle, render, sync),
  };
}

/** Soft-tissue QA: state, strength, live spring constants and a deterministic simulation. */
function softQa(animator, mannequin, jiggle, render, sync) {
  const step = (dt) => {
    animator.update(dt);
    mannequin.root.updateMatrixWorld(true);
    jiggle.update(dt);
  };
  return {
    config: JIGGLE,
    jiggle,
    /** Debug: freeze and push one slot (index into state().offsetCm order) by `cm` along +z (or vec). */
    probe(slot, v = [0, 0, 5]) {
      jiggle.frozen = true;
      jiggle.uniform.value.forEach((u, k) => u.set(...(k === slot ? v.map((x) => x / 100) : [0, 0, 0])));
      render?.();
    },
    state: () => jiggle.state(),
    setEnabled(on) { jiggle.setEnabled(on); sync?.(); render?.(); return jiggle.enabled; },
    setStrength(x) { JIGGLE.strength = x; return x; },
    /** Change one region's constants live, e.g. set('belly', { hz: 3, gain: 0.6 }). */
    set(name, c) {
      const ri = JIGGLE.regions.findIndex((r) => r.name === name);
      Object.assign(JIGGLE.regions[ri], c);
      const p = jiggle.springs;
      const slots = Object.keys(jiggle.state().offsetCm);
      slots.forEach((slot, k) => {
        const r = JIGGLE.regions.find((q) => slot.startsWith(q.name));
        p.k[k] = (2 * Math.PI * r.hz) ** 2;
        p.c[k] = 2 * r.zeta * 2 * Math.PI * r.hz;
        p.g[k] = r.gain;
      });
      return { ...JIGGLE.regions[ri] };
    },
    freeze(on) { jiggle.frozen = Boolean(on); },
    /**
     * Play clip `id` from 0 for `seconds` at `fps` (synchronous, from a reset spring state).
     * Returns peak max-vertex displacement per slot (cm) and, per slot, the time of its peak.
     * With `stopAt` (s) it stops there paused, freezes the springs and renders: screenshot-ready.
     */
    simulate(id, seconds = 4, { fps = 60, stopAt = null } = {}) {
      jiggle.frozen = false;
      animator.seek(id, 0);
      animator.setPlaying(true);
      jiggle.reset();
      const end = stopAt ?? seconds;
      const n = Math.round(end * fps);
      const peakT = {};
      const peak = {};
      for (let f = 1; f <= n; f++) {
        step(1 / fps);
        const st = jiggle.state();
        for (const [slot, v] of Object.entries(st.offsetCm)) {
          const len = Math.hypot(...v) * (st.maxWeight[slot.replace(/(Left|Right)$/, '')] ?? 1);
          if (!(slot in peak) || len > peak[slot]) { peak[slot] = Math.round(len * 100) / 100; peakT[slot] = Math.round((f / fps) * 1000) / 1000; }
        }
      }
      if (stopAt !== null) {
        animator.setPlaying(false);
        jiggle.frozen = true;
        sync?.();
        render?.();
      }
      return { peakCm: peak, peakAt: peakT, now: jiggle.state().offsetCm };
    },
  };
}
