// Trouser / shorts drafter (PLAN.md section 28, WP24): a simplified real trouser block drafted from
// a size chart, solved numerically so that every chart number is met on the drafted geometry.
//
// Pieces: frontL, frontR, backL, backR (kind 3, leg panels; the waistband is the top band of the
// panels). Each panel is in its own frame: cm, y up, y = 0 at the top of the waist edge at the side
// seam, x = 0 on the crease line (the grainline). As on the tee, a front is seen from outside with
// +x towards the wearer's left, a back seen from outside with +x towards the wearer's right. So the
// crotch (centre) side is +x on frontR and backL, and -x on frontL and backR (the mirrors).
//
// Block (one leg, front and back): hip line at hipBelowWaist; front hip = hip/4 - split.hip, back
// hip = hip/4 + split.hip; crotch extensions beyond the centre lines, the back's larger
// (extension.back / extension.front); the back centre seam tilted by the seat angle and the back
// waist raised at the centre back; the outseam is the same curve on front and back (the back's is
// shifted by split.leg so that both panels are centred on their crease at the knee and the hem):
// waist -> hip (hip curve), hip -> knee (smooth), knee -> hem (straight). Knee and hem: front =
// girth/2 - split.leg, back = girth/2 + split.leg. The back crotch point is dropped below the front
// crotch line so that both inseams have the chart length.
//
// Solved (bisection): extension scale -> thigh; crotch depth -> front rise; leg length -> inseam;
// back crotch drop -> back inseam = front inseam; back waist raise -> back rise; side take-in at
// the waist -> the panels' top edge. Measured afterwards on the drafted outlines (checks).
//
// Waistband (WP25b). A fixed waistband: the panels' top edge is the chart waist. An elastic waistband
// (pull-on trousers): the panels' top edge (the casing) is as wide as the chart hip by default
// (waistband.casing overrides it), so the trousers pass over the hips, and it is gathered onto an
// elastic whose relaxed length is the chart waist: waistband.gather = casing / waist. The panel is
// then nearly straight from the hip to the top at the side seam (no side shaping); the cloth gives
// the band's edges rest lengths shortened along the waist by 1 / gather (solver.js waistGather).
// checks.waist is the relaxed band (sum of the top edges / gather = the chart waist), checks.waistCasing
// the flat top edge of the four panels.

import { add, sub, mul, norm, line, vcubic, mirrorRev, reverseCurves, sampleCurves, polyLength, polygonArea, bisect, sliceX, dist } from './patternGeom.js';
import { makeEdge, addNotch, allowanceOf, allowanceOutline, outlineOf } from './patternParts.js';

export const PANTS_IDS = ['frontL', 'frontR', 'backL', 'backR'];
const DEG = Math.PI / 180;
/** Thigh girth is measured this far below the (front) crotch line. */
export const THIGH_BELOW_CROTCH = 2.5;

const CHART_KEYS = ['waist', 'hip', 'thigh', 'legOpening', 'frontRise', 'backRise', 'inseam'];

