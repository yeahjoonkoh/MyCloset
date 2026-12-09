// Fit readout and size recommendation of a bottom (WP26b): node test/pants-fit.test.mjs  (exit code 1 on failure)
//   1. elastic waist verdicts at the edges of the stretch range (garmentFit.js elasticThresholds / regionFitBottom)
//   2. recommendBottom on made-up fits: qualifying sizes, the length tie-break, a body outside the chart
//   3. body measurements (garmentMesh.js bottomFitSizes) and the recommendation on female 165/58, male
//      178/75, female 170/80, male 185/95 (and 163/100, 185/125, outside the chart) for pants-straight and
//      shorts-jersey: every number finite, girths in a human range, the recommended size meets its rule
//   4. cart items (cart.js buildItemGarment) for the trousers and the shorts in cart.json
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const F = await mod('garmentFit.js');
const { prepareShape, prepareBodyFit, bottomFitSizes } = await mod('garmentMesh.js');
const { buildItemGarment } = await mod('cart.js');
const { draftPattern } = await mod('pattern.js');
const { bodyLoader } = await import(pathToFileURL(`${root}/test/lib/body.mjs`).href);

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };
const load = (f) => JSON.parse(readFileSync(`${root}/public/garments/${f}`));
const pants = load('pants-straight.json'), shorts = load('shorts-jersey.json');

// ---------------------------------------------------------------------------------------------
// 1. elastic waist
{
  const ew = F.elasticWaist(pants);
  check(ew && ew.stretchLimit === 0.3, `pants: elastic waistband, stretch limit ${ew?.stretchLimit}`);
  check(F.elasticWaist(shorts)?.stretchLimit === 0.3, 'shorts: elastic waistband, stretch limit 0.3');
  check(F.isBottom(pants) && F.isBottom(shorts) && !F.isBottom(load('tshirt.json')) && !F.isBottom(load('si-hooded-full-zip.json')), 'isBottom: pants / shorts yes, tee / hoodie no');
  const spec = F.sizeSpec(pants, 'M'); // waist 76 relaxed
  const v = (bodyWaist) => F.regionFitBottom(pants, spec, { waist: bodyWaist }).waist;
  const cases = [
    [76 * 1.3, 'snug', 'exactly at the stretch limit: snug (a fit)'],
    [76 * 1.3 + 0.1, 'too tight', 'just past the limit: too tight'],
    [76 * 1.15, 'regular', '15 % stretch: regular'],
    [76 * 1.25, 'snug', '25 % stretch (> 75 % of the limit): snug'],
    [76, 'loose', 'band = body waist (no grip): loose'],
    [76 * 1.025, 'regular', '2.5 % stretch: regular'],
    [76 / 1.05, 'oversized', 'band 5 % larger than the body: oversized (slides down)'],
  ];
  for (const [b, want, msg] of cases) { const f = v(b); check(f.verdict === want, `waist ${b.toFixed(1)} on a 76 band: ${f.verdict} (${msg}); stretch ${(100 * f.extra.stretch).toFixed(1)} %`); }
  const fixed = structuredClone(pants); fixed.pattern.waistband.elastic = false; delete fixed.fit.elasticWaist;
  const fw = F.regionFitBottom(fixed, spec, { waist: 95 }).waist; // the JSON's cm classes: -19 < snug -16
  check(F.elasticWaist(fixed) === null && fw.verdict === 'too tight' && !fw.extra, `fixed waistband: the JSON thresholds (-19 cm -> ${fw.verdict}), no stretch`);
  const len = F.regionFitBottom(pants, spec, { inseamIdeal: 78 - 7.5 }).length;
  check(len.verdict === 'too long' && F.regionFitBottom(pants, spec, { inseamIdeal: 78 + 2.5 }).length.verdict === 'short', 'length verdicts: +7.5 cm too long, -2.5 cm short');
  const opt = F.regionFitBottom(shorts, F.sizeSpec(shorts, 'M'), { waist: 80, hip: 100, thigh: 60, knee: 40, legOpening: 50, inseamIdeal: 18 });
  check(!('knee' in opt) && Object.keys(opt).join() === 'waist,hip,thigh,legOpening,length', `shorts: no knee region (${Object.keys(opt).join(', ')})`);
}

