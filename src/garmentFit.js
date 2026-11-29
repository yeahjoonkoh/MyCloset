// Pure garment-fit math (PLAN.md section 15, WP17). No three.js, so node tests can import it.
// - Convex hull ("tape outline") of a cross-section, its perimeter, its polar radii about an axis.
// - Polar cloth curves: perimeter, and the 1-D solve that makes a curve's perimeter equal the
//   garment circumference (offsetting a convex outline by d adds 2*pi*d).
// - Size chart lookups, ease -> verdict / continuous fit index, size recommendation.

const TAU = 2 * Math.PI;

/** Convex hull of 2-D points [[x, z], ...] (Andrew's monotone chain), counter-clockwise, no repeat. */
export function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Perimeter of a closed polygon [[x, z], ...]. */
export function polygonPerimeter(poly) {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    s += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return s;
}

/**
 * Perimeter of the outward offset of a convex polygon by d >= 0, built explicitly (edges moved
 * out by d, corners filled with arcs sampled at `arc` segments). Equals perimeter + 2*pi*d; used by
 * the tests to check that identity, and documents why a garment ease e maps to an offset e / 2pi.
 */
export function offsetPolygonPerimeter(poly, d, arc = 64) {
  const n = poly.length;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i + n - 1) % n], cur = poly[i], next = poly[(i + 1) % n];
    const nIn = edgeNormal(prev, cur), nOut = edgeNormal(cur, next);
    let a0 = Math.atan2(nIn[1], nIn[0]);
    let a1 = Math.atan2(nOut[1], nOut[0]);
    while (a1 < a0) a1 += TAU;
    for (let k = 0; k <= arc; k++) {
      const a = a0 + ((a1 - a0) * k) / arc;
      pts.push([cur[0] + d * Math.cos(a), cur[1] + d * Math.sin(a)]);
    }
  }
  return polygonPerimeter(pts);
}

/** Outward unit normal of edge a -> b of a counter-clockwise polygon. */
function edgeNormal(a, b) {
  const ex = b[0] - a[0], ez = b[1] - a[1];
  const l = Math.hypot(ex, ez) || 1;
  return [ez / l, -ex / l];
}

/**
 * Radii of a convex polygon along `n` rays from (cx, cz). Ray j has angle theta_j = 2*pi*j/n,
 * direction (sin theta, cos theta) in (x, z), i.e. theta 0 = +z (front), pi/2 = +x (body left).
 * The polygon must contain the centre; returns null otherwise.
 */
export function polarRadii(hull, cx, cz, n, out = new Float64Array(n)) {
  const m = hull.length;
  if (m < 3) return null;
  for (let j = 0; j < n; j++) {
    const th = (TAU * j) / n;
    const dx = Math.sin(th), dz = Math.cos(th);
    let best = -1;
    for (let i = 0; i < m; i++) {
      const a = hull[i], b = hull[(i + 1) % m];
      const ax = a[0] - cx, az = a[1] - cz;
      const ex = b[0] - a[0], ez = b[1] - a[1];
      const den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-14) continue;
      const t = (ax * ez - az * ex) / den;   // distance along the ray
      const u = (ax * dz - az * dx) / den;   // position along the edge
      if (t > 0 && u >= -1e-9 && u <= 1 + 1e-9 && t > best) best = t;
    }
    if (best <= 0) return null;
    out[j] = best;
  }
  return out;
}

/** Perimeter of a closed polar curve r_j at angles 2*pi*j/n about any centre. */
export function polarPerimeter(r, n = r.length) {
  let s = 0;
  const c = Math.cos(TAU / n);
  for (let j = 0; j < n; j++) {
    const a = r[j], b = r[(j + 1) % n];
    s += Math.sqrt(Math.max(0, a * a + b * b - 2 * a * b * c));
  }
  return s;
}

