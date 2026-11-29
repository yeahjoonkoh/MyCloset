// Garment fit math + T-shirt geometry check: node test/garment.test.mjs  (exit code 1 on failure)
// 1. Pure fit math (src/garmentFit.js): hull perimeter, offset perimeter identity (P + 2*pi*d),
//    polar radii / perimeter, cloth solve (perimeter = garment girth, or strain when tighter),
//    path lengths, verdicts and the continuous fit index.
// 2. Size chart (public/garments/tshirt.json): every size complete, grading monotone.
// 3. Real bodies (GLB + solver): the recommendation never goes down as the body gets bigger,
//    the shirt geometry is finite, the cloth is never inside the body outline, recompute time.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const F = await mod('garmentFit.js');
const { prepareShape, prepareBodyFit, fitSizes, computeShirt } = await mod('garmentMesh.js');
const { prepareBody, solveBody } = await mod('solver.js');
const { estimate } = await mod('estimator.js');
const { prepareSkeleton, jointHeads } = await mod('skeleton.js');
const json = (p) => JSON.parse(readFileSync(`${root}/public/${p}`));
const garment = json('garments/tshirt.json');
const bodies = json('mannequin/bodies.json');
const est = json('mannequin/estimator.json');

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const TAU = 2 * Math.PI;

// 1. pure math
const square = [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5], [0.2, 0.7]];
const hull = F.convexHull(square);
check(hull.length === 4 && near(F.polygonPerimeter(hull), 4, 1e-12), `convex hull of a square + inner points: ${hull.length} corners, perimeter ${F.polygonPerimeter(hull)}`);
const blob = Array.from({ length: 40 }, (_, i) => { const a = (TAU * i) / 40; return [0.12 * Math.cos(a) + 0.03 * Math.cos(3 * a), 0.09 * Math.sin(a)]; });
const bh = F.convexHull(blob);
for (const d of [0.005, 0.02, 0.06]) {
  const p = F.offsetPolygonPerimeter(bh, d, 256);
  check(near(p, F.polygonPerimeter(bh) + TAU * d, 1e-5), `offset identity: P(hull + ${d}) = P + 2*pi*d (${p.toFixed(6)} vs ${(F.polygonPerimeter(bh) + TAU * d).toFixed(6)})`);
}
const circle = Array.from({ length: 360 }, (_, i) => [0.15 * Math.cos((TAU * i) / 360), 0.15 * Math.sin((TAU * i) / 360)]);
const rr = F.polarRadii(F.convexHull(circle), 0, 0, 128);
check(rr && Math.max(...rr) <= 0.15 + 1e-9 && Math.min(...rr) > 0.1499, 'polar radii of a circle hull = its radius');
check(near(F.polarPerimeter(rr), TAU * 0.15, 0.001), `polar perimeter of a circle ${F.polarPerimeter(rr).toFixed(5)} ~ 2*pi*r ${(TAU * 0.15).toFixed(5)}`);
check(F.polarRadii(F.convexHull(circle), 0.5, 0, 16) === null, 'polar radii: centre outside the hull -> null');
// cloth solve
const floor = Float64Array.from(rr, (r, j) => r * (1 + 0.15 * Math.cos((2 * TAU * j) / 128)));
const pf = F.polarPerimeter(floor);
for (const extra of [0.02, 0.1]) {
  const s1 = F.solveCloth(floor, pf + extra);
  check(near(F.polarPerimeter(s1.r), pf + extra, 1e-6) && s1.strain === 0 && s1.r.every((r, j) => r >= floor[j]), `solveCloth uniform: perimeter = target (+${extra * 100} cm), never inside the floor`);
  check(near(s1.lambda, extra / TAU, 0.002), `offset ~ ease / 2pi: lambda ${s1.lambda.toFixed(4)} vs ${(extra / TAU).toFixed(4)}`);
  const prev = Float64Array.from(floor, (r) => r + 0.03);
  const s2 = F.solveCloth(floor, pf + extra, { prev, k: 0.01 });
  check(near(F.polarPerimeter(s2.r), pf + extra, 1e-6) && s2.r.every((r, j) => r >= floor[j] - 1e-12), `solveCloth hanging: perimeter = target (+${extra * 100} cm), never inside the floor`);
  const wg = Float64Array.from(floor, (_, j) => 0.25 + 0.75 * (0.5 - 0.5 * Math.sin((TAU * j) / 128)));
  const s3 = F.solveCloth(floor, pf + extra, { w: wg });
  check(near(F.polarPerimeter(s3.r), pf + extra, 1e-6), 'solveCloth weighted (sleeve gravity): perimeter = target');
}
const tight = F.solveCloth(floor, pf - 0.05);
check(near(tight.strain, 0.05, 1e-9) && tight.r.every((r, j) => r === floor[j]), 'solveCloth tighter than the body: sits on the floor, strain = 5 cm');
// paths
const prof = [[1.4, 0], [1.3, 0.1], [1.0, 0.1], [0.8, 0.05]];
check(near(F.pathLength(prof), Math.hypot(0.1, 0.1) + 0.3 + Math.hypot(0.2, 0.05), 1e-12), 'pathLength of a polyline');
const yL = F.yAtPathLength(prof, Math.hypot(0.1, 0.1) + 0.1);
check(near(yL, 1.2, 1e-12) && F.yAtPathLength(prof, 5) === null, `yAtPathLength walks the profile (${yL})`);
check(near(F.pathLengthToY(prof, 1.2), Math.hypot(0.1, 0.1) + 0.1, 1e-12), 'pathLengthToY is its inverse');
// verdicts / fit index
const t = { snug: -5, regular: 4, loose: 16, oversized: 26 };
check([-6, -1, 5, 17, 30].map((e) => F.verdictIndex(e, t)).join() === '0,1,2,3,4', 'verdict classes: too tight / snug / regular / loose / oversized');
let mono = true;
for (let e = -30, prev = -Infinity; e <= 50; e += 0.25) { const f = F.fitIndex(e, t); if (f < prev - 1e-12) mono = false; prev = f; }
check(mono && near(F.fitIndex(10, t), 0, 1e-12) && F.fitIndex(-30, t) <= -2 && F.fitIndex(50, t) >= 2, 'fit index monotone, 0 in the middle of regular, beyond +-2 at the extremes');
const spec = F.sizeSpec(garment, 'M');
const rf = F.regionFit(garment, spec, { chest: 95, waist: 86, hem: 103, shoulder: 34, sleeve: 26, lengthIdeal: 65 });
check(near(rf.chest.ease, 7, 1e-9) && rf.chest.verdict === 'regular' && rf.hem.verdict === 'snug', `regionFit: chest +${rf.chest.ease} ${rf.chest.verdict}, hem ${rf.hem.ease} ${rf.hem.verdict} (stretch ${garment.fabric.stretch})`);

