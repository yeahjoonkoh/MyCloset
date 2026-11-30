// Clip playback on the skinned mannequin (PLAN.md section 12, WP7).
// - One AnimationMixer drives a bare proxy skeleton (one Object3D per bone name, identity rest).
//   Every frame the proxy rotations are copied onto the shown body's bones. Both sexes share the
//   proxy, so a sex switch keeps the clip and its phase, and the mixer's own state (it only writes
//   values that changed) is never disturbed by the additive offsets below.
// - Hips translation: the proxy Hips rests at the animation skeleton's hipsRest, so after mixing
//   (proxy - hipsRest) is the weighted track offset (0 in the rest pose). It is applied to the
//   current body as  hips = bodyHipsRest + offset * (bodyHipsRest.y / hipsRest.y)
//   (blender/README.md, "Clips"), so feet stay on the floor for any leg length / height.
// - Heavy-body clearance: additive outward rotation of the upper arms / thighs (clearance.js),
//   scaled by the clip weight, so the rest pose (None) is exactly the round-2 A-pose. The arm angle
//   may differ per clip (fitted to the body's geometry); cross-fades blend it by clip weight.
// - Round 6 (WP15/16): clips come from animations_mixamo.glb. The picker uses clip *types*
//   (idle, walk, run, armRaise, dance); idle / walk / run / armRaise resolve to `<type>_<sex>` of
//   the shown body, dance is shared. Per-sex clips were authored on that sex's Basis skeleton
//   (`asset.extras.clips.<name>.rest`); their Hips track is stored in the shared (female) frame, so
//   the Hips remap is unchanged and only the grounding FK uses that clip's own rest skeleton
//   (`asset.extras.restSkeletons`).

import * as THREE from 'three';

export const CLIPS = [
  { id: 'idle', label: 'Idle', perSex: true },
  { id: 'walk', label: 'Walk', perSex: true },
  { id: 'run', label: 'Run', perSex: true },
  { id: 'armRaise', label: 'Arm raise', perSex: true },
  { id: 'dance', label: 'Dance', perSex: false },
];
export const ANIM_FILE = 'animations_mixamo.glb';

/** Clip names in the animation file for every picker type and sex. */
export const CLIP_NAMES = CLIPS.flatMap((c) => (c.perSex ? [`${c.id}_female`, `${c.id}_male`] : [c.id]));

/** Picker type (or a full clip name, returned as is) -> clip name for a sex. */
export function clipName(id, sex) {
  if (id === null || id === undefined) return null;
  const c = CLIPS.find((x) => x.id === id);
  return c?.perSex ? `${id}_${sex}` : id;
}

/** Full clip name -> picker type ('walk_male' -> 'walk'). */
export function clipType(name) {
  if (!name) return null;
  return CLIPS.find((c) => c.id === name || (c.perSex && (name === `${c.id}_female` || name === `${c.id}_male`)))?.id ?? name;
}
const FADE = 0.5;            // s cross-fade (0.3 made big pose changes read as snaps: the arm whipped through the sleeve)
const FADE_FAR = 0.8;        // s to / from the arm raise (the arms travel ~120 degrees)
const ARM_BLEND = 0.5;       // s over which a new arm-hang fit replaces the old one (was instant)
const fadeFor = (a, b) => ([a, b].some((n) => /armRaise/.test(n ?? '')) ? FADE_FAR : FADE);
const ARM_RAISE_HOLD = 0.8;  // s rest pause appended to armRaise before it repeats
const Z = new THREE.Vector3(0, 0, 1);
const _q = new THREE.Quaternion();
const _off = new THREE.Quaternion();
const _inv = new THREE.Quaternion();
const _dir = new THREE.Vector3();
const _hp = new THREE.Vector3();

