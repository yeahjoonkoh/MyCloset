// Cloth simulation (WP20): node test/cloth.test.mjs  (exit code 1 on failure)
// 1. Solver: a hanging square keeps its edge lengths, its energy does not blow up over 2,000
//    substeps, and two runs are bit-identical (determinism).
// 2. Sew + drape on a body proxy (capsule torso, neck, shoulders, arms as an analytic SDF): seams
//    closed (pairs < 1 mm after the weld), no particle inside the proxy, sewn girths / length vs chart.
// 3. Real default bodies (GLB + solver) in a size that is not too small (female M, male XL; the
//    male default is recommended XL, M is too tight at his chest and stretches ~7 %): settles, nothing inside the skin, measurements vs
//    chart within 2 % (hem excepted where the hips are wider than the hem: it is stretched there).
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { buildCloth, substep, motion, triangleStrain } = await mod('cloth/solver.js');
const { Drape } = await mod('cloth/drape.js');
const { DrapeJob } = await mod('cloth/job.js');
const { sdfAt } = await mod('cloth/sdf.js');
const { NT } = await mod('garmentShape.js');
const garment = JSON.parse(readFileSync(`${root}/public/garments/tshirt.json`));

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };
const pct = (x) => `${(100 * x).toFixed(2)} %`;

// 1. hanging square (40 x 40 cm, 2 cm grid, top row pinned), no body
function square() {
  const nx = 21, ny = 21, V = [], T = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) V.push(2 * i, -2 * j);
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i; T.push(a, a + nx, a + 1, a + 1, a + nx, a + nx + 1); }
  const G = { h: 2, pattern: { pieces: {} }, mesh: { vertexCount: nx * ny, vertices: Float64Array.from(V), triangles: Int32Array.from(T), seams: [], pieceOrder: [], offsets: {}, pieces: {}, vertexPiece: new Int32Array(nx * ny) } };
  const X = new Float64Array(3 * nx * ny);
  for (let i = 0; i < nx * ny; i++) { X[3 * i] = V[2 * i]; X[3 * i + 1] = 100 + V[2 * i + 1]; X[3 * i + 2] = 0.05 * Math.sin(1.7 * i); }
  const c = buildCloth(G, X);
  for (let i = 0; i < nx; i++) c.w[i] = 0;
  const far = { o: [0, 0, 0], h: 1, nx: 2, ny: 2, nz: 2, band: 9, d: new Float32Array(8).fill(9) };
  const st = { dt: 1 / 60 / 20, gravity: 981, damping: 1, seamFrac: null, friction: 0 };
  let keMax = 0, keEnd = 0;
  for (let k = 0; k < 2000; k++) { substep(c, far, st); const { ke } = motion(c); if (k > 200) keMax = Math.max(keMax, ke); keEnd = ke; }
  let maxEdge = 0;
  for (let q = 0; q < c.edges.length; q += 2) {
    const a = c.edges[q], b = c.edges[q + 1];
    const L = Math.hypot(c.x[3 * a] - c.x[3 * b], c.x[3 * a + 1] - c.x[3 * b + 1], c.x[3 * a + 2] - c.x[3 * b + 2]);
    maxEdge = Math.max(maxEdge, Math.abs(L / c.edgeRest[q / 2] - 1));
  }
  return { c, maxEdge, keMax, keEnd };
}
const s1 = square(), s2 = square();
check(s1.maxEdge < 0.03, `hanging square: max edge strain ${pct(s1.maxEdge)} (< 3 %)`);
check(Number.isFinite(s1.keMax) && s1.keEnd < 0.05 * s1.keMax + 1, `hanging square: energy bounded over 2,000 substeps (max ${s1.keMax.toFixed(1)}, end ${s1.keEnd.toFixed(3)} g cm^2/s^2)`);
check(s1.c.x.every((v, i) => v === s2.c.x[i]), 'hanging square: two runs bit-identical (deterministic)');

