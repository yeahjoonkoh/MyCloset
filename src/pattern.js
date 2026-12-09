// Parametric sewing-pattern drafting for the crew-neck T-shirt (PLAN.md section 16, WP19, step 1 of
// pattern-and-stitch) and the hooded full-zip jacket (type "hoodie", Round 11: the same body and
// set-in sleeves, long sleeves, the neckline split at the centres and two hood panels sewn to it).
// Pure functions, no DOM / three.js. Input: a garment JSON (public/garments/) and a
// size id. Output: four pieces (front, back, left / right sleeve; + hoodL / hoodR) in cm (x right, y up, y = 0 at the
// high point of the shoulder or the cap top, x = 0 on the centre line), each a CCW outline of named
// edges (lists of cubic Béziers + dense polylines), the seams that join them, notches and allowances.
// Front / back are full pieces (both halves, symmetric about CF / CB); a piece's +x half is the
// wearer's left on the front (seen from outside) and the wearer's right on the back. The right
// sleeve's +x half is its front; the left sleeve is its mirror.

import {
  add, mul, line, vcubic, mirrorRev, reverseCurves, sampleCurves, polyLength, cumLength,
  dist, polygonArea, bisect, sliceX,
} from './patternGeom.js';
import { makeEdge, allowanceOf, addNotch, allowanceOutline, outlineOf } from './patternParts.js';
import { draftPants, PANTS_IDS } from './patternPants.js';

export const PIECE_IDS = ['front', 'back', 'sleeveL', 'sleeveR'];
export const HOOD_IDS = ['hoodL', 'hoodR'];
export { PANTS_IDS };

/**
 * Garment type registry: type -> { family, anchor, pieces (mesh order), draft }. `shorts` is the
 * pants drafter with a short inseam. A garment without `type` is a t-shirt.
 */
export const GARMENT_TYPES = {
  tshirt: { family: 'top', anchor: 'hps', pieces: PIECE_IDS, draft: (d, s) => draftTop(d, s) },
  hoodie: { family: 'top', anchor: 'hps', pieces: [...PIECE_IDS, ...HOOD_IDS], draft: (d, s) => draftTop(d, s) },
  pants: { family: 'bottom', anchor: 'waist', pieces: PANTS_IDS, draft: (d, s) => draftPants(d, s) },
  shorts: { family: 'bottom', anchor: 'waist', pieces: PANTS_IDS, draft: (d, s) => draftPants(d, s) },
};
/** Registry entry of a garment (throws for an unknown type). */
export function garmentType(data) {
  const t = GARMENT_TYPES[data.type ?? 'tshirt'];
  if (!t) throw new Error(`${data.id}: unknown garment type "${data.type}" (known: ${Object.keys(GARMENT_TYPES).join(', ')})`);
  return t;
}
/** Pieces of a garment, in mesh order (vertexPiece indices). */
export const pieceIds = (data) => garmentType(data).pieces;
/**
 * Piece kind from a piece id: 0 torso body (front / back), 1 sleeve, 2 hood, 3 leg panel. A helper
 * only: drafted pieces carry `piece.kind`, which is what later stages read.
 */
export const pieceKind = (id) => (/^(front|back)[LR]$/.test(id) ? 3 : id.startsWith('sleeve') ? 1 : id.startsWith('hood') ? 2 : 0);
const DEG = Math.PI / 180;

/** One size's chart entry + drafting parameters (per-size maps resolved). */
export function resolveParams(data, sizeId) {
  const s = data.sizes.find((x) => x.id === sizeId);
  if (!s) throw new Error(`unknown size ${sizeId}`);
  const p = data.pattern;
  if (!p) throw new Error(`${data.id}: no "pattern" block`);
  const r = (v) => (v !== null && typeof v === 'object' ? v[sizeId] : v);
  return {
    id: sizeId, chest: s.chest, waist: s.waist, hem: s.hem, length: s.length, shoulder: s.shoulder,
    sleeve: s.sleeve, opening: s.sleeveOpening, bicep: s.bicep, neckWidth: s.neckWidth,
    dropFront: s.neckDropFront, dropBack: s.neckDropBack ?? data.defaults?.neckDropBack ?? 2,
    waistLevel: data.levels.waistBelowHps[sizeId], armholeDepth: r(p.armholeDepth),
    chestBelowArmhole: r(p.chestBelowArmhole), slopeDeg: r(p.shoulderSlopeDeg), capEase: r(p.capEase),
    neckline: p.neckline, armhole: p.armhole, cap: p.cap, notch: p.armholeNotch, allowance: p.allowance,
    hood: data.type === 'hoodie' ? { ...p.hood, height: s.hoodHeight, depth: s.hoodDepth } : null,
  };
}

