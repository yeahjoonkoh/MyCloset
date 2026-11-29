// Solver + estimator check: node test/solver.test.mjs  (exit code 1 on failure)
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const { prepareBody, solveBody } = await import(pathToFileURL(root + '/src/solver.js').href);
const { estimate } = await import(pathToFileURL(root + '/src/estimator.js').href);
const bodies = JSON.parse(readFileSync(root + '/public/mannequin/bodies.json'));
const est = JSON.parse(readFileSync(root + '/public/mannequin/estimator.json'));
const r2 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
let fails = 0;
for (const sex of ['female', 'male']) {
  const body = bodies.bodies[sex];
  const model = prepareBody(body);
  const sl = Object.fromEntries(body.sliders.map((s) => [s.id, s]));
  const cases = [];
  const d = est.defaults[sex];
  const [wlo, whi] = est.inputRange[sex].weightKg;
  for (const [h, w] of [[d.heightCm, d.weightKg], [sl.height.min, wlo], [sl.height.max, whi], [d.heightCm, wlo + 5], [d.heightCm, whi - 20], [d.heightCm + 10, d.weightKg]]) {
    cases.push({ name: `est h${h} w${w}`, h, v: estimate(est, sex, body, h, w).values });
  }
  cases.push({ name: 'basis', h: sl.height.default, v: model.basis });
  cases.push({ name: 'manual waist+10', h: d.heightCm, v: { ...estimate(est, sex, body, d.heightCm, d.weightKg).values, waist: estimate(est, sex, body, d.heightCm, d.weightKg).values.waist + 10 } });
  cases.push({ name: 'big waist small hips (infeasible)', h: d.heightCm, v: { ...model.basis, waist: sl.waist.max, hips: sl.hips.min } });
  for (const c of cases) {
    const r = solveBody(model, c.h, c.v);
    const maxRes = Math.max(...Object.values(r.residual).map(Math.abs));
    const ok = r.clamped.length ? true : maxRes < 0.1;
    if (!ok) fails++;
    console.log(`${sex} | ${c.name.padEnd(34)} s=${r.scale.toFixed(4)} stature=${r.stature.toFixed(3)} (H=${c.h}) maxRes=${maxRes.toFixed(4)} clamped=[${r.clamped}] ${ok ? 'OK' : 'FAIL'}`);
    console.log('    w', JSON.stringify(r2(r.weights)));
  }
}
// Genericity: an extra (synthetic) measurement appended after the existing ones, as WP8 does with
// headWidth, must solve without code changes (no hard-coded 8 / 16).
{
  const body = structuredClone(bodies.bodies.female);
  const ids = body.sliders.filter((s) => s.kind === 'morph').map((s) => s.id);
  if (!ids.includes('testWidth')) {
    body.sliders.push({ id: 'testWidth', label: 'Test', unit: 'cm', min: 13, default: 15, max: 17, kind: 'morph', morphMin: 'testWidth_min', morphMax: 'testWidth_max' });
    const E = body.build.keyEffectCm;
    for (const row of Object.values(E)) row.testWidth = 0;
    E.testWidth_min = Object.fromEntries([...ids, 'height'].map((id) => [id, 0]));
    E.testWidth_max = { ...E.testWidth_min };
    E.testWidth_min.testWidth = -2; E.testWidth_max.testWidth = 2; E.testWidth_max.chest = 0.3;
  }
  const model = prepareBody(body);
  const v = { ...estimate(est, 'female', body, 170, 80).values, testWidth: 16.2 };
  const r = solveBody(model, 170, v);
  const maxRes = Math.max(...Object.values(r.residual).map(Math.abs));
  const ok = model.ids.length === ids.length + 1 && maxRes < 0.1 && Object.keys(r.influences).length === 2 * model.ids.length;
  if (!ok) fails++;
  console.log(`generic | ${model.ids.length} measurements, maxRes=${maxRes.toFixed(4)} ${ok ? 'OK' : 'FAIL'}`);
}
// WP12: per-sex slider lists and the breast / chest solve semantics (bodies.json solve.ignoreEffects).
{
  const ok = (cond, msg) => { if (!cond) fails++; console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`); };
  const fem = bodies.bodies.female, mal = bodies.bodies.male;
  const fm = prepareBody(fem), mm = prepareBody(mal);
  ok(fm.ids.length === mm.ids.length + 1 && fm.ids.includes('breast') && !mm.ids.includes('breast'),
    `female ${fm.ids.length} measurements (breast), male ${mm.ids.length}`);
  ok(mm.derived.length === 0 && fm.derived.some((d) => d.id === 'bust'), 'derived Bust read-out only for the female body');
  const brk = fm.ids.indexOf('breast');
  for (const [h, w] of [[163, 68], [150, 45], [160, 95], [163, 120], [175, 60]]) {
    const v = estimate(est, 'female', fem, h, w).values;
    const r0 = solveBody(fm, h, v);
    // 1. Breasts alone: every other key weight unchanged, every other residual unchanged.
    for (const db of [-4, 6]) {
      const vb = { ...v, breast: Math.min(28, Math.max(8, v.breast + db)) };
      const r1 = solveBody(fm, h, vb);
      const dw = Math.max(...fm.ids.filter((id) => id !== 'breast').map((id) => Math.abs(r1.weights[id] - r0.weights[id])));
      const dres = Math.max(...fm.ids.filter((id) => id !== 'breast').map((id) => Math.abs(r1.residual[id] - r0.residual[id])));
      ok(dw < 1e-6 && dres < 1e-6 && Math.abs(r1.residual.breast) < 1e-6,
        `${h}/${w} breast ${v.breast.toFixed(1)}->${vb.breast.toFixed(1)}: other weights max change ${dw.toExponential(1)}, other residuals ${dres.toExponential(1)}; Bust ${r0.derived.bust.toFixed(1)}->${r1.derived.bust.toFixed(1)}`);
    }
    // 2. Chest alone: the breast measurement stays at its slider value and the breast weights do not move.
    const vc = { ...v, chest: Math.min(125, v.chest + 8) };
    const r2 = solveBody(fm, h, vc);
    // (the breast weight itself may move a little: chest_max changes stature slightly, so the root
    // scale and the scale-1 target breast / s change; the measurement stays exact)
    ok(Math.abs(r2.predicted.breast - v.breast) < 1e-6 && Math.abs(r2.residual.chest) < 1e-6,
      `${h}/${w} chest ${v.chest.toFixed(2)}->${vc.chest.toFixed(2)}: breast ${r2.predicted.breast.toFixed(6)} (slider ${v.breast.toFixed(6)}), breast weight ${r0.weights.breast.toFixed(4)}->${r2.weights.breast.toFixed(4)} (scale ${r0.scale.toFixed(4)}->${r2.scale.toFixed(4)})`);
    // 3. Bust = chest predicted with every effect (the breast keys included).
    const k = fm.keys[brk];
    const wb = r0.weights.breast;
    const col = fm.fullEffect[wb < 0 ? k.min : k.max];
    ok(Math.abs(r0.derived.bust - (r0.predicted.chest + r0.scale * col.chest * Math.abs(wb))) < 1e-6,
      `${h}/${w} Bust ${r0.derived.bust.toFixed(2)} = chest ${r0.predicted.chest.toFixed(2)} + breast-key effect ${(r0.scale * col.chest * Math.abs(wb)).toFixed(2)}`);
  }
  // 4. Estimator: heuristic breast model, and the estimated Chest is the predicted bust minus the breasts' share.
  const m = est.models.female.breast;
  ok(m?.heuristic === true && !est.models.male.breast, 'estimator: female breast model is heuristic, male has none');
  const { values, raw } = estimate(est, 'female', fem, 160, 95);
  const bust = est.models.female.chest.coef.reduce((a, c, i) => a + c * [1, 160, 95][i], 0);
  ok(Math.abs(values.chest + (values.breast - m.basis) - bust) < 1e-9 && raw.breast > m.basis,
    `estimator 160/95: predicted bust ${bust.toFixed(1)} = Chest ${values.chest.toFixed(1)} + breast share ${(values.breast - m.basis).toFixed(1)}`);
}
console.log(fails ? `FAILURES: ${fails}` : "ALL PASS");
process.exitCode = fails ? 1 : 0;
