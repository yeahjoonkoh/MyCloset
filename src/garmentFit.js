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
  if (isBottom(garment)) return recommendBottom(garment, fits);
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

// ---- Lower-body garments (pattern family 'bottom': pants, shorts; WP26b) ----

/** Garment types that are worn on the lower body (mirrors pattern.js GARMENT_TYPES[type].family). */
export const BOTTOM_TYPES = ['pants', 'shorts'];
export const isBottom = (garment) => BOTTOM_TYPES.includes(garment?.type);

/** Fit regions of a bottom, in readout order. */
export const BOTTOM_REGIONS = ['waist', 'hip', 'thigh', 'knee', 'legOpening', 'length'];

/**
 * An elastic waistband: relaxed band g, body waist b where the band sits, stretch limit s (fraction).
 * It fits while g <= b <= g (1 + s): it grips without pinching. As eases (cm, g - b):
 *   too tight  b > g (1 + s)             (ease < -s g)
 *   snug       stretched more than 75 % of the limit
 *   regular    stretched 2 % of g or more
 *   loose      between 2 % stretched and 4 % larger than the body (barely grips, held by friction)
 *   oversized  more than 4 % larger than the body: nothing holds it up, it slides to the hips
 */
export function elasticThresholds(g, s) {
  return { snug: -s * g, regular: -0.75 * s * g, loose: -0.02 * g, oversized: 0.04 * g };
}

/**
 * The elastic waistband of a bottom: garment.fit.elasticWaist = { stretchLimit } (fraction the band
 * may be stretched on the body and still read as a fit), else, for a pattern with an elastic
 * waistband (pattern.waistband.elastic), a 30 % limit; null for a fixed waistband.
 */
export function elasticWaist(garment) {
  if (garment.fit?.elasticWaist) return { stretchLimit: 0.3, ...garment.fit.elasticWaist };
  return garment.pattern?.waistband?.elastic ? { stretchLimit: 0.3 } : null;
}

/** Thresholds of a bottom's region (the elastic waist from its stretch limit, else as regionThresholds). */
export function bottomThresholds(garment, region, g) {
  const ew = region === 'waist' ? elasticWaist(garment) : null;
  if (ew) return elasticThresholds(g, ew.stretchLimit);
  return regionThresholds(garment, region, g);
}

/**
 * Per-region ease of a bottom for one size. spec = sizeSpec(); body (cm) = { waist (girth where the
 * waistband sits), hip, thigh, knee (girth at the garment's knee line), legOpening (what the hem has to
 * pass / sit round), inseamIdeal (the inseam that puts the hem at the garment's ideal height) }.
 * Returns { region: { ease, index, verdict, garment, body, fit, extra? } } (as regionFit); the waist's
 * extra = { stretch (fraction the band is stretched on the body), limit }.
 */
export function regionFitBottom(garment, spec, body) {
  const pairs = {
    waist: [spec.waist, body.waist], hip: [spec.hip, body.hip], thigh: [spec.thigh, body.thigh],
    knee: [spec.knee, body.knee], legOpening: [spec.legOpening, body.legOpening], length: [spec.inseam, body.inseamIdeal],
  };
  const out = {};
  for (const [region, [g, b]] of Object.entries(pairs)) {
    if (!Number.isFinite(g) || !Number.isFinite(b) || !garment.fit.regions[region]) continue;
    const ease = g - b;
    const t = bottomThresholds(garment, region, g);
    const index = verdictIndex(ease, t);
    const f = { ease, index, verdict: (region === 'length' ? LENGTH_VERDICTS : VERDICTS)[index], garment: g, body: b, fit: fitIndex(ease, t) };
    const ew = region === 'waist' ? elasticWaist(garment) : null;
    if (ew) f.extra = { stretch: b / g - 1, limit: ew.stretchLimit };
    out[region] = f;
  }
  return out;
}

