// Live-cloth benchmark on the real clips: node test/lib/bench.mjs [garment] [size] [weightKg]
// Plays walk -> run -> arm raise -> dance (the page's Animator, cross-fades included) on the default
// female body and prints, per segment, edge stretch, depth inside the body, point speed relative to
// the body and the hem swing. Not a pass / fail test: numbers to compare before and after a change.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/${p}`).href);
const gname = process.argv[2] ?? 'cdg-tshirt-slim', size = process.argv[3] ?? 'M', kg = Number(process.argv[4] ?? 68);
const { bodyLoader } = await mod('test/lib/body.mjs');
const { clipPlayer } = await mod('test/lib/clip.mjs');
const { prepareShape, prepareBodyFit } = await mod('src/garmentMesh.js');
const { clothBodyInput } = await mod('src/cloth/bodyInput.js');
const { DrapeJob } = await mod('src/cloth/job.js');
const { clothSkin } = await mod('src/cloth/skinWeights.js');
const { Collider, colliderOptions } = await mod('src/cloth/collider.js');
const { LiveSim } = await mod('src/cloth/live.js');

const L = await bodyLoader(root);
const garment = JSON.parse(readFileSync(`${root}/public/garments/${gname}.json`));
const SEX = process.env.SEX ?? 'female', HT = Number(process.env.H ?? 163); // SEX=male H=178: another body
const b = await L.body(SEX, HT, kg, JSON.parse(process.env.MANUAL ?? '{}')); // MANUAL='{"breast":22}': measurements set by hand
const S = prepareShape(b), F = prepareBodyFit(S, b);
const inp = clothBodyInput(S, F, { ...b, garment, size });
const J = new DrapeJob({ garment, size, h: 2, body: { ...inp, key: `bench${kg}` } });
while (!J.done) J.advance(10);
const R = J.finish();
const x0 = Float32Array.from(R.x);
const k = 100 * b.scale, heads = new Float32Array(3 * b.boneNames.length);
b.boneNames.forEach((nm, i) => { for (let q = 0; q < 3; q++) heads[3 * i + q] = b.heads[nm][q] * k; });
const coll = new Collider(inp, { index: b.skinIndex, weight: b.skinWeight }, b.boneNames, heads, { sdf: J.D.sdf, ...colliderOptions(J.D.G), ...JSON.parse(process.env.COLL ?? '{}') }); // COLL='{"medial":false}': collider options
const skin = clothSkin(R.bind, inp.tris, J.D.cloth.rep, { SI: b.skinIndex, SW: b.skinWeight, names: b.boneNames });
const Fl = J.mesh.fields, hem = [], hemSlot = J.D.G.pattern.family === 'bottom' ? 1 : 2; // a bottom: the leg hems
for (let i = 0; i < J.D.cloth.n; i++) if (Fl[4 * i + hemSlot] < 1 && J.D.cloth.rep[i] === i) hem.push(i);
const { SkinFold: FoldC } = await mod('src/cloth/fold.js');
const simFold = process.env.NOCOLLFOLD ? null : new FoldC(coll, inp.pos, { index: b.skinIndex, weight: b.skinWeight }, b.boneNames, heads); // NOCOLLFOLD=1: the cloth collides with the uncorrected body (before 2026-12-04)
const sim = new LiveSim(J, coll, skin, b.boneNames, { fold: simFold, u0: x0, G: J.D.G, hem: Int32Array.from(hem), arms: inp.B.arm, legs: inp.B.leg, ...(globalThis.BENCH_OPT ?? {}), ...JSON.parse(process.env.LIVE ?? '{}') }); // LIVE='{"midpoints":true}': LiveSim options
sim.adapt = false;
if (process.env.NOSELF) sim.self = () => {}; // NOSELF=1: no cloth-cloth collision (diagnosis)
const arm = JSON.parse(process.env.ARM ?? 'null') ?? { armRaise_female: { sides: [1.03, 1.31].map((d) => d * Math.PI / 180) } };
const P = await clipPlayer(root, L, b, { arm, leg: 0 });
{ // orientation of the cloth normals (triangle winding): +1 if they point away from the body at the settled drape
  const c = J.D.cloth, x = c.x; let s = 0;
  for (let t = 0; t < c.tris.length; t += 3) { const a = 3 * c.tris[t], bb = 3 * c.tris[t + 1], cc = 3 * c.tris[t + 2];
    const nx = (x[bb + 1] - x[a + 1]) * (x[cc + 2] - x[a + 2]) - (x[bb + 2] - x[a + 2]) * (x[cc + 1] - x[a + 1]), nz = (x[bb] - x[a]) * (x[cc + 1] - x[a + 1]) - (x[bb + 1] - x[a + 1]) * (x[cc] - x[a]);
    if (Math.abs(x[a]) < 12) s += nx * x[a] * 0 + nz * (x[a + 2] - 2); } // torso panels: outward ~ along z away from the body axis
  globalThis.pokeSign = s >= 0 ? 1 : -1; }
