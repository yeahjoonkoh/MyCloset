// Pants / shorts pattern (WP24): node test/pants.test.mjs  (exit code 1 on failure)
// 1. Every size of pants-straight.json and shorts-jersey.json drafts; the chart numbers (waist,
//    hip, thigh, knee, leg opening, front / back rise, inseam) are met on the drafted outlines to
//    0.05 cm; both edges of every seam have equal length (0.05 cm); seams join the same landmarks;
//    outlines CCW, no self-intersection, no kinks; the block reads as a trouser (front narrower
//    than the back at hip and thigh, back crotch extension longer and lower, back waist raised).
// 2. Piece data: kind 3, wrap, family / anchor / regions; L pieces mirror the R pieces.
// 3. Mesh at h = 2 and h = 1: min angle >= 20 deg, inside the outline, no missing boundary segment,
//    seam pairs one-to-one at the same normalised arc length, the four crotch vertices joined.
// 4. Grading monotone; tee / hoodie carry the new fields; a chart that cannot be drafted throws;
//    SVG sheet well-formed.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { draftPattern, draftAll, pieceIds } = await mod('pattern.js');
const { buildGarmentPattern } = await mod('patternMesh.js');
const { patternSvg } = await mod('patternSvg.js');
const { edgeFields } = await mod('cloth/fields.js');
const G = await mod('patternGeom.js');
const load = (f) => JSON.parse(readFileSync(`${root}/public/garments/${f}.json`));

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const TOL = 0.05; // cm (contract)
const IDS = ['frontL', 'frontR', 'backL', 'backR'];