/** One size's chart entry + drafting parameters (per-size maps resolved). */
export function resolvePantsParams(data, sizeId) {
  const s = data.sizes.find((x) => x.id === sizeId);
  if (!s) throw new Error(`unknown size ${sizeId}`);
  const p = data.pattern;
  if (!p) throw new Error(`${data.id}: no "pattern" block`);
  for (const k of CHART_KEYS) if (!Number.isFinite(s[k])) throw new Error(`${data.id} size ${sizeId}: the chart has no ${k}`);
  const r = (v) => (v !== null && typeof v === 'object' ? v[sizeId] : v);
  const hasKnee = Number.isFinite(s.knee);
  const wb = { width: 3.5, elastic: true, ...p.waistband };
  // the casing (flat top edge of the panels): a fixed waistband = the chart waist; an elastic one = the
  // chart hip unless the pattern gives it, never less than the relaxed elastic
  const casing = wb.elastic ? Math.max(s.waist, r(wb.casing) ?? s.hip) : s.waist;
  return {
    id: sizeId, type: data.type ?? 'pants',
    waist: s.waist, hip: s.hip, thigh: s.thigh, knee: hasKnee ? s.knee : null, opening: s.legOpening,
    frontRise: s.frontRise, backRise: s.backRise, inseam: s.inseam,
    hipBelowWaist: r(p.hipBelowWaist),
    kneeBelowCrotch: hasKnee ? (r(p.kneeBelowCrotch) ?? 0.45 * s.inseam) : null,
    waistband: { ...wb, casing, gather: casing / s.waist },
    hemRib: p.hemRib ?? null,
    split: { hip: 1, leg: 1, ...p.split },
    seatAngleDeg: r(p.seatAngleDeg) ?? 10,
    frontCentreIn: r(p.frontCentreIn) ?? 1,
    frontWaistDrop: r(p.frontWaistDrop) ?? 0,
    extension: { front: 1, back: 2.1, ...p.extension },
    rise: {
      front: { atHip: 0.55, atCrotch: 0.5, ...p.rise?.front },
      back: { atHip: 0.5, atCrotch: 0.45, ...p.rise?.back },
    },
    inseamCurve: { atKnee: 0.4, atCrotch: 0.25, ...p.inseamCurve },
    outseamCurve: { atHip: 0.4, atKnee: 0.35, ...p.outseamCurve },
    waistCurve: p.waistCurve ?? 0.35,
    allowance: p.allowance,
  };
}

/**
 * Edge curves of one native panel (crotch side on +x) for the unknowns v = { e, cd, L, d, r, inS }:
 * e extension scale, cd crotch depth (side waist -> front crotch line), L leg length (front crotch
 * line -> hem), d back crotch drop, r back waist raise at the centre back, inS side take-in at the
 * waist. Curves of each edge run in CCW order (outseam down, hem, inseam up, rise up, waist).
 */
function panelGeom(P, v, face) {
  const front = face === 'front';
  const hb = P.hipBelowWaist, yh = -hb, yc = -v.cd, yH = yc - v.L;
  const knee = P.knee !== null;
  const yk = knee ? yc - P.kneeBelowCrotch : null;
  const sp = P.split;
  const wHf = P.hip / 4 - sp.hip, wHb = P.hip / 4 + sp.hip;
  const extF = v.e * P.extension.front, extB = v.e * P.extension.back;
  const tau = front ? 0 : -sp.leg; // the back outseam is the front's, shifted
  const sH = -(wHf + extF) / 2 + tau; // front crease centred between the side seam and the crotch point
  const wH = front ? wHf : wHb;
  const HS = [sH, yh], WS = [sH + v.inS, 0];
  const halfW = (g) => (front ? g / 2 - sp.leg : g / 2 + sp.leg) / 2;
  const oW = halfW(P.opening);
  const HO = [-oW, yH], HI = [oW, yH];
  const KS = knee ? [-halfW(P.knee), yk] : null, KI = knee ? [halfW(P.knee), yk] : null;
  const oc = P.outseamCurve, ic = P.inseamCurve;
  // outseam: waist -> hip -> knee -> hem
  const lowS = knee ? KS : HO, upS = knee ? norm(sub(KS, HO)) : [0, 1];
  const outseam = [vcubic(WS, HS), [HS, [HS[0], HS[1] - oc.atHip * (HS[1] - lowS[1])], add(lowS, mul(upS, oc.atKnee * (HS[1] - lowS[1]))), lowS]];
  if (knee) outseam.push(line(KS, HO));
  // centre line, crotch point
  const th = front ? 0 : P.seatAngleDeg * DEG;
  const C0 = [sH + wH, yh]; // centre line at the hip line (start of the crotch curve)
  const dir = front ? norm(sub(C0, [C0[0] - P.frontCentreIn, -P.frontWaistDrop])) : [Math.sin(th), -Math.cos(th)];
  const yCR = front ? yc : yc - v.d;
  const corner = front ? C0[0] : C0[0] + Math.tan(th) * (yh - yCR); // centre line extended to the crotch level
  const CR = [corner + (front ? extF : extB), yCR];
  const WC = front ? [C0[0] - P.frontCentreIn, -P.frontWaistDrop] : sub(C0, mul(dir, (hb + v.r) / Math.cos(th)));
  const rc = front ? P.rise.front : P.rise.back;
  const drop = C0[1] - CR[1];
  const crotch = [C0, add(C0, mul(dir, rc.atHip * drop / Math.abs(dir[1]))), [CR[0] - rc.atCrotch * (CR[0] - corner), CR[1]], CR];
  const rise = reverseCurves([line(WC, C0), crotch]); // crotch point -> centre waist
  // inseam: hem -> knee -> crotch point
  const lowI = knee ? KI : HI, upI = knee ? norm(sub(KI, HI)) : [0, 1];
  const span = CR[1] - lowI[1];
  const inseam = [];
  if (knee) inseam.push(line(HI, KI));
  inseam.push([lowI, add(lowI, mul(upI, ic.atKnee * span)), [CR[0] - ic.atCrotch * (CR[0] - lowI[0]), CR[1] - ic.atCrotch * span], CR]);
  // waist: centre -> side, square to the centre seam at the centre, horizontal at the side
  const wl = dist(WC, WS), perp = [dir[1], -dir[0]];
  const waist = [[WC, add(WC, mul(perp, P.waistCurve * wl)), [WS[0] + P.waistCurve * wl, WS[1]], WS]];
  return {
    curves: { outseam, hem: [line(HO, HI)], inseam, rise, waist },
    landmarks: { WS, HS, KS, HO, HI, KI, CR, C0, WC, corner: [corner, yCR] },
    levels: { waist: 0, hip: yh, crotch: yc, crotchPoint: yCR, thigh: yc - THIGH_BELOW_CROTCH, knee: yk, hem: yH, centreWaist: WC[1] },
    widths: { hip: wH, ext: front ? extF : extB },
  };
}