// 2. size chart
const fields = ['chest', 'waist', 'hem', 'length', 'shoulder', 'sleeve', 'sleeveOpening', 'bicep', 'neckWidth', 'neckDropFront'];
check(garment.sizes.every((s) => fields.every((f) => Number.isFinite(s[f]))), `every size has ${fields.join(', ')}`);
check(fields.every((f) => garment.sizes.every((s, i) => i === 0 || s[f] >= garment.sizes[i - 1][f])), 'grading is monotone XS -> XXL');
check(garment.sizes.every((s) => garment.levels.chestBelowHps[s.id] && garment.levels.waistBelowHps[s.id]), 'chest / waist levels for every size');

// 3. real bodies
const meshes = {};
async function load(sex) {
  if (meshes[sex]) return meshes[sex];
  const b = readFileSync(`${root}/public/mannequin/${bodies.bodies[sex].model}`);
  const g = await new GLTFLoader().parseAsync(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), '');
  let mesh;
  g.scene.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });
  const geo = mesh.geometry;
  const S = prepareShape({ index: geo.index.array, basePos: geo.attributes.position.array, skinIndex: geo.attributes.skinIndex.array,
    skinWeight: geo.attributes.skinWeight.array, boneNames: mesh.skeleton.bones.map((x) => x.name), landmarks: bodies.bodies[sex].landmarks });
  return (meshes[sex] = { mesh, S });
}
async function bodyInputs(sex, h, w, size = 'M') {
  const { mesh, S } = await load(sex);
  const B = bodies.bodies[sex], model = prepareBody(B);
  const sol = solveBody(model, h, estimate(est, sex, B, h, w).values);
  const geo = mesh.geometry, n = geo.attributes.position.count;
  const rest = Float32Array.from(geo.attributes.position.array), normals = Float32Array.from(geo.attributes.normal.array);
  for (const [name, wt] of Object.entries(sol.influences)) {
    if (!wt) continue;
    const k = mesh.morphTargetDictionary[name];
    const dp = geo.morphAttributes.position[k].array, dn = geo.morphAttributes.normal[k].array;
    for (let i = 0; i < 3 * n; i++) { rest[i] += wt * dp[i]; normals[i] += wt * dn[i]; }
  }
  for (let i = 0; i < 3 * n; i += 3) { const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]); normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l; }
  const skel = prepareSkeleton(B);
  const hd = jointHeads(skel, sol.influences);
  return { S, inp: { rest, normals, heads: Object.fromEntries(skel.names.map((nm, i) => [nm, hd[i]])), scale: sol.scale, size, garment,
    skinIndex: geo.attributes.skinIndex.array, skinWeight: geo.attributes.skinWeight.array,
    bodyChestCm: sol.derived.bust ?? sol.predicted.chest, bodyWaistCm: sol.predicted.waist } };
}
const ids = garment.sizes.map((s) => s.id);
for (const [sex, h, ws] of [['female', 163, [45, 55, 65, 75, 85, 95, 110, 125]], ['male', 176, [55, 65, 75, 86, 100, 115, 135, 150]]]) {
  const recs = [];
  for (const w of ws) {
    const { S, inp } = await bodyInputs(sex, h, w);
    const Fb = prepareBodyFit(S, inp);
    const fits = fitSizes(S, Fb, inp);
    recs.push(F.recommendSize(garment, Object.fromEntries(Object.entries(fits).map(([k, v]) => [k, v.regions]))).size);
  }
  const idx = recs.map((r) => ids.indexOf(r));
  check(idx.every((x, i) => i === 0 || x >= idx[i - 1]), `${sex} ${h} cm, ${ws.join('/')} kg -> ${recs.join(' ')} (never smaller for a bigger body)`);
}
for (const [sex, h, w] of [['female', 163, 68], ['male', 176, 86], ['female', 160, 95], ['male', 190, 65]]) {
  for (const size of ['XS', 'M', 'XXL']) {
    const { S, inp } = await bodyInputs(sex, h, w, size);
    const t0 = performance.now();
    const Fb = prepareBodyFit(S, inp);
    fitSizes(S, Fb, inp);
    const r = computeShirt(S, Fb, inp);
    const ms = performance.now() - t0;
    const finite = [r.pos, r.nrm, r.edges, r.tube.pos, r.tube.nrm, r.tube.skinWeight].every((a) => a.every(Number.isFinite));
    const wsum = Array.from({ length: r.tube.count }, (_, i) => r.tube.skinWeight.slice(4 * i, 4 * i + 4).reduce((a, b) => a + b, 0));
    // cloth outside the body outline: the tube (rest pose) against the band hulls
    let inside = 0;
    const T = Fb.Th, u = 0.01 / inp.scale;
    for (let i = 0; i < r.tube.count; i += 7) {
      const x = r.tube.pos[3 * i], y = r.tube.pos[3 * i + 1], z = r.tube.pos[3 * i + 2] - Fb.B.zc;
      const k = Math.round((y - T.y0) / T.dh);
      if (k < 0 || k >= T.nb || i % (102) >= 100) continue; // skip the turned-up hem rows
      const j = Math.round(((Math.atan2(x, z) / TAU) * 128 + 128) % 128) % 128;
      if (Math.hypot(x, z) < T.hull[k * 128 + j] - 0.2 * u) inside++;
    }
    check(finite && wsum.every((s) => near(s, 1, 1e-4)) && inside === 0 && r.shellIndex.length > 0,
      `${sex} ${h}/${w} ${size}: finite, tube weights sum to 1, cloth never inside the body outline, ${r.shellIndex.length / 3} shell tris, ${ms.toFixed(0)} ms (hem ${r.numbers.hemFrontAboveCrotchCm.toFixed(1)} / ${r.numbers.hemBackAboveCrotchCm.toFixed(1)} cm above crotch front/back)`);
  }
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
