// Spring integrator check: node test/spring.test.mjs  (exit code 1 on failure)
// An anchor bobs like a running torso (vertical sine, 2.7 Hz, 4 cm) for 3 s, then stops. The
// springs are stepped at 30 / 60 / 144 fps and with a 1 s frame hitch; checks: bounded offsets,
// similar peaks at every frame rate, exact zero after settling, no drift with a constant-velocity
// anchor, no explosion after a teleport.
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const { Springs } = await import(pathToFileURL(`${root}/src/spring.js`).href);

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };

const PARAMS = [
  { hz: 2.6, zeta: 0.22, gain: 0.8 },  // belly-like
  { hz: 5.0, zeta: 0.45, gain: 0.5 },  // thigh-like
];
const anchor = (t) => {
  const y = t < 3 ? 0.04 * Math.sin(2 * Math.PI * 2.7 * t) : 0;
  return [t < 3 ? 0.1 * Math.sin(t) : 0.1 * Math.sin(3), 1 + y, 0, 0.2, 0.8 + y * 0.5, 0];
};

/** Run `frames` (list of dt) and return { peak (m), final state magnitude, settledAt (s) }. */
function run(frames) {
  const s = new Springs(PARAMS);
  let t = 0;
  let peak = 0;
  let settledAt = null;
  let bad = false;
  for (const dt of frames) {
    t += dt;
    s.step(dt, anchor(t));
    for (const v of s.x) { if (!Number.isFinite(v)) bad = true; peak = Math.max(peak, Math.abs(v)); }
    if (t > 3 && s.atRest && settledAt === null) settledAt = t;
    if (!s.atRest) settledAt = null;
  }
  const final = Math.max(...s.x.map(Math.abs), ...s.u.map(Math.abs));
  return { peak, final, settledAt, bad };
}

const frames = (fps, seconds) => Array.from({ length: Math.round(fps * seconds) }, () => 1 / fps);
const res = {};
for (const fps of [30, 60, 144]) {
  const r = run(frames(fps, 8));
  res[fps] = r;
  check(!r.bad && r.peak > 0.002 && r.peak < 0.08, `${fps} fps: bounded, peak ${(r.peak * 100).toFixed(2)} cm`);
  check(r.final === 0 && r.settledAt !== null && r.settledAt < 7, `${fps} fps: returns to exactly 0 (settled at ${r.settledAt?.toFixed(2)} s)`);
}
const spread = Math.max(res[30].peak, res[60].peak, res[144].peak) / Math.min(res[30].peak, res[60].peak, res[144].peak);
check(spread < 1.15, `frame-rate independent: peak ratio 30/60/144 fps ${spread.toFixed(3)}`);

// 1 s hitch in the middle of the motion
const hitch = [...frames(60, 1.5), 1.0, ...frames(60, 5.5)];
const rh = run(hitch);
check(!rh.bad && rh.peak < 0.12, `1 s hitch: bounded, peak ${(rh.peak * 100).toFixed(2)} cm`);
check(rh.final === 0, '1 s hitch: returns to exactly 0');

// constant velocity anchor: no offset (no drift)
{
  const s = new Springs(PARAMS);
  let t = 0;
  let peak = 0;
  for (let i = 0; i < 600; i++) {
    t += 1 / 60;
    s.step(1 / 60, [0.5 * t, 1, 0, 0, 1, 0.3 * t]);
    if (i > 2) peak = Math.max(peak, ...s.x.map(Math.abs));
  }
  check(peak < 1e-9, `constant-velocity anchor: no drift (max ${peak.toExponential(1)} m)`);
}

// teleport (body change) with skipImpulse, and without it the clamp keeps it bounded
{
  const s = new Springs(PARAMS);
  s.step(1 / 60, [0, 1, 0, 0, 1, 0]);
  s.step(1 / 60, [0, 1, 0, 0, 1, 0]);
  s.skipImpulse();
  s.step(1 / 60, [0.3, 1.2, 0, 0.3, 1.2, 0]);
  let peak = 0;
  for (let i = 0; i < 60; i++) { s.step(1 / 60, [0.3, 1.2, 0, 0.3, 1.2, 0]); peak = Math.max(peak, ...s.x.map(Math.abs)); }
  check(peak === 0, 'teleport with skipImpulse: no kick');
  const s2 = new Springs(PARAMS);
  s2.step(1 / 60, [0, 1, 0, 0, 1, 0]);
  s2.step(1 / 60, [0, 1, 0, 0, 1, 0]);
  let p2 = 0;
  for (let i = 0; i < 300; i++) {
    s2.step(1 / 60, i === 0 ? [5, 1, 0, 5, 1, 0] : [5, 1, 0, 5, 1, 0]);
    for (const v of s2.x) p2 = Math.max(p2, Math.abs(v));
  }
  check(p2 < 0.12 && s2.atRest, `teleport without skip: bounded (${(p2 * 100).toFixed(1)} cm) and settles`);
}

console.log(fails ? `FAILURES: ${fails}` : 'ALL PASS');
process.exitCode = fails ? 1 : 0;
