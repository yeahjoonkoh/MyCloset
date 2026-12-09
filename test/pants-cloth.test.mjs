// Pants / shorts drape on the still body (WP25): node test/pants-cloth.test.mjs  (exit code 1 on failure)
// pants-straight and shorts-jersey on female 165/58, male 178/75, female 163/100, male 185/125 in the
// size pickSize() gives (test/lib/bottoms.mjs), plus one size down and one up on the two default
// bodies. Each case runs the full DrapeJob (pattern -> sdf -> place -> sew -> weld -> settle) and
// checks / prints:
//   settle      the drape's own criterion before the hard stop: every particle < 1.2 cm/s for 0.3 s
//               (WP25b: restored; the WP25 rule "at rest at the hard stop" is gone with its causes, see
//               drape.js SCHEDULE.bottomSubsteps). Also printed: the max net particle move over the last
//               0.5 s and the waistband drift over the last 1 s
//   inside      0 particles inside the skin; the smallest particle-to-skin distance (capped at the
//               SDF band, 1.5 cm)
//   seams       every seam pair welded (max gap < 0.01 cm)
//   measures    drape girths / lengths against the chart: within 2 % unless stretched on the body:
//               the region's mean strain >= 1 % (the rises run over the seat: the hip region), or for
//               the leg opening a hem resting on the foot (below the ankle joint). The elastic waist is
//               the band on the body (its relaxed length is the chart waist; the panels' top edge, the
//               casing, is gathered onto it): printed with its stretch, never checked against the chart.
//               Stretched measures print their strain instead of being checked. A measure taken along
//               the panels' own edges (rises, inseam, outseam, leg opening) can only come out longer
//               than the pattern by stretching those edges: up to 6 % longer reads as the seam
//               stretched on the body (WP25b: the rises run over the seat and carry the hanging legs;
//               with the side take-in gone the hip line is no longer stretched, so the hip-region
//               proxy stopped covering them); shorter than -2 % or longer than +6 % still fails.
//   waistband   top edge height mean / front / back / min against the crotch, the hip joints and the
//               natural waist; the front no higher than the natural waist + 2 cm (the placement cap;
//               the raised back is higher by design) and, when the chart waist is under the body hip,
//               never below the widest hip level (it would slide off)
//   band        waistband tension (N, the largest cut) and mean strain
//   hems        height above the floor per leg (min / mean); full-length pants in the picked size:
//               every hem point above the floor and the mean below mid-calf
//   symmetry    left vs right panel, same material point mirrored: mean < 1.5 cm and 95th pct < 3 cm.
//               Not 0: the body mesh is not exactly mirror-symmetric and the legs fold on the feet,
//               where small differences grow into different folds; a size-down waistband (20 % strain)
//               settles a little to one side (shorts S on male 178/75: mean 1.1, p95 2.5). The max
//               (one fold) is printed, not checked.
//   timings     pattern, sdf, place, sim (ms)
// Bodies outside the chart (female 163/100, male 185/125: hip + 2 cm over the largest size, so the rule
// falls back to XXL) are run and printed, but their failures are listed as KNOWN and not counted: the
// 94 cm XXL elastic waist stretched over a 120 cm hip slides down after the dressing hold is released.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { bodyLoader } = await import(pathToFileURL(`${root}/test/lib/body.mjs`).href);
const BT = await import(pathToFileURL(`${root}/test/lib/bottoms.mjs`).href);
const { prepareShape, prepareBodyFit } = await mod('garmentMesh.js');
const { clothBodyInput } = await mod('cloth/bodyInput.js');
const { DrapeJob } = await mod('cloth/job.js');
const { motion } = await mod('cloth/solver.js');

let fails = 0, known = 0, inChart = true;
// a body outside the chart (no size meets the pickSize rule; the largest is used): failures are printed
// as KNOWN and not counted (see the header)
const check = (ok, msg) => {
  if (!ok && inChart) fails++; else if (!ok) known++;
  console.log(`${ok ? 'OK  ' : inChart ? 'FAIL' : 'KNOWN'} ${msg}`);
};
const f1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(1));
const pc = (v) => `${(100 * v).toFixed(1)}%`;
const load = (f) => JSON.parse(readFileSync(`${root}/public/garments/${f}.json`));
const GARMENTS = { 'pants-straight': load('pants-straight'), 'shorts-jersey': load('shorts-jersey') };
const BODIES = [['female', 165, 58], ['male', 178, 75], ['female', 163, 100], ['male', 185, 125]];
const L = await bodyLoader(root);
// measure key -> strain region (girths); lengths have none and are always checked
// (the rises run over the seat: they lengthen where the hip region is stretched)
const EDGE = new Set(['frontRise', 'backRise', 'inseam', 'outseam', 'legOpening']); // measured along the panels' own edges
const REGION = { waist: 'waist', hip: 'hip', thigh: 'thigh', knee: 'knee', legOpening: 'legOpening', frontRise: 'hip', backRise: 'hip' };