// ---------------------------------------------------------------------------------------------
// 2. recommendBottom on made-up fits
{
  const mk = (garment, eases) => Object.fromEntries(garment.sizes.map((s, i) => {
    const spec = F.sizeSpec(garment, s.id), e = eases(i, spec);
    return [s.id, F.regionFitBottom(garment, spec, { waist: e.waist, hip: spec.hip - e.hip, thigh: spec.thigh - e.thigh, knee: spec.knee - 5, legOpening: spec.legOpening - 3, inseamIdeal: spec.inseam - e.len })];
  }));
  // body: hip 100, thigh 58, waist 82; length short on every size, XS..XXL
  let fits = mk(pants, (i, s) => ({ waist: 82, hip: s.hip - 100, thigh: s.thigh - 58, len: -3.2 + 0 * i }));
  let r = F.recommendSize(pants, fits);
  check(r.size === 'M' && /S would be tight at the hip/.test(r.reason), `hip 100 / waist 82: M (${r.reason})`);
  // the next size up improves the length class (short -> regular): taken
  fits = mk(pants, (i, s) => ({ waist: 82, hip: s.hip - 100, thigh: s.thigh - 58, len: s.inseam - 80.5 }));
  r = F.recommendSize(pants, fits);
  check(r.size === 'L' && /next size up, for the length/.test(r.reason), `same body, ideal inseam 80.5: M short -> L (${r.size}: ${r.reason})`);
  // the waist decides the upper end: a band larger than the body does not qualify
  fits = mk(pants, (i, s) => ({ waist: 70, hip: s.hip - 92, thigh: s.thigh - 50, len: 0 }));
  r = F.recommendSize(pants, fits);
  check(r.size === 'S' && fits.S.waist.verdict !== 'too tight', `hip 92 / waist 70: S (${r.reason})`);
  // nobody's size: the nearest, an honest reason, no crash
  fits = mk(pants, (i, s) => ({ waist: 130, hip: s.hip - 128, thigh: s.thigh - 76, len: 0 }));
  r = F.recommendSize(pants, fits);
  check(r.size === 'XXL' && /^even XXL is tight/.test(r.reason) && r.limiting.includes('hip') && r.limiting.includes('waist'), `outside the chart: ${r.size} (${r.reason})`);
  fits = mk(pants, (i, s) => ({ waist: 50, hip: s.hip - 80, thigh: s.thigh - 40, len: 0 }));
  r = F.recommendSize(pants, fits);
  check(r.size === 'XS' && /loose at the waist/.test(r.reason), `smaller than the chart: ${r.size} (${r.reason})`);
}

