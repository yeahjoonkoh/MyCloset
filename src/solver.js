// Measurement-true coupled solve (PLAN.md sections 4 and 8). Pure functions, no three.js, so it
// can be tested with plain node.
//
// Model at root scale 1:  m_i = basis_i + sum_j E[key_j(sign w_j)][i] * |w_j|
//   E = bodies.<sex>.build.keyEffectCm (cm change of measurement i at key weight 1).
// Final measurement = s * m_i, final stature = s * (baseStature + sum_j E[key_j]["height"] * |w_j|).

export const MAX_WEIGHT = 1.25;

/**
 * Build the solver's view of one body from bodies.json.
 * Leg-length keys move the whole upper body past the fixed landmark heights, so their
 * circumference/width rows in keyEffectCm are measuring artefacts (see blender/README.md,
 * "Cross-talk"). Only their own legLength and stature ("height") entries are kept.
 */
export function prepareBody(body) {
  const morphSliders = body.sliders.filter((s) => s.kind === 'morph');
  const ids = morphSliders.map((s) => s.id);
  const effect = {};
  for (const [key, row] of Object.entries(body.build?.keyEffectCm ?? {})) {
    const own = key.replace(/_(min|max)$/, '');
    const clean = {};
    for (const [mid, cm] of Object.entries(row)) {
      clean[mid] = own === 'legLength' && mid !== 'legLength' && mid !== 'height' ? 0 : cm;
    }
    effect[key] = clean;
  }
  // Fallback when the matrix is missing: diagonal from the slider ranges and legStatureDeltaCm.
  for (const s of morphSliders) {
    for (const end of ['min', 'max']) {
      const key = end === 'min' ? s.morphMin : s.morphMax;
      if (effect[key]) continue;
      const row = Object.fromEntries(ids.map((id) => [id, 0]));
      row[s.id] = end === 'min' ? s.min - s.default : s.max - s.default;
      row.height = s.id === 'legLength' ? body.legStatureDeltaCm?.[end] ?? 0 : 0;
      effect[key] = row;
    }
  }
  for (const s of morphSliders) {
    const leg = body.legStatureDeltaCm;
    if (s.id === 'legLength' && leg) {
      // Prefer the matrix's height row; fall back to legStatureDeltaCm if it is absent or zero.
      if (!effect[s.morphMin].height) effect[s.morphMin].height = leg.min;
      if (!effect[s.morphMax].height) effect[s.morphMax].height = leg.max;
    }
  }
  // WP12: `solve.ignoreEffects` { measurementId: [keys] } -> those entries are 0 in the matrix the
  // solve uses (e.g. the breast keys' effect on the female chest / ribcage measurement). `effect`
  // keeps every entry for the derived read-outs (`derived`, e.g. the full bust).
  const solveEffect = {};
  for (const [key, row] of Object.entries(effect)) solveEffect[key] = { ...row };
  for (const [mid, keys] of Object.entries(body.solve?.ignoreEffects ?? {})) {
    for (const key of keys) if (solveEffect[key]) solveEffect[key][mid] = 0;
  }
  return {
    ids,
    keys: morphSliders.map((s) => ({ id: s.id, min: s.morphMin, max: s.morphMax })),
    basis: Object.fromEntries(morphSliders.map((s) => [s.id, s.default])),
    baseStature: body.baseStatureCm,
    effect: solveEffect,
    // Per-measurement weight cap (`solve.maxWeight`), default MAX_WEIGHT.
    maxWeight: ids.map((id) => body.solve?.maxWeight?.[id] ?? MAX_WEIGHT),
    fullEffect: effect,
    derived: (body.derived ?? []).filter((d) => ids.includes(d.of)),
  };
}

/** Solve A x = b in place by Gaussian elimination with partial pivoting. Returns x or null. */
export function gaussSolve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r][n];
    for (let k = r + 1; k < n; k++) sum -= M[r][k] * x[k];
    x[r] = sum / M[r][r];
  }
  return x;
}

const columnKey = (k, sign) => (sign < 0 ? k.min : k.max);

/**
 * Measurements (scale 1) and stature delta produced by signed weights w. `effect` defaults to the
 * solve matrix; pass model.fullEffect for the derived read-outs (every key effect counted).
 */
export function predict(model, w, effect = model.effect) {
  const m = { ...model.basis };
  let statureDelta = 0;
  model.keys.forEach((k, j) => {
    if (w[j] === 0) return;
    const col = effect[columnKey(k, Math.sign(w[j]))];
    const a = Math.abs(w[j]);
    for (const id of model.ids) m[id] += (col[id] ?? 0) * a;
    statureDelta += (col.height ?? 0) * a;
  });
  return { m, stature: model.baseStature + statureDelta };
}