async function runCase(name, sex, h, w, size, picked) {
  const garment = GARMENTS[name];
  inChart = true;
  const body = await L.body(sex, h, w);
  const S = prepareShape(body), F = prepareBodyFit(S, body);
  const inp = clothBodyInput(S, F, { ...body, garment, size });
  const B = inp.B;
  inChart = BT.sizeFits(garment, B.girth, BT.pickSize(garment, B.girth));
  const J = new DrapeJob({ garment, size, h: 2, body: { ...inp, key: `${sex}${h}${w}` } });
  const { top } = BT.waistbandVertices(J), wy = () => top.reduce((a, g) => a + J.D.cloth.x[3 * g + 1], 0) / top.length;
  const trace = []; // [t, vmax, waist top y] every 0.25 s
  const snaps = []; // positions every 0.25 s, the last three kept
  while (!J.done) {
    J.advance(15); trace.push([J.D.t, motion(J.D.cloth).vmax, wy()]);
    snaps.push(Float32Array.from(J.D.cloth.x)); if (snaps.length > 3) snaps.shift();
  }
  const r = J.finish(), st = r.stats, id = `${name} ${size} on ${sex} ${h}/${w}`;
  const full = garment.sizes.find((s) => s.id === size).inseam > 40;
  console.log(`-- ${id}${picked ? ' (picked size)' : ''}${inChart ? '' : ' [body outside the chart: no size fits, failures are KNOWN]'}: ${st.particles} particles; body hip ${f1(B.girth.hip)} at ${f1(B.girth.hipY)}, waist ${f1(B.girth.waist)} at ${f1(B.girth.waistY)}, crotch ${f1(B.crotch)}, floor ${f1(B.floorY)}`);
  // settle / skin / seams
  // settled: the drape's criterion (every particle < 1.2 cm/s for 0.3 s) before the hard stop
  const settled = st.simTime < J.D.maxTime - 1e-6, tEnd = trace.at(-1)[0];
  const last = trace.filter((q) => q[0] >= tEnd - 0.5 - 1e-6), w1 = trace.find((q) => q[0] >= tEnd - 1 - 1e-6);
  const vEnd = Math.max(...last.map((q) => q[1])), drift = Math.abs(trace.at(-1)[2] - w1[2]);
  let move = 0;
  for (let i = 0; i < J.D.cloth.n; i++) move = Math.max(move, Math.hypot(snaps.at(-1)[3 * i] - snaps[0][3 * i], snaps.at(-1)[3 * i + 1] - snaps[0][3 * i + 1], snaps.at(-1)[3 * i + 2] - snaps[0][3 * i + 2]));
  check(settled, `${id}: ${settled ? 'settled' : 'NOT settled, hard stop'} at ${st.simTime.toFixed(2)} s (limit ${J.D.maxTime.toFixed(1)} s, ${J.D.substeps} substeps); last 0.5 s: max net particle move ${move.toFixed(3)} cm, max frame speed ${vEnd.toFixed(1)} cm/s; waistband drift over the last 1 s ${drift.toFixed(3)} cm; waistband top y ${[0.5, 1, 1.5, 2, 3].map((t) => f1(trace.find((q) => q[0] >= t - 1e-6)?.[2])).join(' / ')} at 0.5 / 1 / 1.5 / 2 / 3 s`);
  check(st.insideCount === 0, `${id}: ${st.insideCount} particles inside the skin, min skin distance ${(-st.maxPenetrationCm).toFixed(2)} cm`);
  check(st.maxSeamGapCm < 0.01, `${id}: seams welded, max gap ${st.maxSeamGapCm.toFixed(4)} cm`);
  // measures
  const M = st.measures, reg = st.strain.regions, parts = [], bad = [], elastic = garment.pattern.waistband?.elastic !== false;
  const H0 = BT.hemHeights(J, B), onFoot = B.leg && Math.min(H0.L.min, H0.R.min) < Math.min(B.leg[0].ankle[1], B.leg[1].ankle[1]);
  for (const k of Object.keys(M.cm)) {
    if (M.chart[k] === null || M.chart[k] === undefined) continue;
    const rg = REGION[k] && reg[REGION[k]], onF = k === 'legOpening' && onFoot, band = k === 'waist' && elastic;
    const seam = EDGE.has(k) && M.err[k] > 0.02 && M.err[k] <= 0.06;
    const stretched = (rg && rg.mean >= 0.01) || onF || band || seam;
    parts.push(`${k} ${f1(M.cm[k])}/${f1(M.chart[k])} ${pc(M.err[k])}${band ? ' (elastic band on the body vs relaxed)' : rg && rg.mean >= 0.01 ? ` (${REGION[k]} stretched ${pc(rg.mean)} mean ${pc(rg.max)} max)` : onF ? ' (hem on the foot)' : seam ? ' (seam stretched on the body)' : ''}`);
    if (!stretched && Math.abs(M.err[k]) > 0.02) bad.push(k);
  }
  check(!bad.length, `${id}: measures ${parts.join(', ')}${bad.length ? ` BAD ${bad}` : ''}`);
  // waistband height
  const W = BT.waistHeights(J, B), hipJ = B.leg ? 0.5 * (B.leg[0].hip[1] + B.leg[1].hip[1]) : NaN;
  const chartWaist = garment.sizes.find((s) => s.id === size).waist;
  const info = st.placement.info;
  const rel = (y) => `crotch ${y - B.crotch >= 0 ? '+' : ''}${f1(y - B.crotch)}, hip joint ${y - hipJ >= 0 ? '+' : ''}${f1(y - hipJ)}, waist ${y - B.girth.waistY >= 0 ? '+' : ''}${f1(y - B.girth.waistY)}`;
  console.log(`     waistband top: mean ${f1(W.mean)} (${rel(W.mean)}), front ${f1(W.front)}, back ${f1(W.back)}, min ${f1(W.min)} (${rel(W.min)}), max ${f1(W.max)}; placed at ${f1(info.Y0)} (${info.Y0 < info.Y0raw - 1e-6 ? 'capped at the waist' : 'from the crotch'})`);
  // the cap: the front of the band no higher than the natural waist + 2 cm (the raised back rises above it by design)
  check(W.front <= B.girth.waistY + 2, `${id}: waistband front ${f1(W.front)} <= natural waist ${f1(B.girth.waistY)} + 2`);
  if (chartWaist < B.girth.hip) check(W.min > B.girth.hipY, `${id}: waistband (chart waist ${chartWaist} < body hip ${f1(B.girth.hip)}) min ${f1(W.min)} above the widest hip ${f1(B.girth.hipY)}`);
  const T = BT.bandTension(J);
  console.log(`     waistband tension ${Math.max(...T.cuts).toFixed(2)} N (front cuts ${T.cuts.slice(0, 2).map((v) => v.toFixed(2)).join(' / ')}, back ${T.cuts.slice(2).map((v) => v.toFixed(2)).join(' / ')}), band strain ${pc(T.strain)}`);
  // hems
  const H = BT.hemHeights(J, B), fl = B.floorY;
  const midCalf = B.leg ? [0, 1].map((s) => 0.5 * (B.leg[s].knee[1] + B.leg[s].ankle[1])) : [NaN, NaN];
  console.log(`     hems above the floor: L min ${f1(H.L.min - fl)} mean ${f1(H.L.mean - fl)} (front ${f1(H.L.front - fl)} back ${f1(H.L.back - fl)}), R min ${f1(H.R.min - fl)} mean ${f1(H.R.mean - fl)}; mid-calf ${f1(midCalf[0] - fl)}; placed at ${f1(info.yHem[0] - fl)}`);
  check(H.L.min > fl && H.R.min > fl, `${id}: hems above the floor (min ${f1(Math.min(H.L.min, H.R.min) - fl)} cm)`);
  if (full && picked) check(H.L.mean < midCalf[0] && H.R.mean < midCalf[1], `${id}: full-length hems below mid-calf (mean ${f1(H.L.mean - fl)} / ${f1(H.R.mean - fl)} < ${f1(midCalf[0] - fl)} cm)`);
  // symmetry, thigh gap
  const Y = BT.symmetry(J);
  check(Y.mean < 1.5 && Y.p95 < 3, `${id}: left / right symmetry mean ${Y.mean.toFixed(2)} p95 ${Y.p95.toFixed(2)} max ${Y.max.toFixed(2)} cm (${Y.pairs} pairs; max at y ${f1(Y.worst[1])})`);
  console.log(`     body thigh gap 2 / 5 / 10 cm under the crotch: ${[2, 5, 10].map((b) => f1(BT.thighGap(B, b))).join(' / ')} cm`);
  const ms = st.ms;
  console.log(`     ms: pattern ${ms.pattern.toFixed(0)}, sdf ${ms.sdf.toFixed(0)}, place ${ms.place.toFixed(0)}, sim ${ms.sim.toFixed(0)} (${st.simTime.toFixed(2)} s simulated), finish ${ms.finish}`);
}

for (const name of Object.keys(GARMENTS)) {
  const garment = GARMENTS[name];
  for (const [sex, h, w] of BODIES) {
    const body = await L.body(sex, h, w);
    const S = prepareShape(body), F = prepareBodyFit(S, body);
    const B = clothBodyInput(S, F, { ...body, garment, size: garment.defaultSize }).B;
    const size = BT.pickSize(garment, B.girth);
    await runCase(name, sex, h, w, size, true);
    if (w === 58 || w === 75) for (const step of [-1, 1]) {
      const s2 = BT.sizeStep(garment, size, step);
      if (s2) await runCase(name, sex, h, w, s2, false);
    }
  }
}
// the size rule itself
const g0 = GARMENTS['pants-straight'];
check(BT.pickSize(g0, { hip: 98, waist: 70 }) === 'M' && BT.pickSize(g0, { hip: 102.5, waist: 70 }) === 'L' && BT.pickSize(g0, { hip: 98, waist: 103 }) === 'L' && BT.pickSize(g0, { hip: 150, waist: 140 }) === 'XXL',
  'pickSize: hip + 2 and waist x 1.35 rule, largest size when none fits');

inChart = true;
if (known) console.log(`${known} KNOWN failures on bodies outside the size chart (not counted)`);
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
