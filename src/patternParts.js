// Building blocks shared by the garment drafters (pattern.js: tee / hoodie, patternPants.js: pants /
// shorts): named edges, notches, allowance outlines. Pure, cm, y up.

import { sampleCurves, polyLength, pointAt, offsetPolyline, lineIntersect, dist, outward, removeLoops } from './patternGeom.js';

/** A named edge: cubic Béziers + their dense polyline, from / to landmark names. */
export function makeEdge(id, kind, curves, from, to) {
  const points = sampleCurves(curves);
  return { id, kind, curves, points, length: polyLength(points), from, to };
}

/**
 * Allowance (cm) of an edge kind on a piece (piece.kind: 0 body, 1 sleeve, 2 hood, 3 leg panel).
 * Missing entries for the newer kinds fall back to the seam allowance / the hem allowance.
 */
export function allowanceOf(kind, piece, A) {
  if (kind === 'neckline' || kind === 'opening') return A.neckline;
  if (kind === 'hem') return piece.kind === 1 ? A.sleeveHem : piece.kind === 3 ? (A.legHem ?? A.hem) : A.hem;
  if (kind === 'waist') return A.waist ?? A.seam;
  return A.seam;
}

/** Notches as { edge, s (0..1 along the edge), count } plus point / outward normal. */
export function addNotch(piece, edgeId, s, count, label) {
  const e = piece.edges.find((x) => x.id === edgeId);
  const { p, tan } = pointAt(e.points, s);
  (piece.notches ??= []).push({ edge: edgeId, s, count, label, at: p, normal: outward(tan) });
}

/** Seam allowance outline: each edge offset outward by its allowance, corners mitred. */
export function allowanceOutline(piece, A) {
  const offs = piece.edges.map((e) => offsetPolyline(e.points, allowanceOf(e.kind, piece, A)));
  const out = [];
  for (let i = 0; i < offs.length; i++) {
    const cur = offs[i], nxt = offs[(i + 1) % offs.length];
    out.push(...cur.slice(1, -1));
    const corner = piece.edges[i].points.at(-1);
    const x = lineIntersect(cur.at(-2), cur.at(-1), nxt[0], nxt[1]);
    if (x && dist(x, corner) < 6) out.push(x); else out.push(cur.at(-1), nxt[0]);
  }
  return removeLoops(out);
}

/** Closed sewn outline (dense) of a piece. */
export const outlineOf = (piece) => piece.edges.flatMap((e) => e.points.slice(0, -1));