export class Animator {
  /**
   * @param {{ animations: THREE.AnimationClip[], hipsRest: number[], names: string[],
   *   sourceLocal: Record<string, number[]>, restSkeletons?: object, clipInfo?: object }} data
   *   clips, Hips rest and joint local translations of the animation file; bone names of the
   *   body skeleton; per-sex rest skeletons and per-clip info (`rest`, `sex`) from asset.extras
   */
  constructor({ animations, hipsRest, names, sourceLocal = {}, restSkeletons = {}, clipInfo = {} }) {
    this.hipsRest = new THREE.Vector3().fromArray(hipsRest);
    this.source = new Map(Object.entries(sourceLocal).map(([n, p]) => [n, new THREE.Vector3().fromArray(p)]));
    // grounding source skeleton per clip: its own rest skeleton when it was authored on another one
    this.sources = {};
    for (const [sex, rs] of Object.entries(restSkeletons)) {
      this.sources[sex] = { hipsRest: new THREE.Vector3().fromArray(rs.hipsRest),
        local: new Map(Object.entries(rs.joints).map(([n, p]) => [n, new THREE.Vector3().fromArray(p)])) };
    }
    this.clipInfo = clipInfo;
    this.sex = 'female';
    this.grounding = true;    // see _ground()
    this.groundShift = 0;
    this.proxy = new THREE.Object3D();
    this.proxy.name = 'AnimProxy';
    this.pose = new Map();
    for (const n of names) {
      const o = new THREE.Object3D();
      o.name = n;
      this.proxy.add(o); // flat: only local rotations / the Hips position are read back
      this.pose.set(n, o);
    }
    this.pose.get('Hips')?.position.copy(this.hipsRest);
    this.clips = {};
    for (const clip of animations) {
      const duration = clipType(clip.name) === 'armRaise' ? clip.duration + ARM_RAISE_HOLD : clip.duration;
      this.clips[clip.name] = new THREE.AnimationClip(clip.name, duration, clip.tracks);
    }
    this.mixer = new THREE.AnimationMixer(this.proxy);
    this.selected = null;     // picker type (or a full clip name) or null (rest pose)
    this.current = null;      // clip name playing for the current sex
    this.playing = true;
    this.bones = null;        // Map name -> THREE.Bone of the shown body
    this.bodyHipsRest = new THREE.Vector3();
    this.angles = { arm: 0, leg: 0 }; // arm: radians or { clipId: radians }
    this.armNow = 0;
    this.armSides = [0, 0];
    this.clipWeight = 0;
  }

  /** Show the clips on a body's skeleton (bones matched by name). */
  attach(mesh) {
    this.bones = new Map(mesh.skeleton.bones.map((b) => [b.name, b]));
    this.update(0);
  }

  /** Current body: Hips rest head (model metres, scale 1) and clearance angles (radians). */
  setBody(hipsHead, angles, { blend = true } = {}) {
    this.bodyHipsRest.fromArray(hipsHead);
    // a new arm-hang fit (body change) is blended in, not snapped, while a clip plays. blend false:
    // the angles apply at once (the arm fit's sampler: with the blend it posed the PREVIOUS trial
    // angle, so every fitted angle came out one search step too large)
    if (!blend) this.armBlend = null;
    else if (this.angles && angles !== this.angles && this.clipWeight > 0) this.armBlend = { from: this.angles, t: 0 };
    this.angles = angles;
    this.update(0);
  }

  _action(id) {
    if (!id || !this.clips[id]) return null;
    return this.mixer.clipAction(this.clips[id]).setLoop(THREE.LoopRepeat, Infinity);
  }

  /** Clip names that apply to a sex (its own per-sex clips + shared ones). */
  clipsFor(sex) {
    return Object.keys(this.clips).filter((n) => { const s = this.clipInfo[n]?.sex; return !s || s === sex; });
  }

  /**
   * Body sex for the per-sex clips. The selected type is kept; a playing clip cross-fades to the
   * other sex's version (same phase fraction), a paused one switches instantly.
   */
  setSex(sex) {
    if (sex === this.sex) return;
    this.sex = sex;
    const name = clipName(this.selected, sex);
    if (!this.selected || name === this.current || !this.clips[name]) return;
    const from = this._action(this.current);
    const phase = from && this.clips[this.current] ? from.time / this.clips[this.current].duration : 0;
    this._switch(name, FADE, phase);
  }

  _switch(name, fade, phase = 0) {
    const from = this._action(this.current);
    const to = this._action(name);
    this.current = name;
    if (!this.playing || fade === 0) {
      this.mixer.stopAllAction();
      to?.reset().play();
      if (to) to.time = phase * this.clips[name].duration;
    } else if (to) {
      to.reset().setEffectiveWeight(1).play();
      to.time = phase * this.clips[name].duration;
      if (from) from.crossFadeTo(to, fade, false);
      else to.fadeIn(fade);
    } else if (from) {
      from.fadeOut(fade);
    }
    this.update(0);
  }

  /** Select a clip type ('walk') or full name (or null = rest A-pose), 0.3 s cross-fade (instant while paused). */
  select(id, { fade } = {}) {
    const name = clipName(id, this.sex);
    if (name !== null && !this.clips[name]) throw new Error(`unknown clip "${id}"`);
    this.selected = id;
    if (name === this.current) return;
    this._switch(name, fade ?? fadeFor(this.current, name));
  }

  setPlaying(on) { this.playing = Boolean(on); }