for (const file of ['pants-straight', 'shorts-jersey']) {
  const data = load(file);
  check(pieceIds(data).join() === IDS.join(), `${file}: pieces ${pieceIds(data).join(', ')}`);
  const all = draftAll(data);
  check(all.length === data.sizes.length, `${file}: all ${data.sizes.length} sizes draft`);
  for (const d of all) {
    const c = d.checks, e = c.expected, id = `${file} ${d.size}`;
    // 1. chart
    const keys = Object.keys(e).filter((k) => e[k] !== null);
    const bad = keys.filter((k) => !near(c[k], e[k], TOL));
    check(!bad.length, `${id} chart: ${keys.map((k) => `${k} ${c[k].toFixed(3)}/${e[k]}`).join(' ')}${bad.length ? ` BAD ${bad}` : ''}`);
    check(c.waist < c.hip, `${id} relaxed waist ${c.waist.toFixed(1)} < hip ${c.hip.toFixed(1)}`);
    // elastic waistband (WP25b): the panels' top edge (casing) is as wide as the hip (pull-on) and gathered
    // onto the relaxed elastic (gather = casing / waist); the relaxed band is the chart waist
    const topSum = IDS.reduce((a, q) => a + d.pieces[q].edges.find((x) => x.kind === 'waist').length, 0);
    check(data.pattern.waistband.elastic && near(c.waistCasing, c.hip, TOL) && near(topSum, c.waistCasing, 1e-9) && near(c.waist * c.waistGather, c.waistCasing, 1e-9) && near(c.waist, e.waist, TOL),
      `${id} elastic waistband: casing (panel top edges) ${c.waistCasing.toFixed(2)} = hip, gathered x ${c.waistGather.toFixed(3)} onto the relaxed ${c.waist.toFixed(2)}`);
    check(c.outseam > c.inseam + c.frontRise - 5 && c.outseam < c.inseam + c.backRise + 5, `${id} outseam ${c.outseam.toFixed(2)} (derived) between inseam + rises`);
    for (const s of d.seams) {
      const ea = d.pieces[s.a.piece].edges.find((x) => x.id === s.a.edge), eb = d.pieces[s.b.piece].edges.find((x) => x.id === s.b.edge);
      const ends = s.reversed ? ea.from === eb.to && ea.to === eb.from : ea.from === eb.from && ea.to === eb.to;
      check(near(s.lengthA, s.lengthB, TOL) && ends, `${id} seam ${s.id}: ${s.a.piece}.${s.a.edge} ${ea.from}->${ea.to} ${s.lengthA.toFixed(3)} = ${s.b.piece}.${s.b.edge} ${eb.from}->${eb.to} ${s.lengthB.toFixed(3)}`);
    }
    const ids = d.seams.map((s) => s.id).sort().join();
    check(ids === ['inseamL', 'inseamR', 'outseamL', 'outseamR', 'riseBack', 'riseFront'].join(), `${id} seams ${ids}`);
    for (const s of d.seams) for (const n of s.notches) {
      const na = d.pieces[s.a.piece].notches.find((x) => x.edge === s.a.edge && near(x.s, n.s, 1e-9));
      const nb = d.pieces[s.b.piece].notches.find((x) => x.edge === s.b.edge && near(x.s, 1 - n.s, 1e-9));
      const same = na && nb && na.count === nb.count && near(na.at[1], nb.at[1], 1e-6);
      if (!same) check(false, `${id} seam ${s.id}: ${n.label} notch on both edges at the same height`);
    }
    check(d.seams.find((s) => s.id === 'outseamR').notches.map((n) => n.label).join() === (data.sizes[0].knee ? 'hip,knee' : 'hip'), `${id} outseam notches ${d.seams.find((s) => s.id === 'outseamR').notches.map((n) => n.label)}`);
    for (const pc of Object.values(d.pieces)) {
      const kink = Math.max(...pc.edges.map((x) => G.maxTurnDeg(x.points)));
      check(G.polygonArea(pc.outline) > 0 && !G.selfIntersects(pc.outline) && !G.selfIntersects(pc.allowance) && G.polygonArea(pc.allowance) > pc.area && kink < 8,
        `${id} ${pc.id}: CCW, clean outline + allowance (area ${pc.area.toFixed(0)} cm2), max turn ${kink.toFixed(2)} deg`);
    }
    // trouser block shape
    const f = d.pieces.frontR, b = d.pieces.backR, w = c.widths;
    check(w.hip.front < w.hip.back && w.thigh.front < w.thigh.back, `${id} front narrower than back: hip ${w.hip.front.toFixed(1)} < ${w.hip.back.toFixed(1)}, thigh ${w.thigh.front.toFixed(1)} < ${w.thigh.back.toFixed(1)}`);
    check(b.widths.ext > 1.8 * f.widths.ext && b.landmarks.CR[1] < f.landmarks.CR[1], `${id} back crotch extension ${b.widths.ext.toFixed(2)} > front ${f.widths.ext.toFixed(2)}, back crotch point ${(f.landmarks.CR[1] - b.landmarks.CR[1]).toFixed(2)} cm lower`);
    check(c.backWaistRaise > 1.5 && c.backWaistRaise < 8, `${id} back waist raised ${c.backWaistRaise.toFixed(2)} cm at the centre back`);
    if (c.knee !== null) {
      const sideX = (pc, y) => G.sliceX(pc.outline, y);
      const k = sideX(f, f.levels.knee), h = sideX(f, f.levels.hem + 1e-6);
      check(near(k[0] + k[1], 0, 1e-6) && near(h[0] + h[1], 0, 1e-6), `${id} knee and hem centred on the crease (straight leg): knee ${k.map((x) => x.toFixed(2))}, hem ${h.map((x) => x.toFixed(2))}`);
    }
    // 2. piece data
    const okData = IDS.every((pid) => {
      const pc = d.pieces[pid];
      return pc.kind === 3 && pc.wrap.around === 'leg' && pc.wrap.side === pid.at(-1) && pc.wrap.face === pid.slice(0, -1) && pc.placement.wrap === pc.wrap;
    });
    check(okData && d.family === 'bottom' && d.anchor === 'waist', `${id} piece kind 3 + wrap {leg, side, face}; family ${d.family}, anchor ${d.anchor}`);
    const regs = Object.keys(d.regions);
    check(['waist', 'hip', 'thigh', 'legOpening'].every((r) => regs.includes(r)) && (c.knee === null) !== regs.includes('knee'), `${id} regions ${regs.join(', ')}`);
    check(['waist', 'hip', 'thigh', 'legOpening', 'length'].every((r) => data.fit.regions[r]) && Object.keys(data.fit.recommend.minEase).every((r) => data.fit.regions[r]), `${id} fit.regions / recommend.minEase regions defined`);
    const mirror = (a, bb) => a.edges.length === bb.edges.length && a.edges.every((ea, i) => {
      const eb = bb.edges[bb.edges.length - 1 - i];
      return ea.id === eb.id && near(ea.length, eb.length, 1e-9) && G.dist(ea.points[0], [-eb.points.at(-1)[0], eb.points.at(-1)[1]]) < 1e-9;
    });
    check(mirror(d.pieces.frontL, d.pieces.frontR) && mirror(d.pieces.backL, d.pieces.backR), `${id} L panels are mirrors of the R panels`);
  }
  // 3. mesh
  for (const h of [2, 1]) for (const size of h === 2 ? data.sizes.map((s) => s.id) : ['XS', 'M', 'XXL']) {
    const g = buildGarmentPattern(data, size, { h }), m = g.mesh;
    const rows = [];
    let ok = true;
    for (const id of IDS) {
      const p = m.pieces[id], st = p.stats, v = p.vertices, poly = g.pattern.pieces[id].outline;
      let inside = true;
      for (let t = 0; t < p.triangles.length; t += 3) {
        const cc = [0, 1].map((k) => (v[2 * p.triangles[t] + k] + v[2 * p.triangles[t + 1] + k] + v[2 * p.triangles[t + 2] + k]) / 3);
        if (!G.pointInPolygon(cc, poly) && G.polyDist(cc, poly) > 0.05 * h) inside = false;
      }
      const good = st.minArea > 0 && inside && st.missingBoundary === 0 && st.minAngle >= 20 && Math.abs(st.area - g.pattern.pieces[id].area) < 0.01 * st.area;
      ok &&= good;
      rows.push(`${id} ${st.vertices}v/${st.triangles}t min ${st.minAngle.toFixed(1)}°${good ? '' : ' BAD'}`);
    }
    check(ok, `${file} ${size} h=${h} mesh: ${m.vertexCount} vertices, ${m.triangles.length / 3} triangles; ${rows.join('; ')}`);
    let pairsOk = true;
    for (const s of m.seams) {
      const ia = m.pieces[s.a.piece].edges[s.a.edge], ib = m.pieces[s.b.piece].edges[s.b.edge];
      const pa = g.pattern.pieces[s.a.piece].edges.find((x) => x.id === s.a.edge), pb = g.pattern.pieces[s.b.piece].edges.find((x) => x.id === s.b.edge);
      let ok2 = ia.length === ib.length && s.pairs.length === ia.length && new Set(s.pairs.map((q) => q[0])).size === ia.length && new Set(s.pairs.map((q) => q[1])).size === ia.length;
      const P = (pc, i) => [m.vertices[2 * (m.offsets[pc] + i)], m.vertices[2 * (m.offsets[pc] + i) + 1]];
      for (let k = 0; ok2 && k < ia.length; k++) {
        const sA = k / (ia.length - 1), kb = s.reversed ? ia.length - 1 - k : k;
        ok2 = G.dist(P(s.a.piece, ia[k]), G.pointAt(pa.points, sA).p) < 1e-6 && G.dist(P(s.b.piece, ib[kb]), G.pointAt(pb.points, s.reversed ? 1 - sA : sA).p) < 1e-6
          && s.pairs[k][0] === ia[k] + m.offsets[s.a.piece] && s.pairs[k][1] === ib[kb] + m.offsets[s.b.piece];
      }
      pairsOk &&= ok2;
      if (!ok2) check(false, `${file} ${size} h=${h} seam ${s.id}: pairs not one-to-one by normalised arc length`);
    }
    check(pairsOk, `${file} ${size} h=${h} seams: ${m.seams.map((s) => `${s.id} ${s.pairs.length}`).join(', ')} pairs, one-to-one, same normalised arc length`);
    // crotch: the crotch vertex of each panel (inseam end = rise start) joined in a ring of four
    const crotch = Object.fromEntries(IDS.map((id) => [id, m.offsets[id] + m.pieces[id].edges.inseam.at(g.pattern.pieces[id].edges.find((e) => e.id === 'inseam').to === 'CROTCH' ? -1 : 0)]));
    const linked = new Set();
    for (const s of m.seams) for (const [a, b] of s.pairs) if (Object.values(crotch).includes(a) && Object.values(crotch).includes(b)) linked.add([a, b].sort((x, y) => x - y).join('-'));
    const rist = IDS.every((id) => g.pattern.pieces[id].edges.find((e) => e.id === 'rise').from === 'CROTCH' ? m.pieces[id].edges.rise[0] === crotch[id] - m.offsets[id] : m.pieces[id].edges.rise.at(-1) === crotch[id] - m.offsets[id]);
    check(linked.size === 4 && rist, `${file} ${size} h=${h} crotch point: 4 panel vertices (inseam end = rise end on each), ${linked.size} seam links between them (ring fR-bR-bL-fL)`);
    check(m.vertexKind.every((k) => k === 3) && m.pieceOrder.join() === IDS.join() && IDS.every((id) => g.placement[id].wrap.side === id.at(-1)), `${file} ${size} h=${h} vertexKind 3 for every vertex, placement carries wrap`);
    if (h === 2 && size === 'M') {
      const F = edgeFields(g);
      let wb = 0, legHem = 0;
      for (let i = 0; i < m.vertexCount; i++) { if (F[4 * i + 2] < data.pattern.waistband.width) wb++; if (F[4 * i + 1] < 1e-6) legHem++; }
      check(wb > 0 && legHem > 0 && Number.isFinite(F[0]) && F.every((x) => x >= 0), `${file} M fields: ${wb} vertices in the waistband (slot 2), ${legHem} on the leg hems (slot 1)`);
    }
  }
  // 4. grading, determinism, svg
  const grade = (fn, label, strict = true) => check(all.every((d, i) => i === 0 || (strict ? fn(d) > fn(all[i - 1]) : fn(d) >= fn(all[i - 1]) - TOL)), `${file} grading monotone: ${label} ${all.map((d) => fn(d).toFixed(1)).join(' ')}`);
  for (const k of ['waist', 'hip', 'thigh', 'legOpening', 'frontRise', 'backRise', 'outseam']) grade((d) => d.checks[k], k);
  grade((d) => d.checks.inseam, 'inseam', file !== 'shorts-jersey');
  if (data.sizes[0].knee) grade((d) => d.checks.knee, 'knee');
  for (const id of ['frontR', 'backR']) grade((d) => d.pieces[id].area, `${id} area`);
  const again = buildGarmentPattern(data, 'M', { h: 2 }), ref = buildGarmentPattern(data, 'M', { h: 2 });
  check(again.mesh.vertices.every((x, i) => x === ref.mesh.vertices[i]) && again.mesh.triangles.every((x, i) => x === ref.mesh.triangles[i]), `${file} mesh deterministic`);
  const { svg } = patternSvg(all, 'M', { u: 0.075, export: true, mesh: ref.mesh, compare: true });
  check(svg.startsWith('<svg') && svg.endsWith('</svg>') && /width="[\d.]+cm"/.test(svg) && !svg.includes('NaN') && !svg.includes('undefined'), `${file} export SVG well-formed (${(svg.length / 1024).toFixed(0)} kB)`);
}

