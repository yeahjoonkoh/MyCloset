// Triangulation of the drafted pattern pieces for cloth simulation (WP19, consumed by step 2).
// Per piece: boundary resampled per edge at uniform arc length (paired seam edges get the SAME
// segment count, so their vertices correspond one-to-one by normalised arc length), interior points
// on a hex grid aligned to the centre line (deterministic tiny jitter), relaxed by a few Laplacian
// passes, Delaunay (delaunay.js), triangles outside the sewn outline dropped. Rest positions are the
// 2D pattern coordinates in cm.

import { draftPattern, pieceIds } from './pattern.js';
import { delaunay } from './delaunay.js';
import { resample, pointInPolygon, polyDist } from './patternGeom.js';

export const MESH_DEFAULTS = { h: 1.0, interiorGap: 0.72, relax: 4 };

/** Integer hash -> [-0.5, 0.5) (deterministic jitter, avoids exact cocircular grid points). */
function jitter(i, j, k) {
  let x = Math.imul(i * 73856093 ^ j * 19349663 ^ k * 83492791, 0x9e3779b1);
  x ^= x >>> 15; x = Math.imul(x, 0x85ebca6b); x ^= x >>> 13;
  return ((x >>> 0) / 4294967296) - 0.5;
}

/** Segment count of every edge ("piece.edge" -> n); seam partners share theirs. */
export function edgeCounts(pattern, h) {
  const counts = {};
  for (const pc of Object.values(pattern.pieces)) for (const e of pc.edges) counts[`${pc.id}.${e.id}`] = Math.max(1, Math.round(e.length / h));
  for (const s of pattern.seams) {
    const n = Math.max(2, Math.round(Math.max(s.lengthA, s.lengthB) / h));
    counts[`${s.a.piece}.${s.a.edge}`] = n;
    counts[`${s.b.piece}.${s.b.edge}`] = n;
  }
  return counts;
}

const keep = (p, poly, gap) => pointInPolygon(p, poly) && polyDist(p, poly) >= gap;

/**
 * Triangles of the points inside the outline. Points >= nb are interior, so a triangle using one is
 * inside (every boundary segment is a triangulation edge, checked by meshStats); only triangles of
 * three boundary points need the centroid test.
 */
function insideTriangles(pts, poly, nb) {
  const tri = delaunay(pts.map((p) => p[0]), pts.map((p) => p[1]));
  const out = [];
  for (let t = 0; t < tri.length; t += 3) {
    const [a, b, c] = [pts[tri[t]], pts[tri[t + 1]], pts[tri[t + 2]]];
    if (tri[t] >= nb || tri[t + 1] >= nb || tri[t + 2] >= nb) { out.push(tri[t], tri[t + 1], tri[t + 2]); continue; }
    if (pointInPolygon([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3], poly)) out.push(tri[t], tri[t + 1], tri[t + 2]);
  }
  return out;
}

/** Mesh one piece. */
export function meshPiece(piece, counts, opt = {}) {
  const { h, interiorGap, relax } = { ...MESH_DEFAULTS, ...opt };
  const boundary = [], edges = {};
  for (const e of piece.edges) {
    const n = counts[`${piece.id}.${e.id}`];
    const pts = resample(e.points, n);
    const start = boundary.length;
    boundary.push(...pts.slice(0, -1));
    edges[e.id] = Array.from({ length: n + 1 }, (_, k) => start + k);
  }
  const nb = boundary.length;
  for (const ids of Object.values(edges)) if (ids.at(-1) === nb) ids[ids.length - 1] = 0; // closes the loop
  // interior hex grid
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of boundary) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const dy = h * Math.sqrt(3) / 2, inner = [];
  for (let j = Math.floor(y0 / dy); j * dy <= y1; j++) {
    const off = (j & 1) ? h / 2 : 0;
    for (let i = Math.floor((x0 - off) / h); i * h + off <= x1; i++) {
      const p = [i * h + off + 0.03 * h * jitter(i, j, 1), j * dy + 0.03 * h * jitter(i, j, 2)];
      if (keep(p, boundary, interiorGap * h)) inner.push(p);
    }
  }
  let pts = [...boundary, ...inner];
  const near = pts.map((p, i) => i >= nb && polyDist(p, boundary) < 3 * h); // only these can reach the boundary band
  for (let it = 0; it < relax; it++) {
    const tri = insideTriangles(pts, boundary, nb);
    const sum = pts.map(() => [0, 0, 0]);
    for (let t = 0; t < tri.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = tri[t + k], b = tri[t + (k + 1) % 3];
        sum[a][0] += pts[b][0]; sum[a][1] += pts[b][1]; sum[a][2]++;
        sum[b][0] += pts[a][0]; sum[b][1] += pts[a][1]; sum[b][2]++;
      }
    }
    pts = pts.map((p, i) => {
      if (i < nb || !sum[i][2]) return p;
      const q = [p[0] + 0.6 * (sum[i][0] / sum[i][2] - p[0]), p[1] + 0.6 * (sum[i][1] / sum[i][2] - p[1])];
      return !near[i] || keep(q, boundary, 0.45 * h) ? q : p;
    });
  }
  const triangles = Int32Array.from(insideTriangles(pts, boundary, nb));
  const vertices = Float64Array.from(pts.flat());
  return { id: piece.id, vertices, triangles, boundaryCount: nb, edges, stats: meshStats(vertices, triangles, nb, edges) };
}