  /** QA: jump to clip type / name `id` (or null) at `time` s without a fade, and pause there. */
  seek(id, time = 0) {
    const name = clipName(id, this.sex);
    if (name !== null && !this.clips[name]) throw new Error(`unknown clip "${id}"`);
    this.selected = id;
    this.current = name;
    this.mixer.stopAllAction();
    const a = this._action(name);
    if (a) { a.reset().play(); a.time = time; }
    this.playing = false;
    this.update(0);
  }

  /** Local time of the selected clip (s), for QA. */
  get time() { return this._action(this.current)?.time ?? 0; }

  /** Advance the mixer by dt seconds (0 when paused), then pose the body. */
  update(dt) {
    this.mixer.update(this.playing ? dt : 0);
    let blend = null;
    if (this.armBlend) {
      this.armBlend.t += dt;
      const s = Math.min(1, this.armBlend.t / ARM_BLEND);
      if (s >= 1) this.armBlend = null; else blend = { from: this.armBlend.from, s: s * s * (3 - 2 * s) };
    }
    let weight = 0;
    const arm = [0, 0]; // left, right
    let top = 0;
    this.groundSource = null;
    for (const clip of Object.values(this.clips)) {
      const a = this.mixer.existingAction(clip);
      if (!a?.isRunning()) continue;
      const w = a.getEffectiveWeight();
      weight += w;
      for (let s = 0; s < 2; s++) {
        const now = this.armAngle(clip.name, a.time, this.angles, s);
        arm[s] += w * (blend ? now + (1 - blend.s) * (this.armAngle(clip.name, a.time, blend.from, s) - now) : now);
      }
      if (w > top) { top = w; this.groundSource = this.clipInfo[clip.name]?.rest ?? null; }
    }
    this.clipWeight = Math.min(1, weight);
    this.armSides = arm.map((v) => (weight > 1 ? v / weight : v)); // clip-weighted outward angle per arm (rad)
    this.armNow = Math.max(...this.armSides);
    if (!this.bones) return;
    for (const [name, bone] of this.bones) {
      const p = this.pose.get(name);
      if (p) bone.quaternion.copy(p.quaternion);
    }
    const hips = this.bones.get('Hips');
    if (hips) {
      const k = this.hipsRest.y > 0 ? this.bodyHipsRest.y / this.hipsRest.y : 1;
      const off = this.pose.get('Hips').position.clone().sub(this.hipsRest);
      hips.position.copy(this.bodyHipsRest).addScaledVector(off, k);
    }
    if (this.clipWeight > 0) this._clearance(this.clipWeight, this.armSides);
    this.groundShift = 0;
    if (hips && this.grounding && this.clipWeight > 0 && this.source.size) this._ground(hips);
  }

  /**
   * Grounding correction on top of the documented Hips rule. The rule scales the Hips offset by
   * the hips-height ratio, but a body whose thigh/shin proportions differ from the animation
   * skeleton's (short or long legs, the male body) still sinks or floats by 1-3 cm at contact. So
   * the same foot-contact proxy (lowest of ankle / toe joint / heel / toe-tip height above its rest height) is
   * computed by FK on the animation skeleton and on the body, and the Hips height is shifted so
   * the body's proxy equals the source's (scaled): planted feet stay planted, flight phases keep
   * their (scaled) height.
   */
  _ground(hips) {
    // source skeleton: the dominant clip's own rest skeleton (per-sex clips), else the file's nodes
    const own = this.sources[this.groundSource];
    const rest = own ? own.hipsRest : this.hipsRest;
    const local = own ? own.local : this.source;
    const k = rest.y > 0 ? this.bodyHipsRest.y / rest.y : 1;
    // the Hips track is stored in the file's frame: back to the source skeleton's frame
    _hp.copy(this.pose.get('Hips').position).sub(this.hipsRest).multiplyScalar(rest.y / this.hipsRest.y).add(rest);
    const src = contact(_hp, (n) => local.get(n), (n) => this.pose.get(n)?.quaternion, rest.y);
    const srcRest = contact(rest, (n) => local.get(n), null, rest.y);
    const body = contact(hips.position, (n) => this.bones.get(n)?.position, (n) => this.bones.get(n)?.quaternion, this.bodyHipsRest.y);
    const bodyRest = contact(this.bodyHipsRest, (n) => this.bones.get(n)?.position, null, this.bodyHipsRest.y);
    if ([src, srcRest, body, bodyRest].some((c) => c === null)) return;
    const lowest = (h, rest) => Math.min(...h.map((y, i) => y - rest[i]));
    const lift = lowest(src, srcRest) * k - lowest(body, bodyRest);
    this.groundShift = lift;
    hips.position.y += lift;
  }