// pants M against the sanity numbers
const pm = draftPattern(load('pants-straight'), 'M').checks;
check(near(pm.waist, 76, TOL) && near(pm.hip, 104, TOL) && near(pm.inseam, 78, TOL) && pm.outseam > 100 && pm.outseam < 110, `pants M: waist ${pm.waist.toFixed(2)}, hip ${pm.hip.toFixed(2)}, inseam ${pm.inseam.toFixed(2)}, outseam ${pm.outseam.toFixed(2)}`);

// a fixed (non-elastic) waistband: the panels' top edge is the chart waist, nothing gathered
const fixedWb = load('pants-straight');
fixedWb.pattern.waistband = { ...fixedWb.pattern.waistband, elastic: false };
const pf = draftPattern(fixedWb, 'M').checks;
check(near(pf.waist, 76, TOL) && near(pf.waistCasing, 76, TOL) && pf.waistGather === 1, `fixed waistband M: top edges ${pf.waistCasing.toFixed(2)} = waist ${pf.waist.toFixed(2)}, gather ${pf.waistGather}`);

// tee / hoodie carry the new fields
for (const file of ['tshirt', 'cdg-tshirt-slim', 'si-hooded-full-zip']) {
  const data = load(file), d = draftPattern(data, data.defaultSize), g = buildGarmentPattern(data, data.defaultSize, { h: 2 });
  const want = { front: [0, 'torso', null, 'front'], back: [0, 'torso', null, 'back'], sleeveL: [1, 'arm', 'L', null], sleeveR: [1, 'arm', 'R', null], hoodL: [2, 'neck', 'L', null], hoodR: [2, 'neck', 'R', null] };
  const ok = pieceIds(data).every((id) => { const pc = d.pieces[id], w = want[id]; return pc.kind === w[0] && pc.wrap.around === w[1] && pc.wrap.side === w[2] && pc.wrap.face === w[3]; });
  const vk = pieceIds(data).every((id, k) => { for (let i = 0; i < g.mesh.vertexCount; i++) if (g.mesh.vertexPiece[i] === k && g.mesh.vertexKind[i] !== d.pieces[id].kind) return false; return true; });
  check(ok && vk && d.family === 'top' && d.anchor === 'hps' && ['chest', 'waist', 'hem', 'shoulders', 'sleeves'].every((r) => d.regions[r]),
    `${file}: kind / wrap on ${pieceIds(data).join(', ')}, vertexKind = piece.kind, family ${d.family}, anchor ${d.anchor}, regions ${Object.keys(d.regions).join(', ')}`);
}

// a chart that cannot be drafted is refused, naming the size and the measurement
const broken = load('pants-straight');
broken.sizes = broken.sizes.map((s) => (s.id === 'M' ? { ...s, frontRise: 18 } : s));
let msg = '';
try { draftPattern(broken, 'M'); } catch (e) { msg = e.message; }
check(/size M/.test(msg) && /frontRise/.test(msg), `front rise shorter than the hip line throws: "${msg}"`);
const noThigh = load('pants-straight');
noThigh.sizes = noThigh.sizes.map((s) => (s.id === 'S' ? { ...s, thigh: undefined } : s));
msg = '';
try { draftPattern(noThigh, 'S'); } catch (e) { msg = e.message; }
check(/size S/.test(msg) && /thigh/.test(msg), `missing chart column throws: "${msg}"`);
let unknown = '';
try { draftPattern({ ...broken, type: 'skirt' }, 'M'); } catch (e) { unknown = e.message; }
check(/unknown garment type/.test(unknown), `unknown type throws: "${unknown}"`);

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
