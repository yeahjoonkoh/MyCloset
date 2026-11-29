// Sewing pattern (WP19): node test/pattern.test.mjs  (exit code 1 on failure)
// 1. Drafting constraints per size: sewn circumference at chest / waist / hem = chart, length,
//    shoulder, sleeve, opening, bicep; shoulder / side / underarm seam pairs equal; sleeve cap =
//    armhole + stated cap ease (each half); outlines CCW, no self-intersection, smooth curves.
// 2. Seams: every pairing joins the same landmarks (reversed direction), notches mirrored.
// 3. Mesh (1 cm and 2 cm): positive-area triangles inside the outline, min angle, no duplicate
//    vertices, every boundary segment present, seam vertex lists one-to-one by arc length.
// 4. Determinism and monotone grading; the SVG sheet is well-formed.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { draftPattern, draftAll, PIECE_IDS } = await mod('pattern.js');
const { buildGarmentPattern } = await mod('patternMesh.js');
const { patternSvg } = await mod('patternSvg.js');
const G = await mod('patternGeom.js');
const data = JSON.parse(readFileSync(`${root}/public/garments/tshirt.json`));

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const TOL = 0.02; // cm
const all = draftAll(data);

// 1. drafting
for (const d of all) {
  const c = d.checks, e = c.expected, id = d.size;
  for (const k of ['chest', 'waist', 'hem', 'length', 'shoulder', 'sleeve', 'opening', 'bicep']) {
    check(near(c[k], e[k], TOL), `${id} ${k}: pattern ${c[k].toFixed(3)} = chart ${e[k]}`);
  }
  check(near(c.hemEdges, e.hem, TOL), `${id} hem edges front + back ${c.hemEdges.toFixed(3)} = ${e.hem}`);
  for (const s of d.seams) {
    if (s.type.startsWith('cap')) continue;
    check(near(s.lengthA, s.lengthB, 1e-6), `${id} seam ${s.id}: ${s.lengthA.toFixed(3)} = ${s.lengthB.toFixed(3)}`);
  }
  const capF = d.seams.find((s) => s.id === 'capFrontL'), capB = d.seams.find((s) => s.id === 'capBackL');
  const easeF = capF.lengthB - capF.lengthA, easeB = capB.lengthB - capB.lengthA;
  check(near(easeF + easeB, d.params.capEase, TOL) && easeF > 0 && easeB > 0 && d.params.capEase <= 1.5,
    `${id} cap ${c.cap.toFixed(2)} = armhole ${c.armhole.toFixed(2)} + ease ${(easeF + easeB).toFixed(3)} (stated ${d.params.capEase}; front ${easeF.toFixed(2)}, back ${easeB.toFixed(2)})`);
  check(near(easeF / capF.lengthA, easeB / capB.lengthA, 1e-3), `${id} cap ease shared in proportion to the armhole halves`);
  const aF = d.pieces.front.edges.find((x) => x.id === 'armholeL'), aB = d.pieces.back.edges.find((x) => x.id === 'armholeL');
  check(aF.length > aB.length, `${id} front armhole more scooped (longer) than back: ${aF.length.toFixed(2)} > ${aB.length.toFixed(2)}`);
  check(d.pieces.front.landmarks.neck[1] < d.pieces.back.landmarks.neck[1], `${id} front neck deeper than back`);
  check(d.pieces.front.landmarks.SP[1] < 0, `${id} shoulder slopes down`);
  for (const pc of Object.values(d.pieces)) {
    check(G.polygonArea(pc.outline) > 0 && !G.selfIntersects(pc.outline), `${id} ${pc.id}: CCW, no self-intersection (area ${pc.area.toFixed(0)} cm2)`);
    check(!G.selfIntersects(pc.allowance) && G.polygonArea(pc.allowance) > pc.area, `${id} ${pc.id}: allowance outline clean and outside`);
    const kink = Math.max(...pc.edges.map((x) => G.maxTurnDeg(x.points)));
    check(kink < 8, `${id} ${pc.id}: no kinks inside edges (max turn ${kink.toFixed(2)} deg per sample)`);
    if (pc.id.startsWith('sleeve')) {
      const [cf, cb] = ['capFront', 'capBack'].map((k) => pc.edges.find((x) => x.id === k));
      const t1 = G.norm(G.sub(...(pc.side === 'R' ? [cf.points.at(-1), cf.points.at(-2)] : [cf.points[1], cf.points[0]])));
      check(Math.abs(t1[1]) < 0.02, `${id} ${pc.id}: cap halves meet tangent at the top (no peak)`);
      void cb;
    }
  }
}

// 2. seams
const M = draftPattern(data, 'M');
check(M.seams.length === 10, `10 seams (shoulder, side, cap front, cap back, underarm x L/R): ${M.seams.map((s) => s.id).join(' ')}`);
for (const s of M.seams) {
  const ea = M.pieces[s.a.piece].edges.find((x) => x.id === s.a.edge), eb = M.pieces[s.b.piece].edges.find((x) => x.id === s.b.edge);
  check(s.reversed && ea.from === eb.to && ea.to === eb.from, `seam ${s.id}: ${s.a.piece}.${s.a.edge} ${ea.from}->${ea.to} meets ${s.b.piece}.${s.b.edge} ${eb.from}->${eb.to}`);
}
for (const s of M.seams) for (const n of s.notches) {
  const na = M.pieces[s.a.piece].notches.find((x) => x.edge === s.a.edge && near(x.s, n.s, 1e-9));
  const nb = M.pieces[s.b.piece].notches.find((x) => x.edge === s.b.edge && near(x.s, 1 - n.s, 1e-9));
  check(na && nb && na.count === nb.count, `seam ${s.id}: ${n.label} notch on both edges (${n.count} mark${n.count > 1 ? 's' : ''})`);
}
check(M.pieces.sleeveR.notches.some((n) => n.label === 'shoulder' && G.dist(n.at, M.pieces.sleeveR.landmarks.top) < 1e-9), 'cap top notch at the shoulder point');