  /**
   * Outward arm angle (rad) of a clip at local time t for one arm (side 0 left, 1 right).
   * `angles.arm` is one number, a per-clip map of numbers, a per-clip map of { sides: [left, right] }
   * (one steady angle per arm: the arm fit), or of { duration, rad: [...] } phase samples
   * (k / n * duration), interpolated periodically (Catmull-Rom, never below 0).
   */
  armAngle(id, t = 0, angles = this.angles, side = 0) {
    const a = typeof angles.arm === 'number' ? angles.arm : angles.arm?.[id];
    if (typeof a === 'number' || !a) return a ?? 0;
    if (a.sides) return a.sides[side] ?? 0;
    const n = a.rad.length;
    const x = ((((t / a.duration) % 1) + 1) % 1) * n;
    const k = Math.floor(x);
    const u = x - k;
    const p = (j) => a.rad[(k + j + n) % n];
    const v = 0.5 * ((2 * p(0)) + (-p(-1) + p(1)) * u + (2 * p(-1) - 5 * p(0) + 4 * p(1) - p(2)) * u * u
      + (-p(-1) + 3 * p(0) - 3 * p(1) + p(2)) * u * u * u);
    return Math.max(0, v);
  }

  _clearance(weight, arms) {
    const get = (n) => this.bones.get(n);
    for (const side of ['Left', 'Right']) {
      const armWeighted = arms[side === 'Left' ? 0 : 1];
      const s = side === 'Left' ? 1 : -1; // +X is the body's left: outward = +Z turn on the left
      const arm = get(`${side}Arm`);
      const fore = get(`${side}ForeArm`);
      if (arm && fore && armWeighted > 0) {
        // Full while the upper arm hangs, fading out as it rises towards horizontal / overhead.
        _dir.copy(fore.position).applyQuaternion(modelQuat(arm, _q)).normalize();
        const hang = THREE.MathUtils.smoothstep(-_dir.y, 0.15, 0.6);
        if (hang > 0) arm.quaternion.premultiply(_off.setFromAxisAngle(Z, s * armWeighted * hang));
      }
      const up = get(`${side}UpLeg`);
      const knee = get(`${side}Leg`);
      const foot = get(`${side}Foot`);
      if (up && knee && foot && this.angles.leg > 0) {
        // Turn the thigh out about the hips' forward axis; keep the foot's own orientation so the
        // sole stays flat: Qf' = C⁻¹ Off⁻¹ C Qf with C = Qu Ql (before the turn).
        const c = _q.copy(up.quaternion).multiply(knee.quaternion);
        _off.setFromAxisAngle(Z, s * this.angles.leg * weight);
        up.quaternion.premultiply(_off);
        _inv.copy(c).invert().multiply(_off.invert()).multiply(c);
        foot.quaternion.premultiply(_inv);
      }
    }
  }
}

const LEG = ['UpLeg', 'Leg', 'Foot', 'ToeBase'];
const _fq = new THREE.Quaternion();
const _fp = new THREE.Vector3();
const _ft = new THREE.Vector3();

const SOLE = { Foot: -0.045, ToeBase: 0.045 }; // m: heel behind the ankle, toe tip ahead of the ball (WP15)
const _fs = new THREE.Vector3();

/**
 * Foot-contact proxy of a skeleton: FK from the Hips down both legs (local positions `pos(name)`,
 * local rotations `rot(name)`, identity when `rot` is null); returns, per leg, the heights of the
 * Foot / ToeBase joints and of two sole points riding on them (a heel point under the ankle and a
 * toe-tip point under / ahead of the ball, both on the floor in the rest pose; `restHipsY` gives
 * the joints' rest heights). The sole points make heel strike / toe-off count for bodies whose
 * shin / foot proportions differ from the clip's skeleton. null when a joint is missing.
 */
function contact(hipsPos, pos, rot, restHipsY) {
  const out = [];
  for (const side of ['Left', 'Right']) {
    _fp.copy(hipsPos);
    _fq.identity();
    let ry = restHipsY;
    if (rot) _fq.copy(rot('Hips'));
    for (const j of LEG) {
      const name = side + j;
      const p = pos(name);
      if (!p) return null;
      _fp.add(_ft.copy(p).applyQuaternion(_fq));
      ry += p.y;
      if (rot) _fq.multiply(rot(name));
      if (j === 'Foot' || j === 'ToeBase') {
        out.push(_fp.y);
        out.push(_fs.set(0, -ry, SOLE[j]).applyQuaternion(_fq).add(_fp).y);
      }
    }
  }
  return out;
}

/** Rotation of `bone` in model space (product of local rotations up the bone chain). */
function modelQuat(bone, target) {
  target.copy(bone.quaternion);
  for (let p = bone.parent; p?.isBone; p = p.parent) target.premultiply(p.quaternion);
  return target;
}
