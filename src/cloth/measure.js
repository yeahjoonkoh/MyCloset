// Measurements on the sewn, draped cloth (WP20): lengths of material lines in 3D (cm), so the
// garment's true size can be checked against the chart (the flat pattern equals the chart).
// A material line is the set of points with a given pattern coordinate (e.g. the chest line
// py = chest level on front + back); its 3D length includes any stretch, not the wrinkles' depth.

/** 3D length of the material line {pattern coordinate `axis` (0 = x, 1 = y) = v} on one piece. */
export function materialLine(G, x, piece, axis, v, range = null) {
  const m = G.mesh, o = m.offsets[piece], mp = m.pieces[piece], V = m.vertices, T = mp.triangles;
  let len = 0;
  const pt = (g) => [x[3 * g], x[3 * g + 1], x[3 * g + 2]];
  for (let t = 0; t < T.length; t += 3) {
    const ids = [T[t] + o, T[t + 1] + o, T[t + 2] + o];
    const cut = [];
    for (let k = 0; k < 3; k++) {
      const a = ids[k], b = ids[(k + 1) % 3];
      const va = V[2 * a + axis] - v, vb = V[2 * b + axis] - v;
      if ((va < 0) === (vb < 0)) continue;
      const f = va / (va - vb);
      const other = V[2 * a + 1 - axis] + f * (V[2 * b + 1 - axis] - V[2 * a + 1 - axis]);
      if (range && (other < range[0] || other > range[1])) continue;
      const A = pt(a), B = pt(b);
      cut.push([A[0] + f * (B[0] - A[0]), A[1] + f * (B[1] - A[1]), A[2] + f * (B[2] - A[2])]);
    }
    if (cut.length === 2) len += Math.hypot(cut[0][0] - cut[1][0], cut[0][1] - cut[1][1], cut[0][2] - cut[1][2]);
  }
  return len;
}

/** 3D length of a boundary edge polyline (pattern edge id) of a piece. */
export function edgeLength(G, x, piece, edgeId) {
  const m = G.mesh, ids = m.pieces[piece].edges[edgeId], o = m.offsets[piece];
  let len = 0;
  for (let k = 1; k < ids.length; k++) {
    const a = ids[k - 1] + o, b = ids[k] + o;
    len += Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]);
  }
  return len;
}

/** Sewn garment measurements (cm) vs the flat pattern (= chart). A bottom: bottomMeasures. */
export function garmentMeasures(G, x) {
  if (G.pattern.family === 'bottom') return bottomMeasures(G, x);
  const P = G.pattern, f = P.pieces.front, sl = P.pieces.sleeveR, prm = P.params;
  const girth = (y) => materialLine(G, x, 'front', 1, y) + materialLine(G, x, 'back', 1, y);
  const hem = edgeLength(G, x, 'front', 'hem') + edgeLength(G, x, 'back', 'hem');
  const hx = prm.neckWidth / 2;
  const length = 0.5 * (materialLine(G, x, 'front', 0, hx + 1e-4) + materialLine(G, x, 'back', 0, hx + 1e-4));
  const sleeve = 0.5 * (materialLine(G, x, 'sleeveL', 0, 1e-4, [-prm.sleeve, sl.levels.bicep]) + materialLine(G, x, 'sleeveR', 0, 1e-4, [-prm.sleeve, sl.levels.bicep]));
  const opening = 0.5 * (edgeLength(G, x, 'sleeveL', 'hem') + edgeLength(G, x, 'sleeveR', 'hem'));
  const out = {
    chest: girth(f.levels.chest + 1e-4), waist: girth(f.levels.waist + 1e-4), hem, length,
    sleeveBelowBicep: sleeve, opening,
  };
  const expect = { chest: prm.chest, waist: prm.waist, hem: prm.hem, length: prm.length, sleeveBelowBicep: prm.sleeve + sl.levels.bicep, opening: prm.opening };
  const err = Object.fromEntries(Object.keys(out).map((k) => [k, (out[k] - expect[k]) / expect[k]]));
  return { cm: out, chart: expect, err };
}

/**
 * Sewn measurements of a bottom (WP25), from pattern.regions: waist along the top edge (4 panels),
 * hip girth on the hip line, per leg the thigh / knee girths and the leg opening (hem), inseam and
 * outseam (front panel's edge, = the back's), front / back rise (one panel's centre seam, both
 * sides averaged). { cm, chart, err } as for a top (the mean of the two legs), + perSide { L, R }.
 */
export function bottomMeasures(G, x) {
  const P = G.pattern, R = P.regions, prm = P.params;
  const ids = (S) => Object.values(P.pieces).filter((pc) => pc.wrap?.around === 'leg' && pc.wrap.side === S);
  const legs = { L: ids('L'), R: ids('R') }, all = [...legs.L, ...legs.R];
  const girth = (pcs, y) => pcs.reduce((a, pc) => a + materialLine(G, x, pc.id, 1, y + 1e-4), 0);
  const edges = (pcs, kind) => pcs.reduce((a, pc) => a + edgeLength(G, x, pc.id, pc.edges.find((e) => e.kind === kind).id), 0);
  const front = (S) => legs[S].find((pc) => pc.wrap.face === 'front'), back = (S) => legs[S].find((pc) => pc.wrap.face === 'back');
  const perSide = {};
  const side = (key, f) => { perSide[key] = { L: f('L'), R: f('R') }; return 0.5 * (perSide[key].L + perSide[key].R); };
  const out = {
    waist: edges(all, 'waist'),
    hip: girth(all, R.hip.y),
    thigh: side('thigh', (S) => girth(legs[S], R.thigh.y)),
    ...(R.knee ? { knee: side('knee', (S) => girth(legs[S], R.knee.y)) } : {}),
    legOpening: side('legOpening', (S) => edges(legs[S], 'hem')),
    inseam: side('inseam', (S) => edges([front(S)], 'inseam')),
    outseam: side('outseam', (S) => edges([front(S)], 'outseam')),
    frontRise: side('frontRise', (S) => edges([front(S)], 'rise')),
    backRise: side('backRise', (S) => edges([back(S)], 'rise')),
  };
  const expect = { waist: prm.waist, hip: prm.hip, thigh: prm.thigh, ...(R.knee ? { knee: prm.knee } : {}), legOpening: prm.opening,
    inseam: prm.inseam, outseam: P.checks.outseam, frontRise: prm.frontRise, backRise: prm.backRise };
  const err = Object.fromEntries(Object.keys(out).map((k) => [k, (out[k] - expect[k]) / expect[k]]));
  return { cm: out, chart: expect, err, perSide };
}