const lenOf = (curves) => polyLength(sampleCurves(curves));
const quickOutline = (g) => ['outseam', 'hem', 'inseam', 'rise', 'waist'].flatMap((k) => sampleCurves(g.curves[k]).slice(0, -1));
const widthAt = (g, y) => { const r = sliceX(quickOutline(g), y); return r ? r[1] - r[0] : NaN; };

/** Solve the unknowns so the drafted geometry meets the chart (throws, naming the size and measurement). */
export function solvePants(P) {
  const fail = (what, why) => { throw new Error(`size ${P.id}: cannot draft ${what} (${why})`); };
  const hb = P.hipBelowWaist;
  const v = { e: 1, cd: hb + 6, L: P.inseam, d: 0, r: 3, inS: 3 };
  const F = () => panelGeom(P, v, 'front'), B = () => panelGeom(P, v, 'back');
  const solve1 = (key, f, lo, hi, what) => {
    const g = (x) => { v[key] = x; return f(); };
    const flo = g(lo), fhi = g(hi);
    if (!(flo <= 0 && fhi >= 0)) fail(what, `no ${key} in [${lo}, ${hi}] reaches it: ${flo.toFixed(2)} .. ${fhi.toFixed(2)} cm off`);
    v[key] = bisect(g, lo, hi, 56);
    return v[key];
  };
  const minCd = hb + 1;
  const inner = (e) => {
    v.e = e;
    v.cd = minCd; // the front rise must reach below the hip line
    if (lenOf(F().curves.rise) > P.frontRise) fail('frontRise', `${P.frontRise} cm is too short to reach 1 cm below the hip line at ${hb} cm`);
    solve1('cd', () => lenOf(F().curves.rise) - P.frontRise, minCd, hb + 40, 'frontRise');
    const minL = P.knee !== null ? P.kneeBelowCrotch + 1 : THIGH_BELOW_CROTCH + 1;
    solve1('L', () => lenOf(F().curves.inseam) - P.inseam, minL, P.inseam + 10, 'inseam');
    solve1('d', () => P.inseam - lenOf(B().curves.inseam), -6, Math.min(12, v.L - 1), 'back inseam = front inseam');
    return widthAt(F(), -v.cd - THIGH_BELOW_CROTCH) + widthAt(B(), -v.cd - THIGH_BELOW_CROTCH) - P.thigh;
  };
  const lo = 0.05, hi = 4;
  const tlo = inner(lo), thi = inner(hi);
  if (!(tlo <= 0 && thi >= 0)) fail('thigh', `crotch extensions from ${lo} to ${hi} x give a thigh of ${(tlo + P.thigh).toFixed(1)} .. ${(thi + P.thigh).toFixed(1)} cm for a chart of ${P.thigh}`);
  v.e = bisect(inner, lo, hi, 48);
  inner(v.e);
  solve1('r', () => lenOf(B().curves.rise) - P.backRise, -8, 25, 'backRise');
  const waistSum = () => 2 * (lenOf(F().curves.waist) + lenOf(B().curves.waist));
  solve1('inS', () => P.waistband.casing - waistSum(), -8, P.hip / 4 - P.split.hip - P.frontCentreIn - 2, P.waistband.gather > 1 ? 'waistband casing' : 'waist');
  // sanity of the block
  const f = F(), b = B();
  if (b.landmarks.WC[0] - b.landmarks.WS[0] < 3) fail('waist', `back waist only ${(b.landmarks.WC[0] - b.landmarks.WS[0]).toFixed(1)} cm wide: waist / back rise / seat angle inconsistent`);
  if (v.d > THIGH_BELOW_CROTCH) fail('thigh', `back crotch dropped ${v.d.toFixed(2)} cm below the front crotch line (> ${THIGH_BELOW_CROTCH}): inseam / rises inconsistent`);
  if (f.landmarks.CR[1] >= f.levels.hip) fail('frontRise', 'crotch above the hip line');
  return v;
}