// 3. mesh
const meshes = {};
for (const h of [1, 2]) for (const size of ['XS', 'M', 'XXL']) {
  const g = buildGarmentPattern(data, size, { h });
  meshes[`${size}@${h}`] = g;
  const m = g.mesh;
  for (const id of PIECE_IDS) {
    const p = m.pieces[id], st = p.stats, v = p.vertices, poly = g.pattern.pieces[id].outline;
    let inside = true, dup = Infinity;
    for (let t = 0; t < p.triangles.length; t += 3) {
      const c = [0, 1].map((k) => (v[2 * p.triangles[t] + k] + v[2 * p.triangles[t + 1] + k] + v[2 * p.triangles[t + 2] + k]) / 3);
      if (!G.pointInPolygon(c, poly) && G.polyDist(c, poly) > 0.05 * h) inside = false;
    }
    const cell = new Map();
    for (let i = 0; i < v.length / 2; i++) {
      const k = `${Math.floor(v[2 * i] / h)},${Math.floor(v[2 * i + 1] / h)}`;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const [a, b] = k.split(',').map(Number);
        for (const j of cell.get(`${a + dx},${b + dy}`) ?? []) dup = Math.min(dup, Math.hypot(v[2 * i] - v[2 * j], v[2 * i + 1] - v[2 * j + 1]));
      }
      (cell.get(k) ?? cell.set(k, []).get(k)).push(i);
    }
    check(st.minArea > 0 && inside && st.missingBoundary === 0 && st.minAngle > 20 && dup > 0.4 * h && Math.abs(st.area - g.pattern.pieces[id].area) < 0.01 * st.area,
      `mesh ${size} h=${h} ${id}: ${st.vertices} v, ${st.triangles} t, min angle ${st.minAngle.toFixed(1)}, edges ${st.minEdge.toFixed(2)}-${st.maxEdge.toFixed(2)} (mean ${st.meanEdge.toFixed(2)}), closest pair ${dup.toFixed(2)}, boundary missing ${st.missingBoundary}`);
  }
  for (const s of m.seams) {
    const ia = m.pieces[s.a.piece].edges[s.a.edge], ib = m.pieces[s.b.piece].edges[s.b.edge];
    const pa = g.pattern.pieces[s.a.piece].edges.find((x) => x.id === s.a.edge), pb = g.pattern.pieces[s.b.piece].edges.find((x) => x.id === s.b.edge);
    let ok = ia.length === ib.length && s.pairs.length === ia.length;
    const P = (o, pc, i) => [m.vertices[2 * (o + i)], m.vertices[2 * (o + i) + 1]];
    for (let k = 0; ok && k < ia.length; k++) {
      const sA = k / (ia.length - 1);
      ok = G.dist(P(m.offsets[s.a.piece], s.a.piece, ia[k]), G.pointAt(pa.points, sA).p) < 1e-6
        && G.dist(P(m.offsets[s.b.piece], s.b.piece, ib[ia.length - 1 - k]), G.pointAt(pb.points, 1 - sA).p) < 1e-6
        && s.pairs[k][0] === ia[k] + m.offsets[s.a.piece] && s.pairs[k][1] === ib[ia.length - 1 - k] + m.offsets[s.b.piece];
    }
    check(ok, `mesh ${size} h=${h} seam ${s.id}: ${s.pairs.length} vertex pairs, matched by normalised arc length`);
  }
  check(m.triangles.length / 3 === PIECE_IDS.reduce((a, id) => a + m.pieces[id].triangles.length / 3, 0) && m.vertexCount === m.vertices.length / 2,
    `garment ${size} h=${h}: ${m.vertexCount} vertices, ${m.triangles.length / 3} triangles in global numbering`);
}

// 4. determinism, grading, svg
const again = buildGarmentPattern(data, 'M', { h: 1 });
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
check(same(again.mesh.vertices, meshes['M@1'].mesh.vertices) && same(again.mesh.triangles, meshes['M@1'].mesh.triangles), 'mesh is deterministic (bit-identical rebuild)');
const grade = (f, label) => check(all.every((d, i) => i === 0 || f(d) > f(all[i - 1])), `grading monotone XS -> XXL: ${label} ${all.map((d) => f(d).toFixed(1)).join(' ')}`);
grade((d) => d.pieces.front.area, 'front area');
grade((d) => d.pieces.back.area, 'back area');
grade((d) => d.pieces.sleeveR.area, 'sleeve area');
grade((d) => d.checks.armhole, 'armhole');
grade((d) => d.checks.cap, 'cap');
grade((d) => d.seams.find((s) => s.id === 'shoulderL').lengthA, 'shoulder seam');
grade((d) => d.seams.find((s) => s.id === 'sideL').lengthA, 'side seam');
check(all.every((d) => d.checks.capHeight > 5 && d.checks.capHeight < 11), `cap heights in a tee range: ${all.map((d) => d.checks.capHeight.toFixed(1)).join(' ')}`);
const { svg } = patternSvg(all, 'M', { u: 0.075, export: true, mesh: meshes['M@2'].mesh, compare: true });
check(svg.startsWith('<svg') && svg.endsWith('</svg>') && /width="[\d.]+cm"/.test(svg) && !svg.includes('NaN') && !svg.includes('undefined'), `export SVG well-formed, sized in cm (${(svg.length / 1024).toFixed(0)} kB)`);
check(!/class="[^"]*"[^>]*class=/.test(svg), 'no duplicate class attributes in the SVG');

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