/**
 * Signed morph weights so that the scale-1 measurements equal `t` (id -> cm).
 * Picks the _min/_max column per sign, solves the N×N system, repeats until the signs are stable
 * (<= 8 rounds). Weights beyond +-MAX_WEIGHT are clamped and held fixed while the rest are re-solved.
 */
export function solveWeights(model, t) {
  const n = model.ids.length;
  const d = model.ids.map((id) => t[id] - model.basis[id]);
  let sign = d.map((x) => (x < 0 ? -1 : 1));
  const fixed = new Array(n).fill(null); // clamped signed weights
  const cap = model.maxWeight ?? new Array(n).fill(MAX_WEIGHT);
  let w = new Array(n).fill(0);
  let rounds = 0;
  for (let outer = 0; outer <= n; outer++) {
    for (rounds = 1; rounds <= 8; rounds++) {
      const free = [...Array(n).keys()].filter((j) => fixed[j] === null);
      const cols = model.keys.map((k, j) => model.effect[columnKey(k, sign[j])]);
      const b = [];
      model.ids.forEach((id, i) => {
        let rhs = d[i];
        model.keys.forEach((_, j) => {
          if (fixed[j] !== null) rhs -= (cols[j][id] ?? 0) * Math.abs(fixed[j]);
        });
        b.push(rhs);
      });
      // Rows: all measurements whose own key is free (square system); clamped keys drop their row.
      const rowIdx = free;
      const Asq = rowIdx.map((i) => free.map((j) => cols[j][model.ids[i]] ?? 0));
      const bsq = rowIdx.map((i) => b[i]);
      const u = free.length ? gaussSolve(Asq, bsq) : [];
      if (!u) break;
      w = fixed.map((f) => f ?? 0);
      let flipped = false;
      free.forEach((j, q) => {
        if (u[q] < -1e-9) { sign[j] = -sign[j]; flipped = true; }
        w[j] = sign[j] * Math.abs(u[q]);
      });
      if (!flipped) break;
    }
    // Clamp the worst offender (if any) and re-solve the rest with it fixed.
    let worst = -1;
    w.forEach((x, j) => {
      if (fixed[j] === null && Math.abs(x) > cap[j] && (worst < 0 || Math.abs(x) - cap[j] > Math.abs(w[worst]) - cap[worst])) worst = j;
    });
    if (worst < 0) break;
    fixed[worst] = Math.sign(w[worst]) * cap[worst];
    sign[worst] = Math.sign(w[worst]);
  }
  w = w.map((x, j) => Math.max(-cap[j], Math.min(cap[j], x)));
  const clamped = model.ids.filter((_, j) => fixed[j] !== null);
  return { w, clamped, rounds };
}

/**
 * Full solve: root scale s and signed weights so that final stature = heightCm and final
 * measurements = values (id -> cm, at final scale). Fixed-point on s (targets are v / s).
 */
export function solveBody(model, heightCm, values) {
  let s = heightCm / model.baseStature;
  let sol;
  // The map s -> H / stature(s) contracts by roughly legLength / stature (~0.5) per step, so more
  // than the 6 steps of PLAN section 4 are needed for < 0.01 cm; each step is one tiny solve.
  for (let it = 0; it < 60; it++) {
    const t = Object.fromEntries(model.ids.map((id) => [id, values[id] / s]));
    sol = solveWeights(model, t);
    const sNext = heightCm / predict(model, sol.w).stature;
    const done = Math.abs(sNext - s) < 1e-9;
    s = sNext;
    if (done) break;
  }
  // Re-solve once at the converged scale so weights and s are consistent.
  sol = solveWeights(model, Object.fromEntries(model.ids.map((id) => [id, values[id] / s])));
  const { m, stature } = predict(model, sol.w);
  const residual = Object.fromEntries(model.ids.map((id) => [id, s * m[id] - values[id]]));
  const influences = {};
  model.keys.forEach((k, j) => {
    influences[k.min] = sol.w[j] < 0 ? -sol.w[j] : 0;
    influences[k.max] = sol.w[j] > 0 ? sol.w[j] : 0;
  });
  // Derived read-outs (WP12, e.g. Bust): the measurement `of` predicted with every key effect.
  const full = model.derived.length ? predict(model, sol.w, model.fullEffect ?? model.effect).m : null;
  const derived = Object.fromEntries(model.derived.map((d) => [d.id, s * full[d.of]]));
  return {
    scale: s,
    derived,
    weights: Object.fromEntries(model.ids.map((id, j) => [id, sol.w[j]])),
    influences,
    predicted: Object.fromEntries(model.ids.map((id) => [id, s * m[id]])),
    stature: s * stature,
    residual,
    clamped: sol.clamped,
  };
}