/** One native panel as a piece; `mirror` flips it about the crease (the other leg). */
function legPanel(P, v, face, side, mirror) {
  const g = panelGeom(P, v, face);
  const c = g.curves, S = side, centre = face === 'front' ? 'CF_WAIST' : 'CB_WAIST';
  let edges = [
    makeEdge('outseam', 'outseam', c.outseam, `WAIST_SIDE_${S}`, `HEM_OUT_${S}`),
    makeEdge('hem', 'hem', c.hem, `HEM_OUT_${S}`, `HEM_IN_${S}`),
    makeEdge('inseam', 'inseam', c.inseam, `HEM_IN_${S}`, 'CROTCH'),
    makeEdge('rise', 'rise', c.rise, 'CROTCH', centre),
    makeEdge('waist', 'waist', c.waist, centre, `WAIST_SIDE_${S}`),
  ];
  if (mirror) edges = edges.slice().reverse().map((e) => makeEdge(e.id, e.kind, mirrorRev(e.curves), e.to, e.from));
  const m = mirror ? -1 : 1, mp = (p) => (p ? [m * p[0], p[1]] : null);
  const landmarks = Object.fromEntries(Object.entries(g.landmarks).map(([k, p]) => [k, mp(p)]));
  const L = g.levels;
  const sideName = S === 'L' ? 'left' : 'right', Face = face === 'front' ? 'Front' : 'Back';
  const wrap = { around: 'leg', side: S, face };
  // +x of the piece, as worn: fronts +x = wearer's left, backs +x = wearer's right (as on the tee)
  const plusXIsWearer = face === 'front' ? 'left' : 'right';
  return {
    id: `${face}${S}`, name: `${Face} ${sideName}`, kind: 3, wrap, side: S, face, centre: null, edges,
    crotchSide: m > 0 ? '+x' : '-x', // where the crotch / centre seam is (the side seam is the other way)
    landmarks, levels: L, widths: g.widths,
    centreLine: [[0, L.hip - 3], [0, L.hem + 4]], // the crease line (x = 0)
    creaseLine: [[0, L.waist - P.waistband.width - 1], [0, L.hem]],
    grainline: [[0, L.hip - 4], [0, L.hem + 8]],
    placement: {
      body: `${sideName} leg ${face}, pelvis ${face} half above the crotch`, wrap,
      facing: face === 'front' ? '+z' : '-z', plusXIsWearer, up: '+y',
      crease: 'x = 0, vertical: the leg axis below the crotch (front of the knee on the front, back of the knee on the back)',
      anchors: {
        WAIST_SIDE: 'side of the waist (top of the outseam), pattern origin y = 0',
        [centre]: face === 'front' ? 'centre front at the waist' : 'centre back at the waist (raised)',
        CROTCH: 'crotch point: all four panels meet (rise seams + inseams)',
        hip: `hip line ${-L.hip} cm below the waist`, knee: L.knee === null ? 'n/a' : `knee ${-L.knee} cm below the waist`,
        hem: `leg hem ${-L.hem} cm below the waist (ankle for trousers)`,
      },
    },
  };
}