const B = new Float64Array(12 * P.nb);
// SOFT=1: the body's soft-tissue motion (jiggle.js) as on the page: the slot offsets go to the simulation with
// every pose and are added to the skin the POKE check looks at. SOFT=draw: drawn only, the cloth collides with
// the rigid body (the state before 2026-12-01). SUPPORT=0.5: a worn bra (chest motion halved).
let soft = null;
if (process.env.SOFT) {
  const { regionWeights, JIGGLE } = await mod('src/jiggle.js');
  const { Springs, softClamp } = await mod('src/spring.js');
  const w = regionWeights(b.mesh, b.model.keys, b.skel), nv = w[0].length, base = b.basePos;
  const slots = [];
  JIGGLE.regions.forEach((r, ri) => (r.drive.length === 2 ? ['Left', 'Right'] : ['']).forEach((side, q) => slots.push({ ri, side, bone: b.boneNames.indexOf(r.drive[q]), sign: side === 'Right' ? -1 : 1 })));
  const cen = slots.map((s) => { const c = [0, 0, 0]; let sum = 0;
    for (let i = 0; i < nv; i++) { const x = base[3 * i], wi = w[s.ri][i] * (s.side ? (s.sign * x > 0 ? 1 : 0) : 1); if (!wi) continue; c[0] += wi * x; c[1] += wi * base[3 * i + 1]; c[2] += wi * base[3 * i + 2]; sum += wi; }
    return c.map((v) => (sum ? v / sum : 0) * k); });
  const inf = b.solution.influences, sup = Number(process.env.SUPPORT ?? 0);
  const tissue = JIGGLE.regions.map((r) => {
    const wMax = Math.max(inf[`${r.key}_max`] ?? 0, r.also ? 0.7 * (inf[`${r.also}_max`] ?? 0) : 0), wMin = inf[`${r.key}_min`] ?? 0;
    let t = 0.2 * Math.max(0, 1 - wMin / 0.5) + wMax;
    if (r.extra && `${r.extra}_max` in inf) t = (0.3 * (1 - 0.9 * Math.min(1, inf[`${r.extra}_min`] ?? 0)) + 0.7 * (inf[`${r.extra}_max`] ?? 0) + 0.3 * (inf[`${r.key}_max`] ?? 0)) * (1 - sup);
    return Math.min(1.25, Math.max(0, t)); });
  const sw = new Float32Array(4 * nv);
  for (let i = 0; i < nv; i++) for (let q = 0; q < 4; q++) sw[4 * i + q] = w[q][i];
  const weights = { w: sw, arm: Float32Array.from(w[4]), x: Float32Array.from({ length: nv }, (_, v) => inp.pos[3 * v]) };
  coll.setSoft(weights); // (also used by the POKE check; without setJiggle the collision ignores it)
  const springs = new Springs(slots.map((s) => JIGGLE.regions[s.ri])), anchors = new Float64Array(3 * slots.length);
  soft = { J: new Float32Array(27), peak: new Float32Array(9), tissue, collide: process.env.SOFT !== 'draw',
    step(dt, Bm) {
      slots.forEach((s, q) => { const o = 12 * s.bone, c = cen[q]; for (let r = 0; r < 3; r++) anchors[3 * q + r] = (Bm[o + 4 * r] * c[0] + Bm[o + 4 * r + 1] * c[1] + Bm[o + 4 * r + 2] * c[2] + Bm[o + 4 * r + 3]) / 100; });
      springs.step(dt, anchors);
      slots.forEach((s, q) => { const r = JIGGLE.regions[s.ri]; let x = springs.x[3 * q], y = springs.x[3 * q + 1], z = springs.x[3 * q + 2];
        const len = Math.hypot(x, y, z) * tissue[s.ri] * JIGGLE.strength, l0 = Math.hypot(x, y, z);
        const f = len > 0 ? softClamp(len, r.maxCm / 100) / l0 : 0; x *= f; y *= f; z *= f;
        if (r.downCm && y < 0) y = -softClamp(-y, r.downCm / 100);
        this.J[3 * q] = 100 * x; this.J[3 * q + 1] = 100 * y; this.J[3 * q + 2] = 100 * z; this.peak[q] = Math.max(this.peak[q], 100 * Math.hypot(x, y, z)); });
      return Float32Array.from(this.J); } };
  console.log(`soft-tissue motion ${soft.collide ? 'collided with' : 'drawn only'}; tissue ${JIGGLE.regions.map((r, i) => `${r.name} ${tissue[i].toFixed(2)}`).join(', ')}`);
}
const SEQ = process.env.SEQ ? process.env.SEQ.split(',').map((c) => [c, 8]) : [['walk', 5], ['run', 4], ['armRaise', 8], ['dance', 5]];
const st = (a) => { const s = [...a].sort((x, y) => x - y); return `${s[s.length >> 1].toFixed(2)} / ${s[Math.floor(s.length * 0.95)].toFixed(2)} / ${s.at(-1).toFixed(2)}`; };
console.log(`${gname} ${size}, ${SEX} ${HT} cm ${kg} kg, ${sim.n} particles, ${sim.substeps} substeps   (median / p95 / max)`);
// POKE=1: what a viewer sees without any masking: body vertices that lie OUTSIDE the cloth surface where
// the cloth covers them. For every posed body vertex: the nearest cloth vertex (within 2 cm, more than
// 2.5 cm from a free edge of the garment), signed distance along the cloth's outward normal.
const { freeEdgeDist } = await mod('src/cloth/fields.js');
const edgeD = freeEdgeDist(J.mesh.fields, J.D.cloth.n);
const poke = { nrm: new Float64Array(3 * J.D.cloth.n), head: [new Int32Array(1 << 15), new Int32Array(1 << 15)], next: new Int32Array(J.D.cloth.n), posed: new Float64Array(inp.pos.length), rest: Float32Array.from(inp.pos) };
const { SkinFold } = await mod('src/cloth/fold.js');
let foldQ = null, foldD = null; // the armpit corrective the page applies to the drawn skin (cloth/fold.js)
// the pose the cloth was last simulated with (when the simulation is behind, RT: not the newest pose; the page draws the body that late too)
const Bs = () => (process.env.RT ? sim.Pc : B);
function pokeCheck(acc) {
  const c = sim.c, x = c.x, n = sim.n, Tt = c.tris, rep = c.rep, N = poke.nrm, { next, posed } = poke, cell = 2, mask = poke.head[0].length - 1;
  const vk = J.D.G.mesh.vertexKind;
  foldQ ??= new SkinFold(coll, inp.pos, { index: b.skinIndex, weight: b.skinWeight }, b.boneNames, heads);
  foldD = foldQ.compute(Bs(), foldD ?? new Float32Array(3 * foldQ.idx.length));
  poke.rest.set(inp.pos);
  // NOFOLD=1: the skin without the self-contact corrective (diagnosis)
  if (!process.env.NOFOLD) for (let q = 0; q < foldQ.idx.length; q++) { const o = 3 * foldQ.idx[q]; poke.rest[o] += foldD[3 * q]; poke.rest[o + 1] += foldD[3 * q + 1]; poke.rest[o + 2] += foldD[3 * q + 2]; }
  N.fill(0);
  for (let t = 0; t < Tt.length; t += 3) { const a = 3 * Tt[t], bb = 3 * Tt[t + 1], cc = 3 * Tt[t + 2];
    const ux = x[bb] - x[a], uy = x[bb + 1] - x[a + 1], uz = x[bb + 2] - x[a + 2], vx = x[cc] - x[a], vy = x[cc + 1] - x[a + 1], vz = x[cc + 2] - x[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (let q = 0; q < 3; q++) { const r = 3 * rep[Tt[t + q]]; N[r] += nx; N[r + 1] += ny; N[r + 2] += nz; } }
  const hash = (i, j, k) => ((i * 92837111) ^ (j * 689287499) ^ (k * 283923481)) & mask;
  // two tables: body panels (and hood) / sleeves. A torso vertex is tested against the body panels, an arm vertex against the sleeves
  poke.head[0].fill(-1); poke.head[1].fill(-1);
  for (let i = 0; i < n; i++) { if (rep[i] !== i || !(edgeD[i] > 2.5)) continue; const hd = poke.head[vk[i] === 1 ? 1 : 0], h = hash(Math.floor(x[3 * i] / cell), Math.floor(x[3 * i + 1] / cell), Math.floor(x[3 * i + 2] / cell)); next[i] = hd[h]; hd[h] = i; }
  skinPositions(poke.rest, b.skinIndex, b.skinWeight, Bs(), posed);
  if (soft) { const o = [0, 0, 0]; for (let v = 0; v < posed.length / 3; v++) { coll._softAt(v, soft.J, o, 0); posed[3 * v] += o[0]; posed[3 * v + 1] += o[1]; posed[3 * v + 2] += o[2]; } } // the drawn skin
  let cnt = 0, worst = 0;
  for (let v = 0; v < posed.length / 3; v++) { const px = posed[3 * v], py = posed[3 * v + 1], pz = posed[3 * v + 2], ci = Math.floor(px / cell), cj = Math.floor(py / cell), ck = Math.floor(pz / cell);
    const reg = regionOf[v], head = poke.head[reg === 'upperArm' || reg === 'forearm' ? 1 : 0];
    let bd = 2.25, bi = -1;
    for (let a = -1; a <= 1; a++) for (let e = -1; e <= 1; e++) for (let g = -1; g <= 1; g++) for (let i = head[hash(ci + a, cj + e, ck + g)]; i >= 0; i = next[i]) { const d = (x[3 * i] - px) ** 2 + (x[3 * i + 1] - py) ** 2 + (x[3 * i + 2] - pz) ** 2; if (d < bd) { bd = d; bi = i; } }
    if (bi < 0) continue;
    const l = Math.hypot(N[3 * bi], N[3 * bi + 1], N[3 * bi + 2]) || 1;
    const sd = ((px - x[3 * bi]) * N[3 * bi] + (py - x[3 * bi + 1]) * N[3 * bi + 1] + (pz - x[3 * bi + 2]) * N[3 * bi + 2]) / l * globalThis.pokeSign;
    if (sd > 0.05) { cnt++; acc.reg[regionOf[v]] = (acc.reg[regionOf[v]] ?? 0) + 1; if (sd > worst) worst = sd;
      if (process.env.POKE === 'where') { const key = `${reg} rest(${Math.round(inp.pos[3 * v] / 4) * 4},${Math.round(inp.pos[3 * v + 1] / 4) * 4},${Math.round(inp.pos[3 * v + 2] / 4) * 4})`; const e = (acc.where ??= new Map()).get(key) ?? { n: 0, sd: 0, cd: 0, coll: 0 }; e.n++; e.sd += sd; e.cd += Math.sqrt(bd); e.coll += coll.dmin[bi]; acc.where.set(key, e); } } }
  acc.n.push(cnt); acc.worst.push(worst);
}
// CUFF=1: where the left cuff sits: how far the sleeve end lies past the wrist joint along the forearm, the
// cuff's mean radius there, and the hand's largest radius at the same station (cm).
const cuff = {};
function cuffCheck(clip) {
  const B = Bs(); const nm = b.boneNames, iF = nm.indexOf('LeftForeArm'), iH = nm.indexOf('LeftHand'), x = sim.c.x, vk = J.D.G.mesh.vertexKind;
  const at = (i) => { const o = 12 * i, px = heads[3 * i], py = heads[3 * i + 1], pz = heads[3 * i + 2]; return [B[o] * px + B[o + 1] * py + B[o + 2] * pz + B[o + 3], B[o + 4] * px + B[o + 5] * py + B[o + 6] * pz + B[o + 7], B[o + 8] * px + B[o + 9] * py + B[o + 10] * pz + B[o + 11]]; };
  const e = at(iF), w = at(iH), ax = [w[0] - e[0], w[1] - e[1], w[2] - e[2]], L = Math.hypot(...ax); ax[0] /= L; ax[1] /= L; ax[2] /= L;
  const tr = (px, py, pz) => { const dx = px - e[0], dy = py - e[1], dz = pz - e[2], t = dx * ax[0] + dy * ax[1] + dz * ax[2]; return [t - L, Math.hypot(dx - t * ax[0], dy - t * ax[1], dz - t * ax[2])]; };
  let end = -1e9; const pts = [];
  for (let i = 0; i < sim.n; i++) { if (vk[i] !== 1) continue; const [t, r] = tr(x[3 * i], x[3 * i + 1], x[3 * i + 2]); if (r > 12 || t < -15 || t > 25) continue; pts.push([t, r]); if (t > end) end = t; }
  const ring = pts.filter((q) => q[0] > end - 1.5).map((q) => q[1]), rc = ring.reduce((u, v) => u + v, 0) / ring.length;
  skinPositions(inp.pos, b.skinIndex, b.skinWeight, Bs(), poke.posed);
  let rh = 0, rmax = 0, tmax = 0;
  for (let v = 0; v < poke.posed.length / 3; v++) { if (regionOf[v] !== 'forearm') continue; const [t, r] = tr(poke.posed[3 * v], poke.posed[3 * v + 1], poke.posed[3 * v + 2]); if (Math.abs(t - end) < 0.75 && r > rh) rh = r; if (t > 0 && t < 25 && r > rmax) { rmax = r; tmax = t; } }
  if (!cuff[clip]) { // girth of the left hand / wrist (convex hull of each 1.5 cm slice across the forearm axis) and of the sleeve there
    const up = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], u = [ax[1] * up[2] - ax[2] * up[1], ax[2] * up[0] - ax[0] * up[2], ax[0] * up[1] - ax[1] * up[0]], ul = Math.hypot(...u); u[0] /= ul; u[1] /= ul; u[2] /= ul;
    const w2 = [ax[1] * u[2] - ax[2] * u[1], ax[2] * u[0] - ax[0] * u[2], ax[0] * u[1] - ax[1] * u[0]];
    const hull = (P) => { if (P.length < 3) return 0; P.sort((p, q) => p[0] - q[0] || p[1] - q[1]); const cr = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]); const H = [];
      for (const pass of [P, [...P].reverse()]) { const s0 = H.length; for (const p of pass) { while (H.length - s0 >= 2 && cr(H[H.length - 2], H[H.length - 1], p) <= 0) H.pop(); H.push(p); } H.pop(); }
      let L2 = 0; for (let i = 0; i < H.length; i++) { const q = H[(i + 1) % H.length]; L2 += Math.hypot(q[0] - H[i][0], q[1] - H[i][1]); } return L2; };
    const girth = (get, n, ok) => [-6, -4, -2, 0, 2, 4, 6, 8, 10, 12].map((t0) => { const P = []; for (let v = 0; v < n; v++) { if (!ok(v)) continue; const p = get(v), dx = p[0] - w[0], dy = p[1] - w[1], dz = p[2] - w[2], t = dx * ax[0] + dy * ax[1] + dz * ax[2]; if (Math.abs(t - t0) > 0.75) continue; const a2 = dx * u[0] + dy * u[1] + dz * u[2], b2 = dx * w2[0] + dy * w2[1] + dz * w2[2]; if (Math.hypot(a2, b2) < 12) P.push([a2, b2]); } return `${t0}:${hull(P).toFixed(1)}`; }).join(' ');
    console.log('   hand girth by cm past the wrist  ', girth((v) => [poke.posed[3 * v], poke.posed[3 * v + 1], poke.posed[3 * v + 2]], poke.posed.length / 3, (v) => regionOf[v] === 'forearm'));
    console.log('   sleeve girth by cm past the wrist', girth((v) => [x[3 * v], x[3 * v + 1], x[3 * v + 2]], sim.n, (v) => vk[v] === 1));
  }
  // is the arm in the sleeve? centre of the left cuff ring (within 3 cm of the sleeve hem) to the line elbow -> wrist -> beyond
  let cx = 0, cy = 0, cz = 0, cn2 = 0; const Fd = J.mesh.fields, u0 = sim.u0;
  for (let i = 0; i < sim.n; i++) if (vk[i] === 1 && Fd[4 * i + 1] < 3 && u0[3 * i] > 0) { cx += x[3 * i]; cy += x[3 * i + 1]; cz += x[3 * i + 2]; cn2++; }
  cx /= cn2; cy /= cn2; cz /= cn2;
  const dxo = cx - e[0], dyo = cy - e[1], dzo = cz - e[2], to = Math.max(0, dxo * ax[0] + dyo * ax[1] + dzo * ax[2]);
  const off = Math.hypot(dxo - to * ax[0], dyo - to * ax[1], dzo - to * ax[2]);
  // bare forearm: left forearm skin vertices (3 cm below the elbow .. 2 cm above the wrist) with no left-sleeve particle within 6 cm, or lying outside the nearest one
  let bare = 0, nf = 0; const N2 = poke.nrm;
  for (let v = 0; v < poke.posed.length / 3; v++) { if (regionOf[v] !== 'forearm' || inp.pos[3 * v] < 0) continue; const px = poke.posed[3 * v], py = poke.posed[3 * v + 1], pz = poke.posed[3 * v + 2]; const [t] = tr(px, py, pz); if (t < 3 - L || t > -2) continue; nf++;
    let bd = 36, bi = -1; for (let i = 0; i < sim.n; i++) { if (vk[i] !== 1 || u0[3 * i] < 0) continue; const d = (x[3 * i] - px) ** 2 + (x[3 * i + 1] - py) ** 2 + (x[3 * i + 2] - pz) ** 2; if (d < bd) { bd = d; bi = i; } }
    if (bi < 0) { bare++; continue; }
    const r = 3 * sim.c.rep[bi]; if (process.env.POKE && ((px - x[3 * bi]) * N2[r] + (py - x[3 * bi + 1]) * N2[r + 1] + (pz - x[3 * bi + 2]) * N2[r + 2]) * globalThis.pokeSign > 0.3 * Math.hypot(N2[r], N2[r + 1], N2[r + 2])) bare++; }
  const c = (cuff[clip] ??= { bare: [], nf, end: [], rc: [], rh: [], off: [], along: [], rmax, tmax }); c.off.push(off); c.bare.push(bare); (c.tl ??= []).push(`${bare}${sim.resets !== (cuff.lastR ?? 0) ? 'R' : ''}`); cuff.lastR = sim.resets; c.along.push(to - L); c.end.push(end); c.rc.push(rc); c.rh.push(rh);
}
let T = 0;
// TRUTH=1: cloth against the posed skin itself (not the collider's fields): nearest posed body vertex,
// signed distance along its posed normal. Counts particles more than 0.3 cm under the skin, by body region.
const { skinPositions } = await mod('test/lib/pose.mjs');
const truth = { posed: new Float64Array(inp.pos.length), nrm: new Float64Array(inp.pos.length), head: new Int32Array(1 << 16), next: new Int32Array(inp.pos.length / 3) };
const regionOf = (() => { const nm = b.boneNames, nv = inp.pos.length / 3, out = new Array(nv);
  for (let v = 0; v < nv; v++) { let bw = 0, bn = ''; for (let q = 0; q < 4; q++) if (b.skinWeight[4 * v + q] > bw) { bw = b.skinWeight[4 * v + q]; bn = nm[b.skinIndex[4 * v + q]]; }
    out[v] = /UpLeg|^(Left|Right)Leg/.test(bn) ? 'leg' : /ForeArm|Hand/.test(bn) ? 'forearm' : /Arm$/.test(bn) ? 'upperArm' : /Shoulder/.test(bn) ? 'shoulder' : /Neck|Head/.test(bn) ? 'neck' : bn === 'Hips' ? 'hips' : 'torso'; }
  return out; })();