/** Front or back body piece. splitNeck: the neckline is two edges (HPS -> centre, centre -> HPS), sewn to the hood. */
function bodyPiece(kind, P, splitNeck = false) {
  const [pos, neg] = kind === 'front' ? ['L', 'R'] : ['R', 'L'];
  const s = P.slopeDeg * DEG, hx = P.neckWidth / 2, sx = P.shoulder / 2;
  const HPS = [hx, 0], SP = [sx, -(sx - hx) * Math.tan(s)];
  const perp = [-Math.sin(s), -Math.cos(s)]; // perpendicular to the shoulder line, down and inward
  const cw = P.chest / 4;
  const U = [cw, -P.armholeDepth], C = [cw, -(P.armholeDepth + P.chestBelowArmhole)];
  const W = [P.waist / 4, -P.waistLevel], H = [P.hem / 4, -P.length];
  const depth = SP[1] - U[1];
  const ah = P.armhole[kind];
  const armhole = [[U, [U[0] - ah.atUnderarm * depth, U[1]], add(SP, mul(perp, ah.atShoulder * depth)), SP]];
  const side = [vcubic(H, W), vcubic(W, C), line(C, U)];
  const shoulder = [line(SP, HPS)];
  const d = kind === 'front' ? P.dropFront : P.dropBack, nk = P.neckline[kind];
  const neckHalf = [HPS, add(HPS, mul(perp, nk.atShoulder * d)), [nk.atCentre * hx, -d], [0, -d]];
  const neck = [neckHalf, ...mirrorRev([neckHalf])];
  const centre = kind === 'front' ? 'CF' : 'CB';
  const edges = [
    makeEdge('hem', 'hem', [line([-H[0], H[1]], H)], `HEM_${neg}`, `HEM_${pos}`),
    makeEdge(`side${pos}`, 'side', side, `HEM_${pos}`, `UA_${pos}`),
    makeEdge(`armhole${pos}`, 'armhole', armhole, `UA_${pos}`, `SP_${pos}`),
    makeEdge(`shoulder${pos}`, 'shoulder', shoulder, `SP_${pos}`, `HPS_${pos}`),
    ...(splitNeck ? [
      makeEdge(`neckline${pos}`, 'neckseam', [neckHalf], `HPS_${pos}`, centre),
      makeEdge(`neckline${neg}`, 'neckseam', mirrorRev([neckHalf]), centre, `HPS_${neg}`),
    ] : [makeEdge('neckline', 'neckline', neck, `HPS_${pos}`, `HPS_${neg}`)]),
    makeEdge(`shoulder${neg}`, 'shoulder', mirrorRev(shoulder), `HPS_${neg}`, `SP_${neg}`),
    makeEdge(`armhole${neg}`, 'armhole', mirrorRev(armhole), `SP_${neg}`, `UA_${neg}`),
    makeEdge(`side${neg}`, 'side', mirrorRev(side), `UA_${neg}`, `HEM_${neg}`),
  ];
  const waistS = polyLength(sampleCurves([side[0]])) / edges[1].length; // waist point along the side (from the hem)
  return {
    id: kind, name: kind === 'front' ? 'Front' : 'Back', kind: 0, wrap: { around: 'torso', side: null, face: kind }, centre, posSide: pos, edges,
    landmarks: { HPS, SP, U, C, W, H, neck: [0, -d] },
    levels: { chest: C[1], waist: W[1], hem: H[1], underarm: U[1] },
    centreLine: [[0, -d], [0, H[1]]],
    grainline: [[hx * 0.5 + (cw - hx) * 0.5, -P.armholeDepth - 7], [hx * 0.5 + (cw - hx) * 0.5, H[1] + 6]],
    waistS,
    placement: {
      body: kind === 'front' ? 'torso front' : 'torso back', facing: kind === 'front' ? '+z' : '-z',
      plusXIsWearer: pos === 'L' ? 'left' : 'right', up: '+y',
      anchors: { HPS: 'left/right high point of shoulder (neck base)', SP: 'acromion / shoulder seam point',
        UA: 'armpit', [centre]: kind === 'front' ? 'suprasternal notch (front neck)' : 'cervicale (back neck)', hem: 'hip level' },
    },
  };
}