const SEAM_TYPES = {
  outseam: { label: 'A', name: 'Outseam' }, inseam: { label: 'B', name: 'Inseam' },
  riseFront: { label: 'C', name: 'Front rise' }, riseBack: { label: 'D', name: 'Back rise' },
};

/** Draft a pants / shorts size: { garment, size, units, params, pieces, seams, checks, regions, solve }. */
export function draftPants(data, sizeId) {
  const P = resolvePantsParams(data, sizeId);
  const v = solvePants(P);
  const pieces = {
    frontL: legPanel(P, v, 'front', 'L', true), frontR: legPanel(P, v, 'front', 'R', false),
    backL: legPanel(P, v, 'back', 'L', false), backR: legPanel(P, v, 'back', 'R', true),
  };
  const E = (pc, id) => pieces[pc].edges.find((e) => e.id === id);
  const seams = [];
  const seam = (type, side, a, b, notches = []) => {
    const ea = E(...a), eb = E(...b), t = SEAM_TYPES[type];
    seams.push({ id: `${type}${side}`, type, side, label: `${t.label}${side}`, name: `${t.name}${side ? ` ${side === 'L' ? 'left' : 'right'}` : ''}`,
      a: { piece: a[0], edge: a[1] }, b: { piece: b[0], edge: b[1] }, reversed: true,
      lengthA: ea.length, lengthB: eb.length, diff: eb.length - ea.length, notches });
  };
  // notch positions along an edge as drafted (native direction), by the y of the landmark
  const sAtY = (edge, y) => {
    const pts = edge.points;
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], l = dist(a, b);
      if ((a[1] - y) * (b[1] - y) <= 0 && a[1] !== b[1]) return (acc + l * (a[1] - y) / (a[1] - b[1])) / edge.length;
      acc += l;
    }
    return NaN;
  };
  for (const S of ['L', 'R']) {
    const f = `front${S}`, b = `back${S}`, fo = E(f, 'outseam'), fi = E(f, 'inseam');
    const nOut = [{ s: sAtY(fo, P.hipBelowWaist * -1), count: 1, label: 'hip' }];
    const nIn = [];
    if (P.knee !== null) {
      nOut.push({ s: sAtY(fo, pieces[f].levels.knee), count: 1, label: 'knee' });
      nIn.push({ s: sAtY(fi, pieces[f].levels.knee), count: 1, label: 'knee' });
    }
    seam('outseam', S, [f, 'outseam'], [b, 'outseam'], nOut);
    seam('inseam', S, [f, 'inseam'], [b, 'inseam'], nIn);
  }
  seam('riseFront', '', ['frontR', 'rise'], ['frontL', 'rise']);
  seam('riseBack', '', ['backL', 'rise'], ['backR', 'rise']);
  for (const sm of seams) for (const n of sm.notches) {
    addNotch(pieces[sm.a.piece], sm.a.edge, n.s, n.count, n.label);
    addNotch(pieces[sm.b.piece], sm.b.edge, 1 - n.s, n.count, n.label);
  }
  for (const pc of Object.values(pieces)) {
    addNotch(pc, 'hem', 0.5, 1, 'crease'); // the hem is centred on the crease
    // back panels: double notch on the rise at the hip line (seat), front: single
    const r = pc.edges.find((e) => e.id === 'rise');
    const sh = sAtY(r, pc.levels.hip);
    if (Number.isFinite(sh)) addNotch(pc, 'rise', sh, pc.face === 'back' ? 2 : 1, 'hip');
  }
  for (const pc of Object.values(pieces)) {
    pc.notches ??= [];
    pc.outline = outlineOf(pc);
    pc.area = polygonArea(pc.outline);
    pc.allowance = allowanceOutline(pc, P.allowance);
    for (const e of pc.edges) e.allowance = allowanceOf(e.kind, pc, P.allowance);
  }
  return {
    garment: data.id, size: sizeId, units: 'cm', params: P, pieces, seams,
    solve: { extensionScale: v.e, crotchDepth: v.cd, legLength: v.L, backCrotchDrop: v.d, backWaistRaise: v.r, sideTakeIn: v.inS },
    checks: measurePants(pieces, seams, P),
    regions: pantsRegions(pieces, P),
  };
}