// ---------------------------------------------------------------------------------------------
// 3. real bodies
{
  const L = await bodyLoader(root);
  const EXPECT = { // recommendation on the morphed bodies (pants, shorts); see the report in PLAN.md (WP26b)
    'female 165/58': ['M', 'M'], 'male 178/75': ['M', 'M'], 'female 170/80': ['XL', 'XL'], 'male 185/95': ['XL', 'L'],
    'female 163/100': ['XXL', 'XXL'], 'male 185/125': ['XXL', 'XXL'],
  };
  const OUTSIDE = new Set(['female 163/100', 'male 185/125']);
  for (const [sex, h, w] of [['female', 165, 58], ['male', 178, 75], ['female', 170, 80], ['male', 185, 95], ['female', 163, 100], ['male', 185, 125]]) {
    const label = `${sex} ${h}/${w}`;
    const b = await L.body(sex, h, w);
    const S = prepareShape(b), Fb = prepareBodyFit(S, b);
    [pants, shorts].forEach((g, gi) => {
      const fits = bottomFitSizes(S, Fb, { garment: g, rest: b.rest, heads: b.heads, scale: b.scale });
      const regions = Object.fromEntries(Object.entries(fits).map(([k, v]) => [k, v.regions]));
      const r = F.recommendSize(g, regions);
      const B = fits.M.body, f = fits[r.size].regions;
      const finite = Object.values(fits).every((x) => Object.values(x.regions).every((q) => Number.isFinite(q.ease) && Number.isFinite(q.fit)));
      const human = B.waist > 55 && B.waist < 140 && B.hip > 80 && B.hip < 140 && B.thigh > 40 && B.thigh < 85 && B.legOpening > 22 && B.legOpening < 70 && (g.type === 'shorts' || (B.knee > 28 && B.knee < 55));
      check(finite && human, `${label} ${g.id}: body waist@band ${B.waist.toFixed(1)} (natural ${B.waistNatural.toFixed(1)}), hip ${B.hip.toFixed(1)}, thigh ${B.thigh.toFixed(1)}, knee ${Number.isFinite(B.knee) ? B.knee.toFixed(1) : '-'}, leg opening ${B.legOpening.toFixed(1)} (${B.legOpeningRef}), inseam ${B.inseamBody.toFixed(1)}`);
      check(r.size === EXPECT[label][gi], `${label} ${g.id}: recommended ${r.size} (expected ${EXPECT[label][gi]}): ${r.reason}`);
      if (OUTSIDE.has(label)) check(/^even XXL/.test(r.reason), `${label} ${g.id}: outside the chart, said so`);
      else {
        const min = g.fit.recommend.minEase;
        const ok = ['hip', 'thigh', 'knee', 'legOpening'].every((k) => !f[k] || min[k] === undefined || f[k].ease >= min[k]) && f.waist.extra.stretch >= -0.01 && f.waist.extra.stretch <= f.waist.extra.limit;
        check(ok, `${label} ${g.id} ${r.size}: ${Object.entries(f).map(([k, v]) => `${k} ${F.formatSigned(v.ease)} ${v.verdict}`).join(', ')}`);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// 4. cart items
{
  const cart = load('cart.json');
  for (const [id, base, type] of [['straight-trousers-navy', 'pants-straight.json', 'pants'], ['jersey-shorts-slate', 'shorts-jersey.json', 'shorts']]) {
    const it = cart.items.find((x) => x.id === id);
    check(Boolean(it) && it.base === base, `cart.json has ${id} (${it?.name}, ${it?.colorName}, size ${it?.size})`);
    if (!it) continue;
    const b = load(base), g = buildItemGarment(b, it);
    check(g.type === type && g.id === `${b.id}--${id}` && g.defaultSize === 'M' && /^#[0-9a-f]{6}$/.test(g.insideColor) && g.sizes.length === b.sizes.length, `${id}: built (${g.type}, ${g.id}, inside ${g.insideColor})`);
    const d = buildItemGarment(b, { ...it, delta: { inseam: 2, waist: -2 } });
    check(d.sizes.every((s, i) => s.inseam === b.sizes[i].inseam + 2 && s.waist === b.sizes[i].waist - 2), `${id}: delta inseam +2 / waist -2 on every size`);
    let threw = null;
    try { buildItemGarment(b, { ...it, delta: { chest: 2 } }); } catch (e) { threw = e.message; }
    check(Boolean(threw), `${id}: a delta on a measurement no size has is refused (${threw})`);
    const P = draftPattern(g, 'M');
    check(P.family === 'bottom' && Math.abs(P.checks.waist - 0) >= 0 && Object.keys(P.regions).includes('hip'), `${id}: drafts (family ${P.family}, regions ${Object.keys(P.regions).join(', ')})`);
  }
  // a knee delta on the shorts: only sizes that have a knee (none) -> refused; on the pants it applies
  const sh = load('shorts-jersey.json'), pa = load('pants-straight.json');
  let threw = false;
  try { buildItemGarment(sh, { id: 'x', name: 'x', delta: { knee: 1 } }); } catch { threw = true; }
  check(threw && buildItemGarment(pa, { id: 'x', name: 'x', delta: { knee: 1 } }).sizes[0].knee === pa.sizes[0].knee + 1, 'knee delta: refused for the shorts (no knee), applied to the trousers');
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