/** Cap half from the underarm point U to the cap top, horizontal tangents at both ends. */
function capHalf(U, top, cf) {
  const w = top[0] - U[0];
  return [U, [U[0] + cf.atUnderarm * w, U[1]], [top[0] - cf.atTop * w, top[1]], top];
}

/**
 * Solve the cap height and the top-notch offset so that the front / back cap halves equal the
 * front / back armholes plus the cap ease (shared in proportion to the armhole halves).
 */
export function solveCap(P, armF, armB) {
  const B2 = P.bicep / 2, total = armF + armB + P.capEase, ratio = armF / (armF + armB);
  const lens = (ch, t) => {
    const f = polyLength(sampleCurves([capHalf([B2, -ch], [t, 0], P.cap.front)], 48));
    const b = polyLength(sampleCurves([capHalf([-B2, -ch], [t, 0], P.cap.back)], 48));
    return [f, b];
  };
  const chFor = (t) => bisect((ch) => { const [f, b] = lens(ch, t); return f + b - total; }, 0.2, P.sleeve - 2, 44);
  const t = bisect((t) => { const [f, b] = lens(chFor(t), t); return ratio - f / (f + b); }, -B2 / 2, B2 / 2, 40);
  const height = chFor(t);
  const [f, b] = lens(height, t);
  if (Math.abs(f + b - total) > 0.05) throw new Error(`size ${P.id}: no cap height reaches the armhole length (bicep too wide)`);
  return { height, topOffset: t };
}

/** Right sleeve (front half on +x); the left sleeve is its mirror. */
function sleevePiece(side, P, cap) {
  const B2 = P.bicep / 2, O2 = P.opening / 2, SL = P.sleeve, CH = cap.height;
  const Uf = [B2, -CH], Ub = [-B2, -CH], top = [cap.topOffset, 0], Cf = [O2, -SL], Cb = [-O2, -SL];
  const capF = [capHalf(Uf, top, P.cap.front)], capB = reverseCurves([capHalf(Ub, top, P.cap.back)]);
  const ua = `UA_${side}`, cuff = `CUFF_${side}`, sp = `SP_${side}`;
  let edges = [
    makeEdge('hem', 'hem', [line(Cb, Cf)], cuff, cuff),
    makeEdge('underarmFront', 'underarm', [line(Cf, Uf)], cuff, ua),
    makeEdge('capFront', 'cap', capF, ua, sp),
    makeEdge('capBack', 'cap', capB, sp, ua),
    makeEdge('underarmBack', 'underarm', [line(Ub, Cb)], ua, cuff),
  ];
  const mirror = side === 'L';
  if (mirror) edges = [edges[0], ...edges.slice(1).reverse()].map((e) => makeEdge(e.id, e.kind, mirrorRev(e.curves), e.to, e.from));
  const m = mirror ? -1 : 1;
  return {
    id: `sleeve${side}`, name: `Sleeve ${side === 'L' ? 'left' : 'right'}`, kind: 1, wrap: { around: 'arm', side, face: null }, centre: null, side, edges,
    landmarks: { top: [m * top[0], 0], Uf: [m * B2, -CH], Ub: [-m * B2, -CH] },
    levels: { bicep: -CH, hem: -SL },
    centreLine: [[0, -CH + 1.5], [0, -SL]],
    grainline: [[-m * B2 * 0.45, -CH - 3.5], [-m * B2 * 0.45, -SL + 2.5]], // on the back half, parallel to the centre line
    placement: {
      body: `${side === 'L' ? 'left' : 'right'} upper arm`, wrap: 'around the upper-arm axis, centre line on top of the arm',
      plusXIs: mirror ? 'back' : 'front', up: '+y = towards the shoulder',
      anchors: { capTop: 'shoulder seam point (acromion)', UA: 'armpit', hem: `${SL} cm down the arm from the shoulder point` },
    },
  };
}

