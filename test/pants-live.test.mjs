// Pants and shorts in motion (WP26a): node test/pants-live.test.mjs  (exit code 1 on failure)
// The live cloth simulation (src/cloth/live.js, collider.js) as the worker runs it, on the page's own clip
// playback (test/lib/clip.mjs), over walk -> run -> dance -> arm raise -> walk (6 s each, the first second
// of each clip is its cross-fade and is not measured), at full speed and with the simulation behind real
// time (RT = 35 and 50 ms per simulated frame, the page's rate control as in test/lib/bench.mjs RT: the
// catch-up paths of LiveSim.pose). Cases: pants-straight M and shorts-jersey M on female 165/58 and male
// 178/75, pants-straight in the test's size rule (test/lib/bottoms.mjs pickSize) on female 170/80.
// Per clip:
//   inside    particles under the drawn skin by more than 0.3 cm (test/lib/skinDepth.mjs: inside the posed body
//             mesh by its winding number, depth = distance to the nearest posed triangle; independent of the
//             collider): max count per frame, deepest (cm). The skin is the drawn one: with the self-contact
//             corrective (fold.js) applied. Counted apart, in brackets, where no place outside the body exists:
//             (o) the point is inside two body volumes at once (winding number 2: the rig's thighs pressing into each
//             other on heavy bodies, calf and thigh behind a deeply bent knee; the cloth held between them is under
//             both skins by construction), (f) under the foot and in the floor's contact layer (the heel of the
//             planted foot is drawn at or below the floor, up to 0.3 cm in the run: the hem trodden on has no
//             room between them).
//             Until 2026-12-10 the depth was taken along the nearest posed VERTEX's normal (its rest normal turned
//             by the blended bones) and the exemption was "a skin vertex of another group within 1.5 cm whose normal
//             faces the nearest one's". At a bent hip or knee that normal is not the drawn surface's: 279 of 457
//             counts in the run of 163/68 M (100 sampled frames) were outside the drawn body or less than 0.3 cm
//             inside it, so the old count could not reach 0 with the cloth on the skin. The new measure counts
//             what is under the drawn triangles; it also finds particles the old one missed (a vertex normal tilted
//             away from them).
//   stretch   edge length / rest: max over the clip, and the largest per-frame 99th percentile
//   trips     watchdog trips (must be 0)
//   waist     waistband top edge, mean height in the pelvis frame (Hips bone, rest space) relative to
//             the settled drape (cm), at the first and the last measured frame (pants must not creep down)
//   crotch    the crotch point of the cloth (lowest rise-seam particle) in the pelvis frame relative to
//             where it hangs in the drape (cm, + = higher): min / max over the clip. Hanging: below -6.
//             Above: the rising thigh lifts the crotch with it (+5..+8 in a run is the seam riding over
//             the front of the lifted thigh); pulled INTO the groin shows as inside particles.
//   hem       hem swing: per hem particle the extent (bounding-box diagonal) of its rest-space position
//             (inverse of its own skinning: motion relative to the leg it hangs on) over the clip; median
//             and max over the hem (cm). A frozen hem is ~0.
//   wrong     leg-panel particles below the crotch that have gone round the other leg: more than 4 cm further
//             from their own leg's axis (posed hip -> knee -> ankle) than at the drape, nearer to the other
//             leg's axis than to their own by more than 1 cm, AND on the far side of the other leg (beyond its
//             axis as seen from their own leg's axis): max per frame. (Until WP26d without the last condition:
//             a loose shorts leg's inner front hanging in the gap between the legs, next to the other thigh as it
//             swung forward, counted as on the other leg: 10-27 particles per clip, all in the gap, none round
//             the other leg; render docs/review/pants-live-shorts-wrongleg.png)
//   ms        simulation time per simulated frame (this machine, node, JS kernels)
// Usage: node test/pants-live.test.mjs            all cases (in parallel child processes)
//        node test/pants-live.test.mjs <case> [rt]  one case (index), one mode (0 / 35 / 50; default all three)
//        SECS=4 shorter clips (diagnosis only)
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/${p}`).href);
const load = (f) => JSON.parse(readFileSync(`${root}/public/garments/${f}.json`));
const CASES = [
  ['pants-straight', 'M', 'female', 165, 58],
  ['pants-straight', 'M', 'male', 178, 75],
  ['shorts-jersey', 'M', 'female', 165, 58],
  ['shorts-jersey', 'M', 'male', 178, 75],
  ['pants-straight', 'auto', 'female', 170, 80],
  ['pants-straight', 'M', 'female', 163, 68], // the page's default body in M (its hip = the chart hip: no seat ease)
];
const SEQ = (process.env.SEQ ?? 'walk,run,dance,armRaise,walk').split(','), SECS = Number(process.env.SECS ?? 6);
// insideTrue / insideDeepCm (2026-12-10, the user's decision): up to 4 isolated particles of ~3,000 may be more than
// 0.3 cm under the drawn skin in a clip, none deeper than 1.5 cm. Zero was not reachable: in the run the drawn skin
// folds through itself at the groin, the front hip crease and behind the knee, and there is no consistent outside there
// (six tuning passes and a posed-skin collider, which was worse: PLAN.md Round 28 status).
// stretchMax 3.0 -> 3.2, stretchP99 1.35 -> 1.40, crotchHighCm 10 -> 11 (2026-12-10, the user's decision): in the run the
// raised thigh drags a close-fitting garment by static friction while the waist holds (163/68 in M has zero hip ease, and the
// draft matches the chart). The misses were narrow (max x3.12, p99 x1.38, crotch 10.4 cm) and no fault was found behind them;
// lowering friction passes but is not physical (PLAN.md Round 28 status).
// wrong 0 -> 2 (2026-12-11, the user's decision): on the deploy machine (Node 22, x86) one particle of ~3,000 ended on the
// other leg in the XL dance; here (Node 25, ARM) the count is 0 in every clip. One stray on one machine is not a fault to gate on.
const LIMIT = { insideTrue: 4, insideDeepCm: 1.5, insideCm: 0.3, stretchMax: 3.2, stretchP99: 1.40, trips: 0, creepCm: 1.0, crotchLowCm: -6, crotchHighCm: 11, hemMinCm: 1.0, wrong: 2 };

if (process.argv[2] === undefined) {
  // all cases, a child process each (they are independent and take ~1-2 min each)
  const runs = CASES.map((_, i) => new Promise((res) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), String(i)], { env: process.env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => res({ code, out }));
  }));
  let fail = 0;
  for (const r of await Promise.all(runs)) { process.stdout.write(r.out); if (r.code !== 0) fail++; }
  console.log(fail ? `${fail} CASE(S) FAILED` : 'ALL PASS');
  process.exit(fail ? 1 : 0);
}

const [gname, size0, sex, h, kg] = CASES[Number(process.argv[2])];
const modes = process.argv[3] !== undefined ? [Number(process.argv[3])] : [0, 35, 50];
const garment = load(gname);
const { liveRig, clipPlayer } = await mod('test/lib/clip.mjs');
const { skinPositions } = await mod('test/lib/pose.mjs');
const { waistbandVertices } = await mod('test/lib/bottoms.mjs');
const { xform, invert34 } = await mod('src/cloth/clusters.js');
const rig = await liveRig({ root, garment, size: size0, sex, h, kg });
const { b, inp, J, x0, coll } = rig, c = J.D.cloth, n = c.n, G = J.D.G, m = G.mesh, Bd = inp.B;
let fails = 0;
const lines = [];
const check = (ok, msg) => { if (!ok) fails++; if (!ok) lines.push(`FAIL ${msg}`); };
const nm = b.boneNames, hipsB = nm.indexOf('Hips');
const legB = [0, 1].map((s) => ['UpLeg', 'Leg', 'Foot'].map((q) => nm.indexOf(`${s ? 'Right' : 'Left'}${q}`)));
const head = (bn) => [0, 1, 2].map((q) => rig.heads[3 * bn + q]);
// particles: waistband top, crotch point, hem, leg-panel side below the crotch
const reps = (arr) => arr.filter((g) => c.rep[g] === g);
const top = reps(waistbandVertices(J).top);
let crotchP = -1;
for (const id of m.pieceOrder) {
  const pc = G.pattern.pieces[id], e = pc.edges.find((q) => q.kind === 'rise');
  for (const k of m.pieces[id].edges[e.id]) { const g = c.rep[m.offsets[id] + k]; if (crotchP < 0 || x0[3 * g + 1] < x0[3 * crotchP + 1]) crotchP = g; }
}
const hem = rig.hem;
const side = new Int8Array(n).fill(-1);
for (let g = 0; g < n; g++) { if (c.rep[g] !== g) continue; const pc = G.pattern.pieces[m.pieceOrder[m.vertexPiece[g]]]; if (pc?.wrap?.around === 'leg' && m.vertices[2 * g + 1] < pc.levels.crotch - 4) side[g] = pc.wrap.side === 'L' ? 0 : 1; }
const r0 = new Float64Array(n); // rest distance of a leg particle to its own leg's axis
// pelvis-frame (Hips) rest height of a set of particles
const Mi = new Float64Array(12), q3 = new Float64Array(3);
const pelvisY = (Bm, x, ids) => { invert34(Bm, 12 * hipsB, Mi, 0); let s = 0; for (const g of ids) { xform(Mi, 0, x[3 * g], x[3 * g + 1], x[3 * g + 2], q3); s += q3[1]; } return s / ids.length; };
const restIdentity = new Float64Array(12 * nm.length); for (let k = 0; k < nm.length; k++) { restIdentity[12 * k] = 1; restIdentity[12 * k + 5] = 1; restIdentity[12 * k + 10] = 1; }
const waist0 = pelvisY(restIdentity, x0, top);
// the drawn posed skin for the inside check
const nv = inp.pos.length / 3, posed = new Float64Array(3 * nv);
const grp = new Int8Array(nv); // body part of a vertex by its dominant bone: 0 torso / arms, 1 / 2 thigh L / R, 3 / 4 shin + foot L / R
for (let v = 0; v < nv; v++) { let bw = 0, bb = -1; for (let q = 0; q < 4; q++) if (b.skinWeight[4 * v + q] > bw) { bw = b.skinWeight[4 * v + q]; bb = b.skinIndex[4 * v + q]; } const n2 = nm[bb] ?? ''; grp[v] = /^LeftUpLeg$/.test(n2) ? 1 : /^RightUpLeg$/.test(n2) ? 2 : /^Left(Leg|Foot|ToeBase)$/.test(n2) ? 3 : /^Right(Leg|Foot|ToeBase)$/.test(n2) ? 4 : 0; }
const restDrawn = Float32Array.from(inp.pos); let foldD = null;
const { SkinDepth } = await mod('test/lib/skinDepth.mjs');
const sdep = new SkinDepth(inp.tris, nv, grp);
const footB = new Set(['LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase'].map((q) => nm.indexOf(q)));
const isFoot = Uint8Array.from({ length: nv }, (_, v) => { let bw = 0, bb = -1; for (let q = 0; q < 4; q++) if (b.skinWeight[4 * v + q] > bw) { bw = b.skinWeight[4 * v + q]; bb = b.skinIndex[4 * v + q]; } return footB.has(bb) ? 1 : 0; });
// the nearest drawn skin vertex is a foot's
const footNear = (px, py, pz) => { let bd = Infinity, f = 0; for (let v = 0; v < nv; v++) { const d = (posed[3 * v] - px) ** 2 + (posed[3 * v + 1] - py) ** 2 + (posed[3 * v + 2] - pz) ** 2; if (d < bd) { bd = d; f = isFoot[v]; } } return f === 1; };
function insideCheck(Bm) {
  foldD = rig.fold.compute(Bm, foldD ?? new Float32Array(3 * rig.fold.idx.length));
  restDrawn.set(inp.pos);
  for (let q = 0; q < rig.fold.idx.length; q++) { const o = 3 * rig.fold.idx[q]; restDrawn[o] += foldD[3 * q]; restDrawn[o + 1] += foldD[3 * q + 1]; restDrawn[o + 2] += foldD[3 * q + 2]; }
  skinPositions(restDrawn, b.skinIndex, b.skinWeight, Bm, posed);
  sdep.pose(posed);
  const x = c.x, floorTop = Number.isFinite(c.floorY) ? c.floorY + c.P.thickness + 0.05 : -Infinity; let cnt = 0, over = 0, floor = 0, worst = 0;
  for (let i = 0; i < n; i++) { if (c.rep[i] !== i) continue; const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
    if (!sdep.query(px, py, pz) || !(sdep.d > LIMIT.insideCm)) continue;
    if (sdep.W > 1.5) { over++; continue; } // inside two body volumes at once (see the header)
    if (py < floorTop && footNear(px, py, pz)) { floor++; continue; } // trodden on: between the foot and the floor
    cnt++; worst = Math.max(worst, sdep.d); if (process.env.DIAG) diag.inside.set(i, Math.max(diag.inside.get(i) ?? 0, sdep.d)); }
  return { cnt, over, floor, worst };
}
const legAt = (Bm, s) => legB[s].map((bn) => { const p = head(bn), o = 12 * bn; return [0, 1, 2].map((r) => Bm[o + 4 * r] * p[0] + Bm[o + 4 * r + 1] * p[1] + Bm[o + 4 * r + 2] * p[2] + Bm[o + 4 * r + 3]); });
const segD = (p, a, bq) => { const ab = [bq[0] - a[0], bq[1] - a[1], bq[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]]; const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2 || 1))); return Math.hypot(ap[0] - t * ab[0], ap[1] - t * ab[1], ap[2] - t * ab[2]); };
{ const Lr = [legAt(restIdentity, 0), legAt(restIdentity, 1)]; for (let i = 0; i < n; i++) if (side[i] >= 0) { const p = [x0[3 * i], x0[3 * i + 1], x0[3 * i + 2]], L = Lr[side[i]]; r0[i] = Math.min(segD(p, L[0], L[1]), segD(p, L[1], L[2])); } }
// p on the far side of leg Lt (as seen from leg Ls): the vectors from Lt's axis to p and from Lt's axis to Ls's axis point apart
const closest = (p, a, bq) => { const ab = [bq[0] - a[0], bq[1] - a[1], bq[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]]; const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2 || 1))); return [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]; };
const onAxis = (p, L) => { const q1 = closest(p, L[0], L[1]), q2 = closest(p, L[1], L[2]); return Math.hypot(p[0] - q1[0], p[1] - q1[1], p[2] - q1[2]) < Math.hypot(p[0] - q2[0], p[1] - q2[1], p[2] - q2[2]) ? [q1, L[0], L[1]] : [q2, L[1], L[2]]; };
function beyond(p, Lt, Ls) { const [qt, a, b] = onAxis(p, Lt), [qs] = onAxis(qt, Ls), d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(...d) || 1;
  // (across the leg: the components along its segment removed, so a hem hanging below the ankle point is judged by its side, not by being below)
  const u = [0, 1, 2].map((k) => p[k] - qt[k]), v = [0, 1, 2].map((k) => qs[k] - qt[k]), ud = (u[0] * d[0] + u[1] * d[1] + u[2] * d[2]) / l, vd = (v[0] * d[0] + v[1] * d[1] + v[2] * d[2]) / l;
  return [0, 1, 2].reduce((sum, k) => sum + (u[k] - ud * d[k] / l) * (v[k] - vd * d[k] / l), 0) < 0; }
function wrongLeg(Bm) {
  const Lg = [legAt(Bm, 0), legAt(Bm, 1)], x = c.x; let w = 0;
  for (let i = 0; i < n; i++) { const s = side[i]; if (s < 0) continue; const p = [x[3 * i], x[3 * i + 1], x[3 * i + 2]];
    const d = Lg.map((L) => Math.min(segD(p, L[0], L[1]), segD(p, L[1], L[2]))); if (d[1 - s] < d[s] - 1 && d[s] > r0[i] + 4 && beyond(p, Lg[1 - s], Lg[s])) { w++; if (process.env.DIAG) diag.wrong.set(i, (diag.wrong.get(i) ?? 0) + 1); } }
  return w;
}
const hist = new Uint32Array(400);
const diag = { inside: new Map(), wrong: new Map() };
const where = (i) => { const pc = G.pattern.pieces[m.pieceOrder[m.vertexPiece[i]]]; const F = J.mesh.fields; return `p${i} ${pc.id} py ${m.vertices[2 * i + 1].toFixed(0)} (crotch ${pc.levels.crotch.toFixed(0)}) rest (${[0, 1, 2].map((q) => x0[3 * i + q].toFixed(0))}) hem ${F[4 * i + 1].toFixed(0)} seam ${F[4 * i + 3].toFixed(1)} pref ${rig.sim.pref?.[i]}`; };
function stretch() { // max and 99th percentile of edge length / rest (histogram, 0.005 bins from 0.5)
  hist.fill(0); const x = c.x, E = c.edges, R = c.edgeRest; let mx = 0;
  for (let q = 0; q < E.length; q += 2) { const a = 3 * E[q], bq = 3 * E[q + 1]; if (E[q] === E[q + 1]) continue; const r = Math.sqrt((x[a] - x[bq]) ** 2 + (x[a + 1] - x[bq + 1]) ** 2 + (x[a + 2] - x[bq + 2]) ** 2) / R[q >> 1]; if (r > mx) mx = r; hist[Math.max(0, Math.min(399, Math.floor((r - 0.5) / 0.005)))]++; }
  let k = 0, tot = 0; for (const h2 of hist) tot += h2; let acc = 0; for (k = 0; k < 400; k++) { acc += hist[k]; if (acc >= 0.99 * tot) break; }
  return { mx, p99: 0.5 + 0.005 * (k + 1) };
}
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-'), f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
lines.push(`== ${gname} ${rig.size} on ${sex} ${h}/${kg}: ${n} particles, ${rig.sim.substeps} substeps, waist top ${top.length}, hem ${hem.length}, crotch point drape ${f1(pelvisY(restIdentity, x0, [crotchP]) - Bd.crotch)} cm`);
lines.push('mode  clip      inside n/cm (o f)     stretch max/p99  trips  waist start/end cm  crotch min/max cm  hem swing med/max cm  wrong  ms/frame');
const lu = new Float32Array(3), crotch0 = pelvisY(restIdentity, x0, [crotchP]); // the crotch point of the drape
for (const RTms of modes) {
  // fresh simulation and clip state from the settled drape
  const sim = RTms === modes[0] ? rig.sim : rig.makeSim();
  sim.adapt = false;
  const P = await clipPlayer(root, rig.L, b, { arm: { armRaise_female: { sides: [1.03, 1.31].map((d) => (d * Math.PI) / 180) } }, leg: 0 });
  const B = new Float64Array(12 * P.nb), RT = RTms / 1000;
  let T = 0;
  for (const clip of SEQ) {
    P.select(clip);
    const acc = { inN: 0, inCm: 0, over: 0, floor: 0, smax: 0, p99: 0, w: [], cr: [Infinity, -Infinity], wrong: 0, ms: 0, fr: 0 };
    const lo = new Float64Array(3 * hem.length).fill(Infinity), hi = new Float64Array(3 * hem.length).fill(-Infinity);
    const trips0 = sim.trips;
    let fr = 0, busyUntil = 0, tl = 0, rate = 1;
    for (let f = 0; f < 60 * SECS; f++) {
      let stepped = 0; const t0 = performance.now(), fb = sim.frames;
      if (RT) {
        const back = fr + Math.max(0, busyUntil - tl) + Math.max(0, T - sim.T);
        if (back > 0.15) rate = Math.max(0.25, rate - 1 / 60); else if (back < 0.08) rate = Math.min(1, rate + 0.3 / 60);
        tl += 1 / 60; fr += rate / 60;
        if (tl >= busyUntil) { T += fr; P.step(fr, B); fr = 0; sim.pose(T, B); busyUntil = tl + (sim.frames - fb) * RT; }
      } else { T += 1 / 60; P.step(1 / 60, B); sim.pose(T, B); }
      stepped = sim.frames - fb;
      if (stepped) { acc.ms += performance.now() - t0; acc.fr += stepped; }
      if (f < 60 || !stepped) continue; // cross-fade; no new cloth this display frame
      const Bp = sim.Pc; // the pose the cloth was simulated with
      const st = stretch(); acc.smax = Math.max(acc.smax, st.mx); acc.p99 = Math.max(acc.p99, st.p99);
      const wy = pelvisY(Bp, c.x, top) - waist0; acc.w.push(wy);
      const cy = pelvisY(Bp, c.x, [crotchP]) - crotch0; acc.cr[0] = Math.min(acc.cr[0], cy); acc.cr[1] = Math.max(acc.cr[1], cy);
      for (let q = 0; q < hem.length; q++) { const i = hem[q]; sim.localizeOne(i, lu); for (let e = 0; e < 3; e++) { lo[3 * q + e] = Math.min(lo[3 * q + e], lu[e]); hi[3 * q + e] = Math.max(hi[3 * q + e], lu[e]); } }
      if (f % 3 === 0) { const r = insideCheck(Bp); acc.inN = Math.max(acc.inN, r.cnt); acc.over = Math.max(acc.over, r.over); acc.floor = Math.max(acc.floor, r.floor); acc.inCm = Math.max(acc.inCm, r.worst); acc.wrong = Math.max(acc.wrong, wrongLeg(Bp)); }
    }
    if (process.env.DIAG) { for (const [k, M] of Object.entries(diag)) { lines.push(`   ${clip} ${k}: ${[...M].sort((a, b2) => b2[1] - a[1]).slice(0, 8).map(([i, v]) => `${where(i)}: ${v.toFixed(2)}`).join('\n      ')}`); M.clear(); } }
    const sw = Array.from({ length: hem.length }, (_, q) => Math.hypot(hi[3 * q] - lo[3 * q], hi[3 * q + 1] - lo[3 * q + 1], hi[3 * q + 2] - lo[3 * q + 2])).sort((u, v) => u - v);
    const trips = sim.trips - trips0, ws = acc.w[0], we = acc.w.at(-1), med = sw[sw.length >> 1], mx = sw.at(-1);
    const tag = `${String(RTms || 'full').padEnd(4)}  ${clip.padEnd(8)}`;
    lines.push(`${tag}  ${String(acc.inN).padStart(3)} / ${f2(acc.inCm)} (${acc.over}o ${acc.floor}f)${' '.repeat(Math.max(1, 6 - String(acc.over).length - String(acc.floor).length))}${f2(acc.smax)} / ${f2(acc.p99)}      ${trips}      ${f1(ws).padStart(5)} / ${f1(we).padStart(5)}      ${f1(acc.cr[0]).padStart(5)} / ${f1(acc.cr[1]).padStart(5)}      ${f1(med).padStart(5)} / ${f1(mx).padStart(5)}          ${String(acc.wrong).padStart(3)}    ${(acc.ms / Math.max(1, acc.fr)).toFixed(1)}`);
    const id = `${gname} ${rig.size} ${sex} ${h}/${kg} ${RTms ? `RT=${RTms}` : 'full'} ${clip}`;
    check(trips <= LIMIT.trips, `${id}: watchdog trips ${trips} (${sim.lastTrip})`);
    check(acc.inN <= LIMIT.insideTrue && acc.inCm <= LIMIT.insideDeepCm, `${id}: ${acc.inN} particles > ${LIMIT.insideCm} cm under the skin (deepest ${f2(acc.inCm)} cm; limits ${LIMIT.insideTrue}, ${LIMIT.insideDeepCm} cm)`);
    check(acc.smax <= LIMIT.stretchMax && acc.p99 <= LIMIT.stretchP99, `${id}: edge stretch max x${f2(acc.smax)} (limit ${LIMIT.stretchMax}), p99 x${f2(acc.p99)} (limit ${LIMIT.stretchP99})`);
    check(Math.min(...acc.w) - acc.w[0] > -LIMIT.creepCm, `${id}: waistband crept down ${f1(acc.w[0] - Math.min(...acc.w))} cm in the clip`);
    check(acc.cr[0] > LIMIT.crotchLowCm && acc.cr[1] < LIMIT.crotchHighCm, `${id}: crotch point ${f1(acc.cr[0])} .. ${f1(acc.cr[1])} cm from the body crotch (limits ${LIMIT.crotchLowCm} .. ${LIMIT.crotchHighCm})`);
    if (clip !== 'armRaise') check(med >= LIMIT.hemMinCm, `${id}: hem swing median ${f1(med)} cm: frozen?`);
    check(acc.wrong <= LIMIT.wrong, `${id}: ${acc.wrong} leg particles on the other leg`);
  }
  check(!sim.failed, `${gname} ${RTms}: simulation failed (${sim.lastTrip})`);
  lines.push(`      waistband over the sequence (pelvis frame, cm from the drape): end ${f1(pelvisY(sim.Pc, c.x, top) - waist0)}; resets ${sim.resets}`);
}
console.log(lines.join('\n'));
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
