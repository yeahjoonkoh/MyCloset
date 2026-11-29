// 2D geometry helpers for the sewing-pattern generator (WP19). Pure functions, points are [x, y]
// in cm (x right, y up). Curves are cubic Béziers [p0, p1, p2, p3]; straight lines are cubics with
// their control points at the thirds, so every edge is a list of cubics (exact SVG "C" output).

export const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
export const mul = (a, k) => [a[0] * k, a[1] * k];
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
export const norm = (a) => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };
export const cross = (a, b) => a[0] * b[1] - a[1] * b[0];

/** Point on a cubic at t. */
export function cubicAt([p0, p1, p2, p3], t) {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]];
}

/** A straight segment as a cubic. */
export const line = (a, b) => [a, lerp(a, b, 1 / 3), lerp(a, b, 2 / 3), b];

/** Cubic from a to b with vertical tangents at both ends (x as a smooth step of y). */
export const vcubic = (a, b) => [a, [a[0], a[1] + (b[1] - a[1]) / 3], [b[0], b[1] - (b[1] - a[1]) / 3], b];

const mirrorPt = (p) => [-p[0], p[1]];
/** Mirror curves about x = 0 and reverse their direction (keeps a CCW outline CCW). */
export const mirrorRev = (curves) => curves.slice().reverse().map((c) => c.slice().reverse().map(mirrorPt));
/** Reverse a curve list. */
export const reverseCurves = (curves) => curves.slice().reverse().map((c) => c.slice().reverse());

/** Dense polyline of a curve list (`per` samples per cubic, endpoints shared). */
export function sampleCurves(curves, per = 96) {
  const pts = [curves[0][0]];
  for (const c of curves) for (let i = 1; i <= per; i++) pts.push(cubicAt(c, i / per));
  return pts;
}

/** Cumulative arc length of a polyline. */
export function cumLength(pts) {
  const out = [0];
  for (let i = 1; i < pts.length; i++) out.push(out[i - 1] + dist(pts[i - 1], pts[i]));
  return out;
}
export const polyLength = (pts) => cumLength(pts).at(-1);

/** Point and unit tangent at normalised arc length s (0..1). */
export function pointAt(pts, s, cum = cumLength(pts)) {
  const L = cum.at(-1), target = Math.min(Math.max(s, 0), 1) * L;
  let i = 1;
  while (i < pts.length - 1 && cum[i] < target) i++;
  const seg = cum[i] - cum[i - 1] || 1;
  const t = Math.min(Math.max((target - cum[i - 1]) / seg, 0), 1);
  return { p: lerp(pts[i - 1], pts[i], t), tan: norm(sub(pts[i], pts[i - 1])) };
}

/** n + 1 points at uniform arc length (endpoints exact). */
export function resample(pts, n) {
  const cum = cumLength(pts);
  const out = [];
  for (let k = 0; k <= n; k++) out.push(k === 0 ? pts[0] : k === n ? pts.at(-1) : pointAt(pts, k / n, cum).p);
  return out;
}

/** Outward normal of a CCW outline at a direction (right-hand side). */
export const outward = (tan) => [tan[1], -tan[0]];

/** Offset a polyline to its right (outward for CCW) by d; vertex normals averaged. */
export function offsetPolyline(pts, d) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    out.push(add(pts[i], mul(outward(norm(sub(b, a))), d)));
  }
  return out;
}

/** Intersection of the infinite lines a1-a2 and b1-b2 (null if near parallel). */
export function lineIntersect(a1, a2, b1, b2) {
  const r = sub(a2, a1), s = sub(b2, b1), den = cross(r, s);
  if (Math.abs(den) < 1e-9 * Math.hypot(...r) * Math.hypot(...s)) return null;
  const t = cross(sub(b1, a1), s) / den;
  return add(a1, mul(r, t));
}

/** Signed area (CCW positive). */
export function polygonArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  return a / 2;
}

/** Point in polygon (even-odd). */
export function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from p to segment a-b. */
export function segDist(p, a, b) {
  const ab = sub(b, a), l2 = ab[0] * ab[0] + ab[1] * ab[1];
  const t = l2 ? Math.min(Math.max(((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / l2, 0), 1) : 0;
  return dist(p, add(a, mul(ab, t)));
}

/** Distance from p to a closed polygon's boundary. */
export function polyDist(p, poly) {
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, segDist(p, poly[j], poly[i]));
  return d;
}

/** Proper intersection of segments p1-p2 and q1-q2 (shared endpoints do not count). */
export function segmentsCross(p1, p2, q1, q2) {
  const o = (a, b, c) => cross(sub(b, a), sub(c, a));
  const d1 = o(q1, q2, p1), d2 = o(q1, q2, p2), d3 = o(p1, p2, q1), d4 = o(p1, p2, q2);
  return ((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12)) && ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12));
}

/** True if a closed polyline crosses itself (O(n^2), fine for pattern outlines). */
export function selfIntersects(poly) {
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a1 = poly[i], a2 = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(a1, a2, poly[j], poly[(j + 1) % n])) return true;
    }
  }
  return false;
}

/**
 * Remove small loops from a closed offset polyline (an offset of a tight concave bend crosses
 * itself): each crossing between nearby segments is replaced by the crossing point.
 */
export function removeLoops(poly, maxSpan = 60) {
  let pts = poly.slice();
  for (let guard = 0; guard < 50; guard++) {
    const n = pts.length;
    let hit = null;
    for (let i = 0; i < n && !hit; i++) {
      for (let k = 2; k <= Math.min(maxSpan, n - 2) && !hit; k++) {
        const j = (i + k) % n;
        if (segmentsCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) hit = [i, k];
      }
    }
    if (!hit) return pts;
    const [i, k] = hit, j = (i + k) % n;
    const x = lineIntersect(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n]);
    const keep = [];
    for (let m = 0; m < n; m++) { const off = (m - i + n) % n; if (off >= 1 && off <= k) continue; keep.push(pts[m]); if (m === i) keep.push(x); }
    pts = keep;
  }
  return pts;
}

/** Turning angle (deg) at each interior vertex of a polyline; used to detect kinks. */
export function maxTurnDeg(pts) {
  let m = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = norm(sub(pts[i], pts[i - 1])), b = norm(sub(pts[i + 1], pts[i]));
    m = Math.max(m, Math.abs(Math.atan2(cross(a, b), a[0] * b[0] + a[1] * b[1])) * 180 / Math.PI);
  }
  return m;
}

/** Horizontal extent of a polygon at height y: [minX, maxX] over all crossings (null if none). */
export function sliceX(poly, y) {
  const xs = [];
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xa, ya] = poly[j], [xb, yb] = poly[i];
    if ((ya > y) !== (yb > y)) xs.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
  }
  return xs.length ? [Math.min(...xs), Math.max(...xs)] : null;
}

/** Bounding box of point lists. */
export function bbox(...lists) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of lists) for (const [x, y] of l) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

/** Bisection for an increasing function f on [lo, hi] (f(lo) <= 0 <= f(hi)). */
export function bisect(f, lo, hi, iters = 60) {
  for (let i = 0; i < iters; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}