/** Smooth maximum of a and b with blend width k (k = 0 -> max). */
export function smax(a, b, k) {
  if (k <= 0) return Math.max(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + (h * h * k) / 4;
}

/**
 * Cloth curve of one cross-section. `floor` = body outline + minimum clearance (the cloth never
 * goes inside it); `prev` = the cloth curve of the band above (hanging straight down from it), or
 * null; `w` = per-angle weights for a non-uniform offset (sleeves: more below than on top), or null.
 * Returns { r, lambda, strain }: the cloth perimeter equals `target` whenever target >= the floor's
 * perimeter (the garment is looser than the body); otherwise the cloth sits on the floor and
 * `strain` = floor perimeter - target > 0 (the garment is stretched).
 *   with prev: r_j = smax(floor_j, prev_j + lambda, k)
 *   without:   r_j = floor_j + lambda * w_j           (lambda >= 0)
 */
export function solveCloth(floor, target, { prev = null, w = null, k = 0, out = null } = {}) {
  const n = floor.length;
  const r = out ?? new Float64Array(n);
  const pFloor = polarPerimeter(floor, n);
  const shape = (lam) => {
    for (let j = 0; j < n; j++) r[j] = prev ? smax(floor[j], prev[j] + lam, k) : floor[j] + lam * (w ? w[j] : 1);
    return polarPerimeter(r, n);
  };
  if (!(target > pFloor)) {
    for (let j = 0; j < n; j++) r[j] = floor[j];
    return { r, lambda: 0, strain: pFloor - target };
  }
  // Bracket: perimeter is increasing in lambda.
  let lo = prev ? -1 : 0, hi = (target - pFloor) / TAU * 2 + 1e-6;
  while (shape(hi) < target) hi *= 2;
  if (prev) while (shape(lo) > target) lo *= 2;
  for (let it = 0; it < 40; it++) {
    const mid = 0.5 * (lo + hi);
    if (shape(mid) < target) lo = mid; else hi = mid;
  }
  shape(hi);
  return { r, lambda: hi, strain: 0 };
}

/** Arc length of a polyline [[a, b], ...] (any 2-D or 3-D coordinates). */
export function pathLength(points) {
  let s = 0;
  for (let i = 1; i < points.length; i++) {
    let d = 0;
    for (let k = 0; k < points[i].length; k++) d += (points[i][k] - points[i - 1][k]) ** 2;
    s += Math.sqrt(d);
  }
  return s;
}

/**
 * Walk a profile [[y, z], ...] (ordered from the start point downwards) and return the y where the
 * accumulated path length reaches L (linear inside the segment), or null if the profile is shorter.
 */
export function yAtPathLength(profile, L) {
  let s = 0;
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1], b = profile[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (s + d >= L) return a[0] + ((L - s) / (d || 1)) * (b[0] - a[0]);
    s += d;
  }
  return null;
}

/** Path length from the start of a profile [[y, z], ...] down to height y (clamped to the profile). */
export function pathLengthToY(profile, y) {
  let s = 0;
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1], b = profile[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (b[0] <= y) return s + d * ((a[0] - y) / ((a[0] - b[0]) || 1));
    s += d;
  }
  return s;
}

/** Finished-garment measurements of one size (cm), with grading fallbacks for optional fields. */
export function sizeSpec(garment, size) {
  const s = garment.sizes.find((x) => x.id === size);
  if (!s) throw new Error(`${garment.id}: unknown size ${size}`);
  return { ...garment.defaults, ...s };
}

export const VERDICTS = ['too tight', 'snug', 'regular', 'loose', 'oversized'];
export const LENGTH_VERDICTS = ['too short', 'short', 'regular', 'long', 'too long'];

/**
 * Verdict index 0..4 for an ease (cm) and a region's thresholds { snug, regular, loose, oversized }
 * (lower bounds in cm of each class; below `snug` = too tight). For girths `snug` is usually
 * -stretch (the fabric can stretch that far before it reads as too tight).
 */
export function verdictIndex(ease, t) {
  if (ease < t.snug) return 0;
  if (ease < t.regular) return 1;
  if (ease < t.loose) return 2;
  if (ease < t.oversized) return 3;
  return 4;
}

/**
 * Continuous fit index for the colour map: -2 (too tight) .. 0 (middle of regular) .. +2
 * (oversized), piecewise linear between the class boundaries, clamped to [-2.5, 2.5].
 */