function truthCheck(acc) {
  const { posed, nrm, head, next } = truth, nv = posed.length / 3, cell = 2, mask = head.length - 1;
  skinPositions(inp.pos, b.skinIndex, b.skinWeight, B, posed);
  for (let v = 0; v < nv; v++) { let a = 0, bb = 0, c = 0; const x = inp.nrm[3 * v], y = inp.nrm[3 * v + 1], z = inp.nrm[3 * v + 2];
    for (let q = 0; q < 4; q++) { const w = b.skinWeight[4 * v + q]; if (!(w > 0)) continue; const o = 12 * b.skinIndex[4 * v + q]; a += w * (B[o] * x + B[o + 1] * y + B[o + 2] * z); bb += w * (B[o + 4] * x + B[o + 5] * y + B[o + 6] * z); c += w * (B[o + 8] * x + B[o + 9] * y + B[o + 10] * z); }
    const l = Math.hypot(a, bb, c) || 1; nrm[3 * v] = a / l; nrm[3 * v + 1] = bb / l; nrm[3 * v + 2] = c / l; }
  const hash = (i, j, k) => ((i * 92837111) ^ (j * 689287499) ^ (k * 283923481)) & mask;
  head.fill(-1);
  for (let v = 0; v < nv; v++) { const h = hash(Math.floor(posed[3 * v] / cell), Math.floor(posed[3 * v + 1] / cell), Math.floor(posed[3 * v + 2] / cell)); next[v] = head[h]; head[h] = v; }
  const x = sim.c.x; let worst = 0, n = 0;
  for (let i = 0; i < sim.n; i++) { const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2], ci = Math.floor(px / cell), cj = Math.floor(py / cell), ck = Math.floor(pz / cell);
    let bd = 1e9, bv = -1;
    for (let a = -1; a <= 1; a++) for (let e = -1; e <= 1; e++) for (let g = -1; g <= 1; g++) for (let v = head[hash(ci + a, cj + e, ck + g)]; v >= 0; v = next[v]) { const d = (posed[3 * v] - px) ** 2 + (posed[3 * v + 1] - py) ** 2 + (posed[3 * v + 2] - pz) ** 2; if (d < bd) { bd = d; bv = v; } }
    if (bv < 0 || bd > 6.25) continue; // nothing within 2.5 cm (hash collisions return far vertices)
    const sd = (px - posed[3 * bv]) * nrm[3 * bv] + (py - posed[3 * bv + 1]) * nrm[3 * bv + 1] + (pz - posed[3 * bv + 2]) * nrm[3 * bv + 2];
    if (sd < -0.3) { n++; acc.reg[regionOf[bv]] = (acc.reg[regionOf[bv]] ?? 0) + 1; if (-sd > worst) worst = -sd;
      if (process.env.TRUTH === 'list' && acc.n.length === 20 && /hips|leg/.test(regionOf[bv])) { const Sl = coll.C.slots, sl = []; for (let q = 0; q < Sl; q++) { const k = coll.slotP[Sl * i + q]; if (k >= 0) sl.push(PN[k]); }
        const wts = [0, 1, 2, 3].map((q) => `${b.boneNames[b.skinIndex[4 * bv + q]]}:${b.skinWeight[4 * bv + q].toFixed(2)}`).filter((t) => !t.endsWith(':0.00')).join(' ');
        console.log(`   p${i} (${px.toFixed(1)},${py.toFixed(1)},${pz.toFixed(1)}) true ${sd.toFixed(2)} collider d ${coll.dmin[i].toFixed(2)} slots ${sl.join(',')} ${['free', 'contact', 'grip'][coll.contact[i]]} kind ${J.D.G.mesh.vertexKind[i]} skin vertex ${wts}`); } } }
  acc.n.push(n); acc.worst.push(worst);
}
// SLICE=<clip>:<frame>:<y cm>:<file.png>: horizontal cut through the right armpit: collider field
// (grey = outside, red = inside, by depth), posed skin vertices (white torso-weighted, yellow arm-weighted),
// cloth particles (cyan body panel, green sleeve, magenta = on a stretched edge)
async function slice(y, file) {
  const zlib = await import('node:zlib'); const fs = await import('node:fs');
  const { skinPositions } = await mod('test/lib/pose.mjs');
  const X0 = -30, Z0 = -14, W = 26, H = 34, px = 0.1, nx = Math.round(W / px), nz = Math.round(H / px), ng = nx * nz;
  const c2 = new Collider(inp, { index: b.skinIndex, weight: b.skinWeight }, b.boneNames, heads, { sdf: J.D.sdf });
  c2.attach(ng); c2.setPose(B, true);
  const gx = new Float64Array(3 * ng), gw = new Float64Array(ng).fill(1);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { const q = 3 * (j * nx + i); gx[q] = X0 + (i + 0.5) * px; gx[q + 1] = y; gx[q + 2] = Z0 + (j + 0.5) * px; }
  c2.discover(gx, gw); c2.measure(gx, gw);
  if (process.env.PROBE) for (const pt of process.env.PROBE.split(';')) {
    const [qx, qz] = pt.split(',').map(Number);
    const xs = Float64Array.from([qx, y, qz]), ws = Float64Array.from([1]), nn = new Float64Array(3);
    const line = [];
    for (let kk = 0; kk < PN.length; kk++) { const cq = Object.create(c2); cq.attach(1, null, Int8Array.from([kk]), null); cq.discover(xs, ws); const d = cq.probe(0, xs, nn); cq.measure(xs, ws); line.push(`${PN[kk]}: slot ${cq.slotP[0] >= 0 ? 'yes' : 'no'} d ${cq.slotP[0] >= 0 ? cq.dmin[0].toFixed(2) : '-'}`); }
    console.log(`probe (${qx}, ${y}, ${qz}): ${line.join(' | ')}`);
    if (process.env.PROBEDBG) { const { cidAt, NONE } = await mod('src/cloth/partSdf.js'); const { xform } = await mod('src/cloth/clusters.js');
      for (const kk of process.env.PROBEDBG.split(',').map(Number)) { const part = c2.parts[kk], Bm = c2.B, Mi = c2.clusters.Mi;
        for (const bn of part.bones) { const o = 7 * bn, ax = c2.posed[o], ay = c2.posed[o + 1], az = c2.posed[o + 2], bx = c2.posed[o + 3], by = c2.posed[o + 4], bz = c2.posed[o + 5];
          const m = 12 * bn, dx = qx - Bm[m + 3], dy = y - Bm[m + 7], dz = qz - Bm[m + 11];
          const r = [Bm[m] * dx + Bm[m + 4] * dy + Bm[m + 8] * dz, Bm[m + 1] * dx + Bm[m + 5] * dy + Bm[m + 9] * dz, Bm[m + 2] * dx + Bm[m + 6] * dy + Bm[m + 10] * dz];
          let c = cidAt(part.grid, r[0], r[1], r[2]); const hops = [];
          const q3 = new Float64Array(3);
          for (let hop = 0; hop < 8 && c !== NONE; hop++) { xform(Mi, 12 * c, qx, y, qz, q3); const cn = cidAt(part.grid, q3[0], q3[1], q3[2]); hops.push(`${c}->${cn === NONE ? 'NONE' : cn} moved ${Math.hypot(q3[0] - r[0], q3[1] - r[1], q3[2] - r[2]).toFixed(2)}`); if (cn === c) break; r[0] = q3[0]; r[1] = q3[1]; r[2] = q3[2]; c = cn; }
          console.log(`   ${PN[kk]} bone ${b.boneNames[bn]} capsule (${[ax, ay, az].map((v) => v.toFixed(0))})-(${[bx, by, bz].map((v) => v.toFixed(0))}) r ${c2.posed[o + 6].toFixed(1)}; rigid rest (${[0,1,2].map((e)=>r[e].toFixed(1))}); start cid ${hops.length ? '' : 'NONE'} ${hops.join(' ; ')}`); } } }
  }
  const img = new Uint8Array(3 * ng);
  const put = (x, z, r, g, bl, rad = 1) => { const i0 = Math.round((x - X0) / px), j0 = Math.round((z - Z0) / px); for (let dj = -rad; dj <= rad; dj++) for (let di = -rad; di <= rad; di++) { const i = i0 + di, j = j0 + dj; if (i < 0 || j < 0 || i >= nx || j >= nz) continue; const q = 3 * ((nz - 1 - j) * nx + i); img[q] = r; img[q + 1] = g; img[q + 2] = bl; } };
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { const d = c2.dmin[j * nx + i], q = 3 * ((nz - 1 - j) * nx + i);
    if (d >= 9) { img[q] = img[q + 1] = img[q + 2] = 40; } else if (d < 0) { const t = Math.min(1, -d / 4); img[q] = 120 + 135 * t; img[q + 1] = 30; img[q + 2] = 30; } else if (d < 0.45) { img[q] = 90; img[q + 1] = 90; img[q + 2] = 140; } else { img[q] = img[q + 1] = img[q + 2] = 70; } }
  const posed = skinPositions(inp.pos, b.skinIndex, b.skinWeight, B);
  const armB = new Set(b.boneNames.map((n, i) => (/RightArm|RightForeArm|LeftArm|LeftForeArm/.test(n) ? i : -1)).filter((i) => i >= 0));
  for (let v = 0; v < posed.length / 3; v++) { if (Math.abs(posed[3 * v + 1] - y) > 0.6) continue; let aw = 0; for (let q = 0; q < 4; q++) if (armB.has(b.skinIndex[4 * v + q])) aw += b.skinWeight[4 * v + q]; put(posed[3 * v], posed[3 * v + 2], 255, 255, aw > 0.5 ? 0 : 255, 1); }
  const c = sim.c, vk = J.D.G.mesh.vertexKind, hot = new Set();
  for (let q = 0; q < c.edges.length; q += 2) { const a = 3 * c.edges[q], bb = 3 * c.edges[q + 1]; if (Math.hypot(c.x[a] - c.x[bb], c.x[a + 1] - c.x[bb + 1], c.x[a + 2] - c.x[bb + 2]) / c.edgeRest[q >> 1] > 1.5) { hot.add(c.edges[q]); hot.add(c.edges[q + 1]); } }
  for (let i = 0; i < sim.n; i++) { if (Math.abs(c.x[3 * i + 1] - y) > 1.2) continue; if (hot.has(i)) put(c.x[3 * i], c.x[3 * i + 2], 255, 0, 255, 2); else if (vk[i] === 1) put(c.x[3 * i], c.x[3 * i + 2], 0, 255, 0, 2); else put(c.x[3 * i], c.x[3 * i + 2], 0, 255, 255, 2); }
  // PNG, 2x
  const S2 = 2, w2 = nx * S2, h2 = nz * S2, raw = Buffer.alloc((3 * w2 + 1) * h2);
  for (let j = 0; j < h2; j++) { raw[(3 * w2 + 1) * j] = 0; for (let i = 0; i < w2; i++) { const q = 3 * (((j / S2) | 0) * nx + ((i / S2) | 0)), o = (3 * w2 + 1) * j + 1 + 3 * i; raw[o] = img[q]; raw[o + 1] = img[q + 1]; raw[o + 2] = img[q + 2]; } }
  const crcT = new Int32Array(256).map((_, n) => { let cc = n; for (let kk = 0; kk < 8; kk++) cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1; return cc; });
  const crc = (buf) => { let cc = -1; for (const v of buf) cc = crcT[(cc ^ v) & 255] ^ (cc >>> 8); return (cc ^ -1) >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td)); return Buffer.concat([len, td, cr]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w2, 0); ih.writeUInt32BE(h2, 4); ih[8] = 8; ih[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  console.log(`slice y=${y} -> ${file} (x ${X0}..${X0 + W}, z ${Z0}..${Z0 + H}, front up)`);
}
// TRACE=<clip>: which particles are fastest / deepest / on the longest edge, and their collider state
const TR = { fast: new Map(), deep: new Map(), edge: new Map(), n: 0 };
const PN = ['torso', 'armL', 'armR', 'legL', 'legR', 'foreL', 'foreR', 'shinL', 'shinR'];
function trace(f) {
  const c = sim.c, n = sim.n, vk = J.D.G.mesh.vertexKind, Sl = coll.C.slots;
  let bi = -1, bv = 0, di = -1, dd = 0;
  for (let i = 0; i < n; i++) {
    const r = Math.hypot(c.v[3 * i] - sim.vs[3 * i], c.v[3 * i + 1] - sim.vs[3 * i + 1], c.v[3 * i + 2] - sim.vs[3 * i + 2]);
    if (r > bv) { bv = r; bi = i; }
    if (coll.dmin[i] < dd) { dd = coll.dmin[i]; di = i; }
  }
  const desc = (i) => { const sl = []; for (let q = 0; q < Sl; q++) { const k = coll.slotP[Sl * i + q]; if (k >= 0) sl.push(PN[k]); }
    return `${['body', 'sleeve', 'hood'][vk[i]]}${coll.junction?.[i] ? '+seam' : ''} ${['free', 'contact', 'gripped'][coll.contact[i]]} slots=${sl.join(',')} rest=(${[0, 1, 2].map((q) => x0[3 * i + q].toFixed(0)).join(',')})`; };
  for (const [M, i] of [[TR.fast, bi], [TR.deep, di], [TR.edge, sim.edgeAt]]) if (i >= 0) M.set(desc(i), (M.get(desc(i)) ?? 0) + 1);
  TR.n++;
}
const t0 = performance.now();
let frames = 0;
for (const [clip, secs] of SEQ) {
  P.select(clip);
  const edge = [], deep = [], rel = [], hemS = [], over = [], inside = [];
  const tr = { n: [], worst: [], reg: {} };
  const pk = { n: [], worst: [], reg: {} };
  // LAG=1: what the page shows vs the simulation. The page draws rest-space frame u(T - d) on the pose of T
  // (liveClient.js): error = | skin_T(u(T - d)) - x(T) | per particle, for d = 1, 3, 5 frames.
  const lag = { hist: [], e: { 1: [], 3: [], 5: [] }, hemE: { 1: [], 3: [], 5: [] } };
  const trips0 = sim.trips;
  // RT=<ms>: real-time emulation. One pose message in flight (liveClient.js): a simulated frame costs RT
  // ms, the page shows 60 frames per second; the next pose is taken when the worker has answered.
  const RT = Number(process.env.RT ?? 0) / 1000;
  let fr = 0, busyUntil = 0, tl = 0, rate = 1; const rates = [];
  for (let f = 0; f < 60 * secs; f++) {
    if (RT) {
      // (with the page's rate control: the scene's time step is scaled down while the simulation is behind)
      const back = fr + Math.max(0, busyUntil - tl) + Math.max(0, T - sim.T); // (as liveClient.js: the newest pose's time - the simulated time)
      if (back > 0.15) rate = Math.max(0.25, rate - 1 / 60); else if (back < 0.08) rate = Math.min(1, rate + 0.3 / 60);
      rates.push(rate);
      (globalThis.lags ??= []).push(T - sim.T);
      tl += 1 / 60; fr += rate / 60;
      if (tl < busyUntil) continue; // the worker is still simulating: this display frame sends nothing
      T += fr; P.step(fr, B); fr = 0;
      const fb = sim.frames, rb = sim.resets, Tb = sim.T;
      sim.pose(T, B);
      if (process.env.RTLOG && f < 400) (globalThis.rtlog ??= []).push(`${clip[0]}${f}:${((T - Tb) * 60).toFixed(1)}f->${sim.frames - fb}${sim.resets !== rb ? 'R' : ''} hem${sim.stats().hemMax.toFixed(0)}`);
      busyUntil = tl + (sim.frames - fb) * RT;
    } else if (process.env.EVERY) { // EVERY=n: the page shows 60 / n frames per second (one pose every n-th 1/60 s)
      const n = Number(process.env.EVERY); if (f % n) continue; T += n / 60; P.step(n / 60, B); sim.pose(T, B);
    } else { T += 1 / 60; P.step(1 / 60, B); const Js = soft ? soft.step(1 / 60, B) : null; sim.pose(T, B, false, soft?.collide ? Js : null); }
    frames++;
    if (process.env.CUFF && f % 4 === 0 && f < 60) cuffCheck(clip);
    if (f < 60) continue; // cross-fade
    const s = sim.stats();
    if (process.env.TRUTH && f % 4 === 0) truthCheck(tr);
    if (process.env.POKE && f % 4 === 0) pokeCheck(pk);
    if (process.env.CUFF && f % 4 === 0) cuffCheck(clip);
    if (process.env.LAG) {
      const u = sim.localize(new Float32Array(3 * sim.n)); lag.hist.push(u); if (lag.hist.length > 6) lag.hist.shift();
      const SI = skin.SI, SW = skin.SW, x = sim.c.x;
      for (const d of [1, 3, 5]) { const old = lag.hist[lag.hist.length - 1 - d]; if (!old) continue; let mx = 0, hm = 0;
        const one = (i) => { let a = 0, bb = 0, c = 0; const px = old[3 * i], py = old[3 * i + 1], pz = old[3 * i + 2];
          for (let q = 0; q < 4; q++) { const w = SW[4 * i + q]; if (!(w > 0)) continue; const o = 12 * SI[4 * i + q]; a += w * (B[o] * px + B[o + 1] * py + B[o + 2] * pz + B[o + 3]); bb += w * (B[o + 4] * px + B[o + 5] * py + B[o + 6] * pz + B[o + 7]); c += w * (B[o + 8] * px + B[o + 9] * py + B[o + 10] * pz + B[o + 11]); }
          return Math.hypot(a - x[3 * i], bb - x[3 * i + 1], c - x[3 * i + 2]); };
        for (let i = 0; i < sim.n; i++) { const e = one(i); if (e > mx) mx = e; }
        for (const i of hem) { const e = one(i); if (e > hm) hm = e; }
        lag.e[d].push(mx); lag.hemE[d].push(hm); }
    }
    if (process.env.DBG && clip === 'armRaise') {
      if (coll.dbg === undefined) { const t = process.env.DBG.split(',').map(Number); let bd = 1e9; for (let i = 0; i < sim.n; i++) { const d = Math.hypot(x0[3 * i] - t[0], x0[3 * i + 1] - t[1], x0[3 * i + 2] - t[2]); if (d < bd) { bd = d; coll.dbg = i; } } coll.log = []; }
      const i = coll.dbg, c = sim.c, r = Math.hypot(c.v[3 * i] - sim.vs[3 * i], c.v[3 * i + 1] - sim.vs[3 * i + 1], c.v[3 * i + 2] - sim.vs[3 * i + 2]);
      if (coll.dmin[i] < -1 && f > 200 && (globalThis.dbgN = (globalThis.dbgN ?? 0) + 1) <= 3) { console.log(`frame ${f} particle ${i} rel ${r.toFixed(0)} cm/s`); for (const L of coll.log) console.log('  ', L.slots.join(','), 'x', L.x.map((v) => v.toFixed(2)).join(','), L.nc ? '' : 'no contact', ...Array.from({ length: L.nc }, (_, q) => `| ${PN[L.c[8 * q + 7]]} pen ${L.c[8 * q + 3].toFixed(2)} n ${[0, 1, 2].map((e) => L.c[8 * q + e].toFixed(2)).join(',')}`)); }
      coll.log.length = 0;
    }
    if (process.env.EDGES === clip && f % 60 === 0) {
      const c = sim.c, E = c.edges, R = c.edgeRest, vk = J.D.G.mesh.vertexKind, top = [];
      for (let q = 0; q < E.length; q += 2) { const a = 3 * E[q], bb = 3 * E[q + 1]; top.push([Math.hypot(c.x[a] - c.x[bb], c.x[a + 1] - c.x[bb + 1], c.x[a + 2] - c.x[bb + 2]) / R[q >> 1], E[q], E[q + 1]]); }
      top.sort((u, v) => v[0] - u[0]);
      const ds = (i) => `${['body', 'sleeve'][vk[i]]}${coll.junction?.[i] ? '+seam' : ''} ${['free', 'contact', 'grip'][coll.contact[i]]} d=${coll.dmin[i].toFixed(1)} x=(${[0, 1, 2].map((q) => c.x[3 * i + q].toFixed(1)).join(',')}) rest=(${[0, 1, 2].map((q) => x0[3 * i + q].toFixed(0)).join(',')})`;
      const armJ = P.bones.find((bn) => bn.name === 'RightArm').getWorldPosition(new (await import('three')).Vector3()), el = P.bones.find((bn) => bn.name === 'RightForeArm').getWorldPosition(new (await import('three')).Vector3());
      console.log(`-- ${clip} f=${f} edge max x${top[0][0].toFixed(2)}; >x1.5: ${top.filter((t) => t[0] > 1.5).length}; RightArm joint (${armJ.toArray().map((v) => (v * k).toFixed(0)).join(',')}) elbow (${el.toArray().map((v) => (v * k).toFixed(0)).join(',')})`);
      for (const [r, i, j] of top.slice(0, 4)) console.log(`   x${r.toFixed(2)}  ${ds(i)}  <->  ${ds(j)}`);
    }
    if (process.env.SLICE && clip === process.env.SLICE.split(':')[0] && f === Number(process.env.SLICE.split(':')[1])) await slice(Number(process.env.SLICE.split(':')[2]), process.env.SLICE.split(':')[3]);
    if (process.env.PAIR && clip === 'armRaise') {
      // PAIR=frame: per-substep contacts of the two ends of the longest edge at that frame, for the next 2 frames
      const F0 = Number(process.env.PAIR);
      if (f === F0) { const c = sim.c, E = c.edges; let bq = 0, br = 0; for (let q = 0; q < E.length; q += 2) { const a = 3 * E[q], bb = 3 * E[q + 1]; const r = Math.hypot(c.x[a] - c.x[bb], c.x[a + 1] - c.x[bb + 1], c.x[a + 2] - c.x[bb + 2]) / c.edgeRest[q >> 1]; if (r > br) { br = r; bq = q; } }
        coll.dbgSet = new Set([E[bq], E[bq + 1]]); coll.log = []; console.log(`pair ${E[bq]} ${E[bq + 1]} x${br.toFixed(2)} rest ${c.edgeRest[bq >> 1].toFixed(2)} cm; rest pos (${[0, 1, 2].map((q) => x0[3 * E[bq] + q].toFixed(0))}) (${[0, 1, 2].map((q) => x0[3 * E[bq + 1] + q].toFixed(0))}) junction ${coll.junction[E[bq]]} ${coll.junction[E[bq + 1]]} kind ${J.D.G.mesh.vertexKind[E[bq]]} ${J.D.G.mesh.vertexKind[E[bq + 1]]}`); }
      if (f === F0) { const c = sim.c, E = c.edges, vk = J.D.G.mesh.vertexKind;
        for (const i of coll.dbgSet) { console.log(` neighbours of p${i} at (${[0, 1, 2].map((q) => c.x[3 * i + q].toFixed(1))}) rep ${c.rep[i]} w ${c.w[i]}:`);
          for (let q = 0; q < E.length; q += 2) { if (E[q] !== i && E[q + 1] !== i) continue; const j = E[q] === i ? E[q + 1] : E[q]; const r = Math.hypot(c.x[3 * i] - c.x[3 * j], c.x[3 * i + 1] - c.x[3 * j + 1], c.x[3 * i + 2] - c.x[3 * j + 2]) / c.edgeRest[q >> 1];
            console.log(`    p${j} x${r.toFixed(2)} rest ${c.edgeRest[q >> 1].toFixed(1)} ${['body', 'sleeve'][vk[j]]}${coll.junction[j] ? '+seam' : ''} ${['free', 'contact', 'grip'][coll.contact[j]]} d=${coll.dmin[j].toFixed(1)} at (${[0, 1, 2].map((e) => c.x[3 * j + e].toFixed(1))}) rest (${[0, 1, 2].map((e) => x0[3 * j + e].toFixed(0))}) rep ${c.rep[j]}`); } } }
      else if (f === F0 + 1 || f === F0 + 2) { const fm = (v) => v.map((u) => u.toFixed(2)).join(','); for (const L of coll.log) console.log(`  p${L.i} in ${fm(L.x0)} -> ${fm(L.x1)} moved ${Math.hypot(L.x1[0] - L.x0[0], L.x1[1] - L.x0[1], L.x1[2] - L.x0[2]).toFixed(2)} ${['free', 'contact', 'grip'][L.st]}`, ...Array.from({ length: L.nc }, (_, q) => `| ${PN[L.c[8 * q + 7]]} pen ${L.c[8 * q + 3].toFixed(2)} n ${[0, 1, 2].map((e) => L.c[8 * q + e].toFixed(2)).join(',')}`)); coll.log.length = 0; }
      else if (coll.log) coll.log.length = 0;
    }
    if (process.env.THROW && clip === 'armRaise') {
      if (!coll.dbgSet) { coll.dbgSet = { has: () => true }; coll.log = []; globalThis.TH = new Map(); globalThis.THn = 0; }
      for (const L of coll.log) { const mv = Math.hypot(L.x1[0] - L.x0[0], L.x1[1] - L.x0[1], L.x1[2] - L.x0[2]); if (mv < 1) continue; globalThis.THn++;
        const parts = Array.from({ length: L.nc }, (_, q) => `${PN[L.c[8 * q + 7]]}:${L.c[8 * q + 3] > 1.5 ? 'deep' : L.c[8 * q + 3] > 0.45 ? 'in' : 'skin'}`).join('+');
        let dot = ''; if (L.nc >= 2) dot = ` dot ${(Math.round(5 * (L.c[0] * L.c[8] + L.c[1] * L.c[9] + L.c[2] * L.c[10])) / 5).toFixed(1)}`;
        const key = `${['free', 'contact', 'grip'][L.st]} ${parts}${dot}`; const e = globalThis.TH.get(key) ?? { n: 0, ex: null }; e.n++; if (!e.ex) e.ex = `f${f} p${L.i} (${L.x0.map((v) => v.toFixed(1))}) moved ${mv.toFixed(2)}`; globalThis.TH.set(key, e); }
      coll.log.length = 0;
    }
    if (process.env.TRACE === clip) trace(f);
    edge.push(1 + s.maxEdgeStretch); deep.push(s.maxPenetrationCm); rel.push(s.maxRelSpeed); hemS.push(s.hemMax); over.push(s.edgesOver); inside.push(s.inside);
  }
  if (RT) { console.log(`${clip.padEnd(9)} scene speed (rate) ${st(rates)}  cloth time behind s ${st(globalThis.lags ?? [0])}  resets ${sim.resets}`); globalThis.lags = []; }
  if (process.env.LAG) console.log(`${clip.padEnd(9)} DISPLAY ERROR cm (worst particle; median / p95 / max): 1 frame late ${st(lag.e[1])} | 3 frames ${st(lag.e[3])} | 5 frames ${st(lag.e[5])}   hem only: 1 fr ${st(lag.hemE[1])} | 3 fr ${st(lag.hemE[3])} | 5 fr ${st(lag.hemE[5])}`);
  if (process.env.POKE === 'where') for (const [k, e] of [...pk.where].sort((u, v) => v[1].n - u[1].n).slice(0, 9)) console.log(`     ${String((e.n / pk.n.length).toFixed(1)).padStart(5)} per frame  ${k}  mean outside ${(e.sd / e.n).toFixed(2)} cm, cloth vertex ${(e.cd / e.n).toFixed(1)} cm away, collider says cloth is ${(e.coll / e.n).toFixed(2)} cm from the skin`);
  if (process.env.CUFF && cuff[clip]) { const c = cuff[clip]; console.log(`${clip.padEnd(9)} LEFT CUFF: end past wrist cm ${st(c.end)}  over time ${c.end.filter((_, i) => i % 15 === 0).map((v) => v.toFixed(1)).join(' ')}  BARE FOREARM vertices ${st(c.bare)} of ${c.nf} [${c.tl.join(' ')}]  CUFF CENTRE off the forearm line cm ${st(c.off)} (along, past the wrist ${st(c.along)})  cuff radius ${st(c.rc)}  hand radius there ${st(c.rh)}  (hand widest ${c.rmax.toFixed(1)} cm at ${c.tmax.toFixed(1)} past the wrist)`); }
  if (process.env.POKE) console.log(`${clip.padEnd(9)} SKIN THROUGH CLOTH (body vertices > 0.05 cm outside the cloth, away from its edges): vertices ${st(pk.n)}  furthest cm ${st(pk.worst)}  where ${JSON.stringify(Object.fromEntries(Object.entries(pk.reg).map(([k, v]) => [k, +(v / pk.n.length).toFixed(1)])))}`);
  if (process.env.TRUTH) console.log(`${clip.padEnd(9)} UNDER THE SKIN (> 0.3 cm, posed mesh): particles ${st(tr.n)}  deepest cm ${st(tr.worst)}  where ${JSON.stringify(Object.fromEntries(Object.entries(tr.reg).map(([k, v]) => [k, +(v / tr.n.length).toFixed(1)])))}`);
  if (process.env.HASH) { const { createHash } = await import('node:crypto'); console.log(`${clip.padEnd(9)} HASH ${createHash('sha1').update(Buffer.from(sim.c.x.buffer, sim.c.x.byteOffset, sim.c.x.byteLength)).digest('hex').slice(0, 16)} trips ${sim.trips} resets ${sim.resets}`); }
  console.log(`${clip.padEnd(9)} edge x ${st(edge)}  deep cm ${st(deep)}  fastest cm/s ${st(rel)}  hem cm ${st(hemS)}  edges>x2 ${st(over)}  inside ${st(inside)}  trips ${sim.trips - trips0}`);
}
console.log(`${((performance.now() - t0) / frames).toFixed(1)} ms per frame`);
if (process.env.TRACE) for (const [nm, M] of Object.entries({ fastest: TR.fast, deepest: TR.deep, longestEdge: TR.edge })) {
  const cls = new Map();
  for (const [d, c] of M) { const key = d.replace(/ rest=.*/, ''); cls.set(key, (cls.get(key) ?? 0) + c); }
  console.log(`\n${nm} (of ${TR.n} frames):`);
  for (const [d, c] of [...cls].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${String(c).padStart(4)}  ${d}`);
  console.log('  top points:'); for (const [d, c] of [...M].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${String(c).padStart(4)}  ${d}`);
}
if (process.env.THROW) { console.log(`\nproject() moves > 1 cm in one substep: ${globalThis.THn}`); for (const [k, e] of [...globalThis.TH].sort((a, b) => b[1].n - a[1].n).slice(0, 14)) console.log(`  ${String(e.n).padStart(5)}  ${k}   e.g. ${e.ex}`); }

// RING=<clip>: play the clip 3 s, cross-fade to the rest pose, and print how the cloth comes to rest
// (hem displacement from the settled drape in the hips frame, mean / max speed relative to the body)
if (process.env.RING) {
  P.select(process.env.RING);
  for (let f = 0; f < 180; f++) { T += 1 / 60; P.step(1 / 60, B); sim.pose(T, B); }
  P.select(null);
  console.log(`\nring-down after ${process.env.RING} (t = s after the switch to rest; fade 0.5 s)`);
  for (let f = 1; f <= 360; f++) {
    T += 1 / 60; P.step(1 / 60, B); sim.pose(T, B);
    if (f % 12 === 0) { const s = sim.stats(); console.log(`  t ${(f / 60).toFixed(1)}  hem max ${s.hemMax.toFixed(2)} cm  mean (${s.hemMean.map((v) => v.toFixed(2)).join(', ')})  mean speed ${s.meanRelSpeed.toFixed(2)}  fastest ${s.maxRelSpeed.toFixed(0)} cm/s${s.asleep ? '  asleep' : ''}`); }
  }
}

if (process.env.RTLOG) console.log(globalThis.rtlog.filter((x, i) => i % Number(process.env.RTLOG) === 0).join(' '));