/** Chart numbers measured on the drafted outlines (independent of how they were built). */
export function measurePants(pieces, seams, P) {
  const ids = PANTS_IDS;
  const width = (id, y) => { const r = sliceX(pieces[id].outline, y); return r ? r[1] - r[0] : NaN; };
  const girth = (y) => ids.reduce((a, id) => a + width(id, y), 0);
  const edge = (id, e) => pieces[id].edges.find((x) => x.id === e).length;
  const lv = pieces.frontR.levels;
  const top = ids.reduce((a, id) => a + edge(id, 'waist'), 0), gather = P.waistband.gather ?? 1;
  return {
    waist: top / gather, // the relaxed waistband (an elastic one: the casing gathered onto the elastic)
    waistCasing: top, waistGather: gather,
    hip: girth(lv.hip),
    thigh: girth(lv.thigh) / 2, // one leg (both legs drafted alike)
    knee: P.knee === null ? null : girth(lv.knee) / 2,
    legOpening: ids.reduce((a, id) => a + edge(id, 'hem'), 0) / 2,
    frontRise: edge('frontR', 'rise'), backRise: edge('backR', 'rise'),
    inseam: edge('frontR', 'inseam'), backInseam: edge('backR', 'inseam'),
    outseam: edge('frontR', 'outseam'),
    hipBelowWaist: -lv.hip, crotchDepth: -lv.crotch, kneeBelowWaist: lv.knee === null ? null : -lv.knee,
    backWaistRaise: pieces.backR.levels.centreWaist,
    widths: Object.fromEntries(['hip', 'thigh', 'knee', 'hem'].map((k) => [k, { front: lv[k] === null ? null : width('frontR', lv[k] + (k === 'hem' ? 1e-6 : 0)), back: lv[k] === null ? null : width('backR', lv[k] + (k === 'hem' ? 1e-6 : 0)) }])),
    seams: Object.fromEntries(seams.map((s) => [s.id, { a: s.lengthA, b: s.lengthB, diff: s.diff }])),
    expected: { waist: P.waist, hip: P.hip, thigh: P.thigh, knee: P.knee, legOpening: P.opening, frontRise: P.frontRise, backRise: P.backRise, inseam: P.inseam },
  };
}

/** Fit regions of a bottom and the pattern line each is measured on (pattern y, anchor waist). */
function pantsRegions(pieces, P) {
  const lv = pieces.frontR.levels, all = PANTS_IDS, leg = { L: ['frontL', 'backL'], R: ['frontR', 'backR'] };
  const out = {
    waist: { label: 'Waist', measure: 'edgeLength', edges: all.map((id) => [id, 'waist']), chart: 'waist', elastic: Boolean(P.waistband.elastic) },
    hip: { label: 'Hip', measure: 'girth', y: lv.hip, pieces: all, chart: 'hip' },
    thigh: { label: 'Thigh', measure: 'girth', y: lv.thigh, legs: leg, perSide: true, chart: 'thigh' },
    knee: { label: 'Knee', measure: 'girth', y: lv.knee, legs: leg, perSide: true, chart: 'knee' },
    legOpening: { label: 'Leg opening', measure: 'edgeLength', edges: all.map((id) => [id, 'hem']), perSide: true, chart: 'legOpening' },
    length: { label: 'Length', measure: 'edgeLength', edges: [['frontR', 'outseam']], chart: 'outseam', inseamEdge: ['frontR', 'inseam'] },
  };
  if (P.knee === null) delete out.knee;
  return out;
}
