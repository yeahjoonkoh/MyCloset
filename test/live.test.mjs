// Live cloth simulation (WP21): node test/live.test.mjs  (exit code 1 on failure)
// 1. Moving colliders on a proxy: a capsule "arm" (skinned to LeftArm) sweeps through a hanging
//    sheet (translating, then rotating, up to 3 m/s): no particle passes through it, the sheet is
//    pushed along; a sheet resting on a capsule "torso" (Hips) is carried when the torso moves.
// 2. Real default body (female M, drape from test/lib/body.mjs) with a looping synthetic walk + arm
//    swing for 10 s: finite, no watchdog trip, no particle deeper than tolerance, stretch bounded.
// 3. Watchdog: an injected NaN trips it and the cloth is re-dressed (finite again).
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/${p}`).href);
const { buildCloth } = await mod('src/cloth/solver.js');
const { buildSdf } = await mod('src/cloth/sdf.js');
const { Collider } = await mod('src/cloth/collider.js');
const { LiveSim } = await mod('src/cloth/live.js');
const { identityPose } = await mod('src/cloth/clusters.js');

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };

/** Closed capsule mesh along x from a to a + len (radius r), normals outward. */
function capsule(a, len, r, nu = 24, nv = 24) {
  const P = [], N = [], T = [];
  const rows = [];
  for (let j = 0; j <= nv; j++) { // profile: hemisphere, cylinder, hemisphere
    const t = j / nv;
    let x, rr, nx;
    if (t < 0.25) { const th = (t / 0.25) * (Math.PI / 2); x = -r * Math.cos(th); rr = r * Math.sin(th); nx = -Math.cos(th); }
    else if (t > 0.75) { const th = ((t - 0.75) / 0.25) * (Math.PI / 2); x = len + r * Math.sin(th); rr = r * Math.cos(th); nx = Math.sin(th); }
    else { x = ((t - 0.25) / 0.5) * len; rr = r; nx = 0; }
    rows.push([x, rr, nx]);
  }
  for (const [x, rr, nx] of rows) for (let i = 0; i < nu; i++) {
    const ph = (2 * Math.PI * i) / nu, cy = Math.cos(ph), cz = Math.sin(ph), s = Math.sqrt(Math.max(0, 1 - nx * nx));
    P.push(a[0] + x, a[1] + rr * cy, a[2] + rr * cz); N.push(nx, s * cy, s * cz);
  }
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const p = j * nu + i, q = j * nu + ((i + 1) % nu);
    T.push(p, q, p + nu, q, q + nu, p + nu);
  }
  return { pos: Float32Array.from(P), nrm: Float32Array.from(N), tris: Uint32Array.from(T) };
}

/** Flat square sheet (2 cm grid) as a pattern, placed by f(i, j) -> [x, y, z]. */
function sheet(nx, ny, f) {
  const V = [], T = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) V.push(2 * i, -2 * j);
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i; T.push(a, a + nx, a + 1, a + 1, a + nx, a + nx + 1); }
  const G = { h: 2, pattern: { pieces: {} }, mesh: { vertexCount: nx * ny, vertices: Float64Array.from(V), triangles: Int32Array.from(T), seams: [], pieceOrder: [], offsets: {}, pieces: {}, vertexPiece: new Int32Array(nx * ny) } };
  const X = new Float64Array(3 * nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) X.set(f(i, j), 3 * (j * nx + i));
  return buildCloth(G, X);
}

/** LiveSim on a proxy body whose vertices all follow one bone. */
function proxySim(body, bone, cloth) {
  const names = ['Hips', 'LeftArm'], nv = body.pos.length / 3;
  const index = new Uint16Array(4 * nv), weight = new Float32Array(4 * nv);
  for (let v = 0; v < nv; v++) { index[4 * v] = bone; weight[4 * v] = 1; }
  const sdf = buildSdf(body.pos, body.nrm, body.tris, { cell: 0.5, band: 1.5 });
  const coll = new Collider(body, { index, weight }, names, new Float32Array(6), { sdf });
  const n = cloth.n, SI = new Uint16Array(4 * n), SW = new Float32Array(4 * n);
  for (let i = 0; i < n; i++) SW[4 * i] = 1; // the cloth is carried by Hips (still)
  const sim = new LiveSim({ D: { cloth, self: () => {} } }, coll, { SI, SW }, names, { dressFrames: 1 });
  sim.adapt = false;
  return { sim, coll, B: identityPose(2) };
}

// 1a. capsule arm (radius 4 cm, 30 cm long) sweeps through a hanging 40 x 40 cm sheet at z = 0
{
  const arm = capsule([-15, 100, -12], 30, 4);
  const c = sheet(21, 21, (i, j) => [-20 + 2 * i, 120 - 2 * j, 0]);
  for (let i = 0; i < 21; i++) c.w[i] = 0; // top row pinned
  const { sim, coll, B } = proxySim(arm, 1, c);
  let worst = 9, frames = 0, T = 0, side = 0;
  const run = (n, f) => { for (let k = 0; k < n; k++) { f(k); T += 1 / 60; sim.pose(T, B); frames++; worst = Math.min(worst, sim.stats().minDistCm); } };
  sim.pose(0, B);
  run(30, () => {}); // settle
  run(60, (k) => { B[23] = Math.min(22, (k + 1) * 5); }); // translate +z at 3 m/s by 22 cm (axis to z = +10)
  // particles in the arm's path must all be on its far side (pushed along), none left behind inside
  for (let i = 0; i < c.n; i++) { const y = c.x[3 * i + 1]; if (Math.abs(y - 100) < 3 && Math.abs(c.x[3 * i]) < 12) side = Math.max(side, -(c.x[3 * i + 2] - 10)); }
  check(worst > -0.5 && side < 4.5 && sim.trips === 0, `translating arm (3 m/s) into a hanging sheet: deepest ${(-Math.min(0, worst)).toFixed(2)} cm inside (< 0.5), the sheet in its path pushed along (rear-most ${side.toFixed(1)} cm behind the arm axis, radius 4), ${sim.trips} watchdog trips`);
  // 1b. rotate it back down through the sheet about its head (swing, tip speed ~3 m/s)
  worst = 9;
  run(60, (k) => {
    const a = Math.min(1, (k + 1) / 40) * 1.2, ca = Math.cos(a), sa = Math.sin(a), h = [-15, 100, -12];
    B.set([ca, 0, sa, 0, 0, 1, 0, 0, -sa, 0, ca, 22], 12); // rotation about y, then the head pivot
    B[15] = h[0] - (ca * h[0] + sa * h[2]); B[23] = 22 + h[2] - (-sa * h[0] + ca * h[2]);
  });
  check(worst > -0.5 && c.x.every(Number.isFinite), `rotating arm swing: deepest ${(-Math.min(0, worst)).toFixed(2)} cm inside (< 0.5), finite after ${frames} frames`);
}

// 1c. sheet lying on a horizontal capsule "torso" (radius 10 cm) is carried when it translates
{
  const torso = capsule([-25, 100, 0], 50, 10);
  const c = sheet(21, 11, (i, j) => [-20 + 2 * i, 110.5, -10 + 2 * j]);
  const { sim, B } = proxySim(torso, 0, c);
  let T = 0, worst = 9;
  sim.pose(0, B);
  for (let k = 0; k < 60; k++) { T += 1 / 60; sim.pose(T, B); } // drape over it
  const mean = () => { let s = 0; for (let i = 0; i < c.n; i++) s += c.x[3 * i]; return s / c.n; };
  const m0 = mean();
  for (let k = 0; k < 90; k++) { T += 1 / 60; B[3] = Math.min(30, 0.5 * (k + 1)); sim.pose(T, B); worst = Math.min(worst, sim.stats().minDistCm); } // 30 cm at 30 cm/s
  const moved = mean() - m0;
  check(moved > 24 && worst > -0.5, `cloth resting on a moving torso is carried: moved ${moved.toFixed(1)} of 30 cm, deepest ${(-Math.min(0, worst)).toFixed(2)} cm inside`);
}

// 2. real body, long run with a looping synthetic pose
const { bodyLoader } = await mod('test/lib/body.mjs');
const { poser, quat } = await mod('test/lib/pose.mjs');
const { prepareShape, prepareBodyFit } = await mod('src/garmentMesh.js');
const { clothBodyInput } = await mod('src/cloth/bodyInput.js');
const { DrapeJob } = await mod('src/cloth/job.js');
const { clothSkin } = await mod('src/cloth/skinWeights.js');
const L = await bodyLoader(root);
const b = await L.body('female', 163, 68);
const S = prepareShape(b), F = prepareBodyFit(S, b);
const inp = clothBodyInput(S, F, { ...b, garment: L.garment, size: 'M' });
const J = new DrapeJob({ garment: L.garment, size: 'M', h: 2, body: { ...inp, key: 'f' } });
while (!J.done) J.advance(10);
const R = J.finish();
const k = 100 * b.scale, heads = new Float32Array(3 * b.boneNames.length);
b.boneNames.forEach((nm, i) => { for (let q = 0; q < 3; q++) heads[3 * i + q] = b.heads[nm][q] * k; });
const coll = new Collider(inp, { index: b.skinIndex, weight: b.skinWeight }, b.boneNames, heads, { sdf: J.D.sdf });
const skin = clothSkin(R.bind, inp.tris, J.D.cloth.rep, { SI: b.skinIndex, SW: b.skinWeight, names: b.boneNames });
const sim = new LiveSim(J, coll, skin, b.boneNames, { u0: R.x, G: J.D.G });
sim.adapt = false;
const pose = poser(b, L.bodies.bodies.female.skeleton);
const walk = (t) => { const w = 2 * Math.PI * t;
  return [{ LeftUpLeg: quat([1, 0, 0], -0.45 * Math.sin(w)), RightUpLeg: quat([1, 0, 0], 0.45 * Math.sin(w)),
    LeftLeg: quat([1, 0, 0], 0.5 * Math.max(0, Math.sin(w + 1))), RightLeg: quat([1, 0, 0], 0.5 * Math.max(0, -Math.sin(w + 1))),
    LeftArm: quat([1, 0, 0], 0.5 * Math.sin(w)), RightArm: quat([1, 0, 0], -0.5 * Math.sin(w)),
    LeftForeArm: quat([1, 0, 0], -0.4), RightForeArm: quat([1, 0, 0], -0.4), Spine: quat([0, 1, 0], 0.12 * Math.sin(w)) }, [0, 2 * Math.cos(2 * w), 0]]; };
const B = new Float64Array(12 * b.boneNames.length);
let worst = 9, maxEdge = 0, msSum = 0, frames = 0;
const t0 = performance.now();
for (let f = 0; f <= 600; f++) {
  const [r, h] = walk(f / 60); pose(r, h, B); sim.pose(f / 60, B);
  const s = sim.stats();
  if (f > 30) { worst = Math.min(worst, s.minDistCm); maxEdge = Math.max(maxEdge, s.maxEdgeStretch); msSum += s.simMs; frames++; }
}
const wall = performance.now() - t0;
check(sim.c.x.every(Number.isFinite) && sim.trips === 0, `female M, 10 s looping walk + arm swing: finite, ${sim.trips} watchdog trips (${sim.lastTrip || 'none'})`);
check(worst > -1.0, `no particle deeper than 1 cm inside the animated body (deepest ${(-Math.min(0, worst)).toFixed(2)} cm; skin offset ${sim.P.thickness} cm)`);
check(maxEdge < 1.0, `largest single edge stretch ${(100 * maxEdge).toFixed(0)} % (< 100 %; a few pinched underarm / hem edges)`);
console.log(`     ${sim.n} particles, ${sim.substeps} substeps: ${(msSum / frames).toFixed(1)} ms per 1/60 s frame (node, one thread), wall ${(wall / 601).toFixed(1)} ms`);

// 3. watchdog
sim.inject = 'nan';
const trips0 = sim.trips;
for (let f = 601; f < 640; f++) { const [r, h] = walk(f / 60); pose(r, h, B); sim.pose(f / 60, B); }
check(sim.trips === trips0 + 1 && sim.c.x.every(Number.isFinite) && !sim.failed, `injected NaN trips the watchdog once (${sim.lastTrip}) and the cloth is re-dressed (finite, not failed)`);

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