/** Split a cubic at parameter t (de Casteljau): [left, right]. */
function splitCubic([p0, p1, p2, p3], t) {
  const l = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const a = l(p0, p1), b = l(p1, p2), c = l(p2, p3), d = l(a, b), e = l(b, c), f = l(d, e);
  return [[p0, a, d, f], [f, e, c, p3]];
}

/**
 * Right hood panel (x = backwards from the front opening, y = up from the neck seam at the front);
 * the left panel is its mirror. Edges (CCW): neckFront (front opening -> shoulder notch, sewn to the
 * front neckline half, which ends at the zip), neckBack (shoulder notch -> centre back, sewn to the
 * back neckline half), crown (centre-back hood seam, up and over to the top of the opening), opening
 * (free edge, rib-faced, down to the neck). The neck edge lengths equal the neckline halves exactly.
 */
function hoodPiece(side, P, neckFrontLen, neckBackLen) {
  const H = P.hood.height, D = P.hood.depth, rise = P.hood.backRise ?? 3;
  const total = neckFrontLen + neckBackLen;
  const neckCurve = (X) => [[0, 0], [0.45 * X, 0], [0.8 * X, 0.35 * rise], [X, rise]];
  const X = bisect((x) => polyLength(sampleCurves([neckCurve(x)], 64)) - total, 0.5 * total, total, 50);
  const nc = neckCurve(X);
  const tN = bisect((t) => polyLength(sampleCurves([splitCubic(nc, t)[0]], 64)) - neckFrontLen, 0, 1, 50);
  const [nf, nb] = splitCubic(nc, tN);
  const B0 = [X, rise], Dm = Math.max(D, X + 1.5), T = [P.hood.topSlope ?? 2, H], bulge = P.hood.crownBulge ?? 0.18;
  const crown = [
    [B0, [X + 0.5 * (Dm - X), rise + 0.12 * H], [Dm, 0.32 * H], [Dm, 0.5 * H]],
    [[Dm, 0.5 * H], [Dm, (0.72 + bulge) * H], [0.62 * Dm, H + 0.06 * H], T],
  ];
  const opening = [line(T, [0, 0])];
  const hps = `HPS_${side}`, cb = 'CB_HOOD', cf = `CF_HOOD_${side}`, top = 'HOOD_TOP';
  let edges = [
    makeEdge('neckFront', 'neckseam', [nf], cf, hps),
    makeEdge('neckBack', 'neckseam', [nb], hps, cb),
    makeEdge('crown', 'crown', crown, cb, top),
    makeEdge('opening', 'opening', opening, top, cf),
  ];
  const mirror = side === 'L';
  if (mirror) edges = edges.slice().reverse().map((e) => makeEdge(e.id, e.kind, mirrorRev(e.curves), e.to, e.from));
  const m = mirror ? -1 : 1;
  return {
    id: `hood${side}`, name: `Hood ${side === 'L' ? 'left' : 'right'}`, kind: 2, wrap: { around: 'neck', side, face: null }, centre: null, side, edges,
    landmarks: { neckNotch: [m * nf[3][0], nf[3][1]], back: [m * X, rise], top: [m * T[0], H] },
    levels: { neck: 0, top: H },
    centreLine: [[m * 0.5 * Dm, 2], [m * 0.5 * Dm, H - 4]],
    grainline: [[m * 0.45 * Dm, 4], [m * 0.45 * Dm, H - 6]],
    placement: {
      body: 'neck / upper back (hood down)', wrap: 'neck edge on the placed neckline, the panel lofted up and back',
      plusXIs: mirror ? 'front opening' : 'centre back', up: '+y = up from the neck seam',
      anchors: { neckFront: 'front neckline (to the zip)', neckBack: 'back neckline (to the centre back)', crown: 'centre-back hood seam' },
    },
  };
}

export { outlineOf };

const SEAM_TYPES = {
  shoulder: { label: 'A', name: 'Shoulder' }, side: { label: 'B', name: 'Side' },
  capFront: { label: 'C', name: 'Armhole front' }, capBack: { label: 'D', name: 'Armhole back' },
  underarm: { label: 'E', name: 'Sleeve underarm' },
  hoodNeckFront: { label: 'F', name: 'Hood to front neck' }, hoodNeckBack: { label: 'G', name: 'Hood to back neck' },
  crown: { label: 'H', name: 'Hood crown' },
};