/**
 * Size recommendation for a bottom (garment.fit.recommend.minEase for the girths; an elastic waist by
 * its stretch range instead of its minEase entry; the length's minEase entry is not a rule, the
 * length only chooses between the two smallest qualifying sizes):
 *  1. qualifying sizes: every girth region with a minimum (hip, thigh, knee, leg opening) has at least
 *     that ease, and the elastic waist fits (relaxed band <= body waist <= relaxed x (1 + limit), 1 %
 *     tolerance below; a non-elastic waist: ease >= its minimum);
 *  2. the smallest of those, unless the next one up also qualifies, is not oversized at the hip and
 *     its length verdict is closer to regular (e.g. 'short' -> 'regular'): then that one (the length
 *     chooses only between these two; one size grades the inseam by ~1 cm, the hip by ~6 cm);
 *  3. no size qualifies: the nearest size (the least centimetres short of the rules in total; a tie
 *     goes to the larger), with the reason saying what is wrong with it.
 * Returns { size, reason, limiting } as recommendSize.
 */
export function recommendBottom(garment, fits) {
  const rule = garment.fit.recommend.minEase ?? {};
  const ids = garment.sizes.map((s) => s.id);
  const short = (f) => {
    const out = [];
    for (const [r, min] of Object.entries(rule)) {
      if (r === 'length' || !f[r]) continue;
      if (r === 'waist' && f.waist.extra) continue;
      if (f[r].ease < min) out.push({ region: r, ease: f[r].ease, min, by: min - f[r].ease });
    }
    const w = f.waist;
    if (w?.extra) {
      const { stretch, limit } = w.extra;
      if (stretch > limit) out.push({ region: 'waist', ease: w.ease, by: w.body - w.garment * (1 + limit), tight: true });
      else if (stretch < -0.01) out.push({ region: 'waist', ease: w.ease, by: w.garment - w.body, loose: true });
    }
    return out;
  };
  const q = ids.filter((id) => fits[id] && !short(fits[id]).length);
  if (q.length) {
    let pick = q[0];
    const i0 = ids.indexOf(pick), next = ids[i0 + 1];
    const off = (id) => Math.abs((fits[id].length?.index ?? 2) - 2); // length classes away from regular
    if (next && q.includes(next) && fits[next].hip?.verdict !== 'oversized' && fits[pick].length && off(next) < off(pick)) pick = next;
    const f = fits[pick];
    const w = f.waist?.extra ? `waistband stretched ${Math.round(100 * f.waist.extra.stretch)} %` : `waist ${signed(f.waist?.ease ?? 0)} cm`;
    let reason = `${pick === q[0] ? 'smallest size' : 'next size up, for the length'} with room at the hip (${signed(f.hip?.ease ?? 0)} cm) and thigh (${signed(f.thigh?.ease ?? 0)} cm), ${w}, length ${f.length?.verdict ?? 'n/a'}`;
    const below = ids[ids.indexOf(pick) - 1];
    if (pick !== q[0]) reason = `${q[0]} would be ${f.length && fits[q[0]].length ? `${fits[q[0]].length.verdict} (${signed(fits[q[0]].length.ease)} cm)` : 'shorter'}; ${reason}`;
    else if (below && fits[below]) {
      const s = short(fits[below]).sort((a, b) => b.by - a.by)[0];
      if (s) reason = `${below} would be ${describeBottom(s)}; ${reason}`;
    }
    return { size: pick, reason, limiting: below && fits[below] ? short(fits[below]).map((s) => s.region) : [] };
  }
  // nobody's size: the nearest
  let best = null;
  for (const id of ids) {
    if (!fits[id]) continue;
    const s = short(fits[id]);
    const score = s.reduce((a, x) => a + x.by, 0);
    if (!best || score <= best.score) best = { id, s, score };
  }
  const worst = best.s.sort((a, b) => b.by - a.by);
  return { size: best.id, reason: `even ${best.id} is ${worst.slice(0, 2).map(describeBottom).join(' and ')} (no size of this chart fits: ${best.id} is the nearest)`, limiting: worst.map((x) => x.region) };
}

const BOTTOM_NAMES = { hip: 'hip', thigh: 'thigh', knee: 'knee', legOpening: 'leg opening', waist: 'waist' };
function describeBottom(w) {
  if (w.region === 'waist' && w.tight) return `tight at the waist (the waistband would have to stretch ${w.by.toFixed(1)} cm past its limit)`;
  if (w.region === 'waist' && w.loose) return `loose at the waist (the waistband ${w.by.toFixed(1)} cm larger than your waist would slide down)`;
  return `tight at the ${BOTTOM_NAMES[w.region] ?? w.region} (${signed(w.ease)} cm ease, needs ${signed(w.min)})`;
}
