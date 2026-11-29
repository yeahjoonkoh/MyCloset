// Linear estimator from estimator.json (PLAN.md section 5): prediction_cm = dot(coef, features).
// Pure functions, no DOM / three.js.

export const bmiOf = (heightCm, weightKg) => weightKg / (heightCm / 100) ** 2;

function featureValue(name, heightCm, weightKg) {
  switch (name) {
    case '1': return 1;
    case 'heightCm': return heightCm;
    case 'weightKg': return weightKg;
    case 'bmi': return bmiOf(heightCm, weightKg);
    default: throw new Error(`estimator.json: unknown feature "${name}"`);
  }
}

/**
 * Predict every morph slider of `body` for this sex / height / weight.
 * @returns {{ values: Record<string, number>, raw: Record<string, number> }}
 *   raw = model output, values = raw clamped to the slider range. Models flagged "heuristic"
 *   (rule of thumb, not fitted) are evaluated the same way.
 */
export function estimate(est, sex, body, heightCm, weightKg) {
  const models = est.models[sex];
  const x = est.features.map((f) => featureValue(f, heightCm, weightKg));
  const values = {};
  const raw = {};
  for (const s of body.sliders) {
    if (s.kind !== 'morph') continue;
    const m = models?.[s.id];
    const pred = m ? m.coef.reduce((sum, c, i) => sum + c * x[i], 0) : s.default;
    raw[s.id] = pred;
    values[s.id] = Math.min(s.max, Math.max(s.min, pred));
  }
  // Heuristic models (WP12 breast) may take their share out of another estimate: the estimated
  // Chest (ribcage) slider is the predicted bust minus the breasts' share beyond their basis.
  for (const s of body.sliders) {
    const m = models?.[s.id];
    const target = m?.subtractFrom && body.sliders.find((t) => t.id === m.subtractFrom);
    if (!target || values[s.id] === undefined || raw[target.id] === undefined) continue;
    raw[target.id] -= values[s.id] - (m.basis ?? s.default);
    values[target.id] = Math.min(target.max, Math.max(target.min, raw[target.id]));
  }
  return { values, raw };
}