/**
 * Draft one size of any registered type: { garment, size, units, params, pieces, seams, checks,
 * family, anchor, regions } (+ `cap` for tops).
 */
export function draftPattern(data, sizeId) {
  const t = garmentType(data);
  const d = t.draft(data, sizeId);
  d.family = t.family;
  d.anchor = t.anchor;
  return d;
}

/** Tee / hoodie: pieces, seams, notches, allowances and the constraint numbers. */
function draftTop(data, sizeId) {
  const P = resolveParams(data, sizeId);
  const hoodie = Boolean(P.hood);
  const front = bodyPiece('front', P, hoodie), back = bodyPiece('back', P, hoodie);
  const armF = front.edges.find((e) => e.id === 'armholeL').length, armB = back.edges.find((e) => e.id === 'armholeL').length;
  const cap = solveCap(P, armF, armB);
  const pieces = { front, back, sleeveL: sleevePiece('L', P, cap), sleeveR: sleevePiece('R', P, cap) };
  if (hoodie) {
    const half = (pc, sd) => pc.edges.find((e) => e.id === `neckline${sd}`).length;
    // the two neckline halves of one side are equal on the left and the right (symmetric pieces)
    pieces.hoodL = hoodPiece('L', P, half(front, 'L'), half(back, 'L'));
    pieces.hoodR = hoodPiece('R', P, half(front, 'R'), half(back, 'R'));
  }
  const E = (pc, id) => pieces[pc].edges.find((e) => e.id === id);
  const seams = [];
  const seam = (type, side, a, b, notches = [], reversed = true, hinge = false) => {
    const ea = E(...a), eb = E(...b), t = SEAM_TYPES[type];
    seams.push({ id: `${type}${side}`, type, side, label: `${t.label}${side}`, name: `${t.name}${side ? ` ${side === 'L' ? 'left' : 'right'}` : ''}`,
      a: { piece: a[0], edge: a[1] }, b: { piece: b[0], edge: b[1] }, reversed,
      lengthA: ea.length, lengthB: eb.length, diff: eb.length - ea.length, notches, ...(hinge ? { hinge } : {}) });
  };
  for (const sd of ['L', 'R']) {
    const fPos = front.posSide === sd, bPos = back.posSide === sd; // is this side the +x half of the piece?
    seam('shoulder', sd, ['front', `shoulder${sd}`], ['back', `shoulder${sd}`]);
    seam('side', sd, ['front', `side${sd}`], ['back', `side${sd}`], [{ s: fPos ? front.waistS : 1 - front.waistS, count: 1, label: 'waist' }]);
    // notch s measured from the underarm on the body armhole (U -> SP on the +x half)
    const nf = fPos ? P.notch.front : 1 - P.notch.front, nb = bPos ? P.notch.back : 1 - P.notch.back;
    seam('capFront', sd, ['front', `armhole${sd}`], [`sleeve${sd}`, 'capFront'], [{ s: nf, count: 1, label: 'front' }]);
    seam('capBack', sd, ['back', `armhole${sd}`], [`sleeve${sd}`, 'capBack'], [{ s: nb, count: 2, label: 'back' }]);
    seam('underarm', sd, [`sleeve${sd}`, 'underarmFront'], [`sleeve${sd}`, 'underarmBack']);
    if (hoodie) { // both run centre -> shoulder notch -> centre back in the same direction
      // hinge: the hood folds freely over the neck seam (no flat-rest bending across it)
      seam('hoodNeckFront', sd, ['front', `neckline${sd}`], [`hood${sd}`, 'neckFront'], [], false, true);
      seam('hoodNeckBack', sd, ['back', `neckline${sd}`], [`hood${sd}`, 'neckBack'], [], false, true);
    }
  }
  if (hoodie) seam('crown', '', ['hoodR', 'crown'], ['hoodL', 'crown']);
  for (const sm of seams) for (const n of sm.notches) {
    addNotch(pieces[sm.a.piece], sm.a.edge, n.s, n.count, n.label);
    addNotch(pieces[sm.b.piece], sm.b.edge, 1 - n.s, n.count, n.label);
  }
  for (const pc of [front, back]) { if (!hoodie) addNotch(pc, 'neckline', 0.5, 1, pc.centre); addNotch(pc, 'hem', 0.5, 1, pc.centre); }
  for (const sd of ['L', 'R']) { const sl = pieces[`sleeve${sd}`]; addNotch(sl, 'capFront', sd === 'R' ? 1 : 0, 1, 'shoulder'); }
  for (const pc of Object.values(pieces)) {
    pc.notches ??= [];
    pc.outline = outlineOf(pc);
    pc.area = polygonArea(pc.outline);
    pc.allowance = allowanceOutline(pc, P.allowance);
    for (const e of pc.edges) e.allowance = allowanceOf(e.kind, pc, P.allowance);
  }
  return { garment: data.id, size: sizeId, units: 'cm', params: P, cap: { ...cap, ease: P.capEase }, pieces, seams, checks: measure(pieces, seams, P), regions: topRegions(pieces, hoodie) };
}