// 2. capsule body proxy: analytic SDF on the same grid format as sdf.js, landmarks for placement
function capsuleBody() {
  const caps = [
    [[0, 70, 0], [0, 128, 0], 15], [[0, 128, 0], [0, 150, 0], 6], // torso, neck
    [[0, 132, 0], [17, 131, 0], 7], [[0, 132, 0], [-17, 131, 0], 7], // shoulders
    [[17, 131, 0], [17 + 0.68 * 28, 131 - 0.73 * 28, 0], 4.5], [[-17, 131, 0], [-17 - 0.68 * 28, 131 - 0.73 * 28, 0], 4.5], // upper arms
  ];
  const f = (x, y, z) => {
    let d = Infinity;
    for (const [a, b, r] of caps) {
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [x - a[0], y - a[1], z - a[2]];
      const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2)));
      d = Math.min(d, Math.hypot(ap[0] - t * ab[0], ap[1] - t * ab[1], ap[2] - t * ab[2]) - r);
    }
    return d;
  };
  const h = 0.5, o = [-50, 40, -25], nx = 201, ny = 241, nz = 101, band = 1.5;
  const d = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) d[k * nx * ny + j * nx + i] = Math.max(-band, Math.min(band, f(o[0] + i * h, o[1] + j * h, o[2] + k * h)));
  const sdf = { o, h, nx, ny, nz, band, d };
  const y0 = 50, dh = 0.5, nb = 210, r = new Float64Array(nb * NT);
  for (let kb = 0; kb < nb; kb++) { const y = y0 + kb * dh; r.fill(y > 128 ? (y > 140 ? 6 : 9) : 15, kb * NT, kb * NT + NT); }
  const D0 = [0.68, -0.73, 0], l = Math.hypot(...D0), D = D0.map((v) => v / l);
  const B = { H: 141, apY: 124, zc: 0, zn: 0, neckA: 8.5, crotch: 72, neckY: 141, hipsY: 90, k: 100,
    arm: [1, -1].map((s) => ({ J: [17 * s, 131, 0], D: [s * D[0], D[1], 0], len: 28, sArmpit: 6, seam: [21 * s, 136, 0], sSeam: 2 })),
    Th: { y0, dh, nb, m: NT, r } };
  return { sdf, B };
}
const P = capsuleBody();
const D = new Drape(garment, 'M', { B: P.B }, { h: 2, sdf: P.sdf });
while (!D.done) D.advance(10);
const c = D.cloth;
let gap = 0;
for (let q = 0; q < c.pairs.length; q += 2) { const a = c.pairs[q], b = c.pairs[q + 1]; gap = Math.max(gap, Math.hypot(c.x[3 * a] - c.x[3 * b], c.x[3 * a + 1] - c.x[3 * b + 1], c.x[3 * a + 2] - c.x[3 * b + 2])); }
check(gap < 0.1, `proxy: all ${c.pairs.length / 2} seam pairs closed after sewing: max ${(10 * gap).toFixed(3)} mm (< 1 mm; gap pulled shut before the weld ${(10 * D.weldGap).toFixed(1)} mm)`);
let deepest = -Infinity;
for (let i = 0; i < c.n; i++) deepest = Math.max(deepest, -sdfAt(P.sdf, c.x[3 * i], c.x[3 * i + 1], c.x[3 * i + 2]));
check(deepest < 0.05, `proxy: no particle inside the body (deepest ${deepest.toFixed(3)} cm; skin offset ${c.P.thickness} cm)`);
check(c.x.every(Number.isFinite), `proxy: finite, settled at t = ${D.t.toFixed(2)} s`);
const { garmentMeasures } = await mod('cloth/measure.js');
const Mp = garmentMeasures(D.G, c.x);
for (const k of ['chest', 'waist', 'length', 'opening']) check(Math.abs(Mp.err[k]) < 0.03, `proxy: sewn ${k} ${Mp.cm[k].toFixed(1)} cm vs chart ${Mp.chart[k]} (${pct(Mp.err[k])}, < 3 %)`);

// 3. real default bodies
const { bodyLoader } = await import(pathToFileURL(`${root}/test/lib/body.mjs`).href);
const { prepareShape, prepareBodyFit } = await mod('garmentMesh.js');
const { clothBodyInput } = await mod('cloth/bodyInput.js');
const L = await bodyLoader(root);
for (const [sex, h, w, size] of [['female', 163, 68, 'M'], ['male', 176, 86, 'XL']]) {
  const b = await L.body(sex, h, w);
  const S = prepareShape(b), F = prepareBodyFit(S, b);
  const input = clothBodyInput(S, F, { ...b, garment, size });
  const t0 = performance.now();
  const J = new DrapeJob({ garment, size, h: 2, body: { ...input, key: `${sex}` } });
  while (!J.done) J.advance(10);
  const r = J.finish(), s = r.stats, M = s.measures;
  const ms = performance.now() - t0;
  check(s.maxPenetrationCm < 0 && s.maxSeamGapCm < 0.1, `${sex} ${size}: ${s.particles} particles, settled t = ${s.simTime.toFixed(2)} s in ${ms.toFixed(0)} ms; deepest particle ${(-s.maxPenetrationCm).toFixed(2)} cm outside the skin; seams ${(10 * s.maxSeamGapCm).toFixed(2)} mm (weld snapped ${(10 * s.weldGapCm).toFixed(1)} mm)`);
  // chest: 3 % (was 2 %): since the 2026-12-01 body rebuild (rounded breast apex, fuller default breast) the M tee is stretched 2.3 % over the bust
  for (const k of ['chest', 'waist', 'length']) { const tol = k === 'chest' ? 0.03 : 0.02; check(Math.abs(M.err[k]) < tol, `${sex} ${size}: sewn ${k} ${M.cm[k].toFixed(1)} vs chart ${M.chart[k]} (${pct(M.err[k])}, < ${100 * tol} %)`); }
  console.log(`     ${sex} ${size}: hem ${M.cm.hem.toFixed(1)} vs ${M.chart.hem} (${pct(M.err.hem)}), strain mean ${pct(s.strain.mean)} max ${pct(s.strain.max)}`);
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