export function fitIndex(ease, t) {
  const mid = 0.5 * (t.regular + t.loose);
  const knots = [[t.snug - (t.regular - t.snug), -2], [t.snug, -1.5], [t.regular, -0.5], [mid, 0], [t.loose, 0.5], [t.oversized, 1.5], [t.oversized + (t.oversized - t.loose), 2]];
  if (ease <= knots[0][0]) return Math.max(-2.5, -2 - (knots[0][0] - ease) / Math.max(1, t.regular - t.snug));
  for (let i = 1; i < knots.length; i++) {
    const [x1, y1] = knots[i];
    const [x0, y0] = knots[i - 1];
    if (ease <= x1) return y0 + ((ease - x0) / ((x1 - x0) || 1)) * (y1 - y0);
  }
  const [xl] = knots[knots.length - 1];
  return Math.min(2.5, 2 + (ease - xl) / Math.max(1, t.oversized - t.loose));
}

/** Thresholds for a region, with the girth `snug` bound from the fabric stretch if not given. */
export function regionThresholds(garment, region, garmentCm) {
  const t = { ...garment.fit.regions[region] };
  if (t.snug === undefined) t.snug = -(garment.fabric?.stretch ?? 0) * garmentCm;
  return t;
}

/**
 * Per-region ease (cm) and verdicts for one size. `body` = { chest, waist, hem, shoulder,
 * sleeve, lengthIdeal } in cm (hem = body girth at the hem line, sleeve = arm girth at the sleeve
 * end, lengthIdeal = garment body length that would put the hem at the garment's ideal height);
 * `spec` = sizeSpec(). Returns { region: { ease, verdict, index, garment, body } }.
 */
export function regionFit(garment, spec, body) {
  const pairs = {
    chest: [spec.chest, body.chest],
    waist: [spec.waist, body.waist],
    hem: [spec.hem, body.hem],
    shoulders: [spec.shoulder, body.shoulder],
    sleeves: [spec.sleeveOpening, body.sleeve],
    length: [spec.length, body.lengthIdeal],
  };
  const out = {};
  for (const [region, [g, b]] of Object.entries(pairs)) {
    if (!Number.isFinite(g) || !Number.isFinite(b)) continue;
    const ease = g - b;
    const t = regionThresholds(garment, region, g);
    const index = verdictIndex(ease, t);
    out[region] = { ease, index, verdict: (region === 'length' ? LENGTH_VERDICTS : VERDICTS)[index], garment: g, body: b, fit: fitIndex(ease, t) };
  }
  return out;
}

/**
 * Recommended size (garment.fit.recommend): the smallest size whose eases all meet the minimums
 * { region: minEaseCm } (e.g. chest >= 4, shoulders >= -2); if none does, the largest size.
 * `fits` = { sizeId: regionFit(...) } in size order. Returns { size, reason, limiting }.
 */
export function recommendSize(garment, fits) {
  const rule = garment.fit.recommend.minEase;
  const ids = garment.sizes.map((s) => s.id);
  const failing = (f) => Object.entries(rule).filter(([r, min]) => f[r] && f[r].ease < min).map(([r, min]) => ({ region: r, ease: f[r].ease, min }));
  for (let i = 0; i < ids.length; i++) {
    const f = fits[ids[i]];
    if (!f || failing(f).length) continue;
    const c = f.chest;
    let reason = `smallest size with ${rule.chest} cm+ chest ease (chest ${signed(c.ease)} cm, shoulders ${signed(f.shoulders?.ease ?? 0)} cm, length ${f.length?.verdict ?? 'n/a'})`;
    const prev = i > 0 ? failing(fits[ids[i - 1]]) : [];
    if (prev.length) {
      const w = prev.sort((a, b) => (a.ease - a.min) - (b.ease - b.min))[0];
      reason = `${ids[i - 1]} would be ${describe(w)}; ${reason}`;
    }
    return { size: ids[i], reason, limiting: prev.map((p) => p.region) };
  }
  const last = ids[ids.length - 1];
  const w = failing(fits[last]).sort((a, b) => (a.ease - a.min) - (b.ease - b.min))[0];
  return { size: last, reason: `even ${last} is ${w ? describe(w) : 'tight'}`, limiting: w ? [w.region] : [] };
}

const signed = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;
function describe(w) {
  if (w.region === 'length') return `too short (${signed(w.ease)} cm)`;
  if (w.region === 'shoulders') return `narrow at the shoulders (${signed(w.ease)} cm)`;
  const name = { chest: 'chest', waist: 'waist', hem: 'hem', sleeves: 'sleeves' }[w.region] ?? w.region;
  return `tight at the ${name} (${signed(w.ease)} cm ease, needs ${signed(w.min)})`;
}

export { signed as formatSigned };