/**
 * Fit regions of a top and the pattern line each is measured on (pattern y, cm; anchor HPS).
 * measure: 'girth' = sum of the pieces' widths at y; 'edgeLength' = the edge's length (per edge;
 * `perSide` = one per arm); 'width' = distance between two landmarks; 'length' = vertical distance.
 */
function topRegions(pieces, hoodie) {
  const f = pieces.front;
  const girth = (label, y, chart) => ({ label, measure: 'girth', y, pieces: ['front', 'back'], chart });
  return {
    chest: girth('Chest', f.levels.chest, 'chest'),
    waist: girth('Waist', f.levels.waist, 'waist'),
    hem: { label: hoodie ? 'Waistband' : 'Hem', measure: 'edgeLength', edges: [['front', 'hem'], ['back', 'hem']], chart: 'hem' },
    shoulders: { label: 'Shoulders', measure: 'width', piece: 'back', from: 'SP_L', to: 'SP_R', chart: 'shoulder' },
    sleeves: { label: hoodie ? 'Cuffs' : 'Sleeves', measure: 'edgeLength', edges: [['sleeveL', 'hem'], ['sleeveR', 'hem']], perSide: true, chart: 'sleeveOpening' },
    length: { label: 'Length', measure: 'length', piece: 'back', from: 0, to: f.levels.hem, chart: 'length' },
  };
}

/** Constraint numbers measured on the drafted geometry (independent of how it was built). */
export function measure(pieces, seams, P) {
  const width = (pc, y) => { const r = sliceX(pieces[pc].outline, y); return r ? r[1] - r[0] : NaN; };
  const at = (y) => width('front', y) + width('back', y);
  const f = pieces.front, sl = pieces.sleeveR;
  const capLen = sl.edges.filter((e) => e.kind === 'cap').reduce((a, e) => a + e.length, 0);
  const armLen = ['front', 'back'].reduce((a, pc) => a + pieces[pc].edges.find((e) => e.id === 'armholeR').length, 0);
  const hemW = (pc) => { const e = pieces[pc].edges.find((x) => x.id === 'hem'); return dist(e.points[0], e.points.at(-1)); };
  return {
    chest: at(f.levels.chest), waist: at(f.levels.waist), hem: at(f.levels.hem + 1e-6),
    hemEdges: hemW('front') + hemW('back'),
    length: -f.levels.hem, shoulder: 2 * f.landmarks.SP[0],
    sleeve: -sl.levels.hem, opening: hemW('sleeveR'), bicep: 2 * sl.landmarks.Uf[0],
    capHeight: -sl.levels.bicep, armhole: armLen, cap: capLen, capEase: capLen - armLen,
    seams: Object.fromEntries(seams.map((s) => [s.id, { a: s.lengthA, b: s.lengthB, diff: s.diff }])),
    expected: { chest: P.chest, waist: P.waist, hem: P.hem, length: P.length, shoulder: P.shoulder, sleeve: P.sleeve, opening: P.opening, bicep: P.bicep, capEase: P.capEase },
  };
}

/** Every size, drafted (for graded nests and tests). */
export const draftAll = (data) => data.sizes.map((s) => draftPattern(data, s.id));

export { cumLength };