/** Quality numbers: counts, min / mean angle, edge lengths, boundary segments present. */
export function meshStats(v, tri, nb, edges) {
  let minAngle = 180, sumAngle = 0, minLen = Infinity, maxLen = 0, sumLen = 0, nLen = 0, minArea = Infinity, area = 0;
  const have = new Set();
  const P = (i) => [v[2 * i], v[2 * i + 1]];
  for (let t = 0; t < tri.length; t += 3) {
    const q = [P(tri[t]), P(tri[t + 1]), P(tri[t + 2])];
    const a2 = ((q[1][0] - q[0][0]) * (q[2][1] - q[0][1]) - (q[1][1] - q[0][1]) * (q[2][0] - q[0][0])) / 2;
    minArea = Math.min(minArea, a2); area += a2;
    for (let k = 0; k < 3; k++) {
      const A = q[k], B = q[(k + 1) % 3], C = q[(k + 2) % 3];
      const ab = [B[0] - A[0], B[1] - A[1]], ac = [C[0] - A[0], C[1] - A[1]];
      const ang = Math.acos(Math.max(-1, Math.min(1, (ab[0] * ac[0] + ab[1] * ac[1]) / (Math.hypot(...ab) * Math.hypot(...ac))))) * 180 / Math.PI;
      minAngle = Math.min(minAngle, ang); sumAngle += ang;
      const l = Math.hypot(...ab);
      minLen = Math.min(minLen, l); maxLen = Math.max(maxLen, l); sumLen += l; nLen++;
      const i = tri[t + k], j = tri[t + (k + 1) % 3];
      have.add(i < j ? `${i},${j}` : `${j},${i}`);
    }
  }
  let missing = 0;
  for (const ids of Object.values(edges)) for (let k = 1; k < ids.length; k++) { const i = ids[k - 1], j = ids[k]; if (!have.has(i < j ? `${i},${j}` : `${j},${i}`)) missing++; }
  return { vertices: v.length / 2, triangles: tri.length / 3, boundary: nb, minAngle, meanAngle: sumAngle / (tri.length || 1), minEdge: minLen, maxEdge: maxLen, meanEdge: sumLen / (nLen || 1), minArea, area, missingBoundary: missing };
}

/**
 * The whole garment for step 2: drafted pieces + one mesh per piece + global vertex numbering +
 * seams as vertex index pairs. `opt.h` = target element edge length in cm (1.0 default, 2.0 coarse).
 */
export function buildGarmentPattern(data, sizeId, opt = {}) {
  const pattern = draftPattern(data, sizeId);
  const h = opt.h ?? data.pattern?.mesh?.target ?? MESH_DEFAULTS.h;
  const counts = edgeCounts(pattern, h);
  const PIECE_IDS = pieceIds(data);
  const pieces = {}, offsets = {};
  let total = 0;
  for (const id of PIECE_IDS) {
    pieces[id] = meshPiece(pattern.pieces[id], counts, { ...opt, h });
    offsets[id] = total;
    total += pieces[id].vertices.length / 2;
  }
  const vertices = new Float64Array(2 * total), piece = new Int32Array(total), tris = [];
  for (const [k, id] of PIECE_IDS.entries()) {
    const m = pieces[id], o = offsets[id];
    vertices.set(m.vertices, 2 * o);
    piece.fill(k, o, o + m.vertices.length / 2);
    for (const i of m.triangles) tris.push(i + o);
  }
  const seams = pattern.seams.map((s) => {
    const ia = pieces[s.a.piece].edges[s.a.edge], ib = pieces[s.b.piece].edges[s.b.edge];
    const n = ia.length - 1;
    const pairs = ia.map((va, k) => [va + offsets[s.a.piece], ib[s.reversed ? n - k : k] + offsets[s.b.piece]]);
    return { id: s.id, label: s.label, name: s.name, a: s.a, b: s.b, reversed: s.reversed, hinge: Boolean(s.hinge), segments: n, lengthA: s.lengthA, lengthB: s.lengthB, pairs };
  });
  return {
    garment: data.id, size: sizeId, units: 'cm', h, pattern,
    mesh: {
      pieces, offsets, pieceOrder: PIECE_IDS, vertexCount: total, vertices, vertexPiece: piece,
      vertexKind: Uint8Array.from(piece, (k) => pattern.pieces[PIECE_IDS[k]].kind), // 0 torso body, 1 sleeve, 2 hood, 3 leg panel
      triangles: Int32Array.from(tris), seams,
    },
    placement: Object.fromEntries(PIECE_IDS.map((id) => [id, pattern.pieces[id].placement])),
  };
}
