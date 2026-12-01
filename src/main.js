// App controller: loads bodies.json + estimator.json, keeps the input / slider state, runs the
// estimator and the coupled solver, and drives the mannequin and the panel.

import { Mannequin, loadGlb } from './mannequin.js';
import { Animator, ANIM_FILE, CLIP_NAMES, clipType } from './animation.js';
import { clearanceAngles, CLEARANCE, ArmFit, ARM_FIT } from './clearance.js';
import { Jiggle } from './jiggle.js';
import { Skin, SKIN_TONES } from './skin.js';
import { BraShape } from './braShape.js';
import { bideltoidCm } from './shoulders.js';
import { PoseDelay } from './poseDelay.js';
import { BodyFold } from './bodyFold.js';
import { Garment } from './garment.js';
import { createClothing } from './garmentUi.js';
import { createCart } from './cartUi.js';
import { loadCart } from './cart.js';
import { Stitched } from './cloth/stitched.js';
import { liveQa } from './cloth/liveQa.js';
import { createPatternView, patternQa } from './patternView.js';
import { createQa } from './qa.js';
import { createScene } from './scene.js';
import { createPanel } from './ui.js';
import { estimate, bmiOf } from './estimator.js';
import { prepareBody, solveBody } from './solver.js';
import './style.css';

const BASE = new URL('mannequin/', window.location.href);
const WARN_CM = 0.25; // residual above which the "outside what the body can do" line shows

/** Fetch JSON strictly: Vite answers missing files with 200 + index.html, so check the type. */
async function loadJson(name, base = BASE) {
  const url = new URL(name, base).href;
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`${name}: ${err.message}`);
  }
  const type = res.headers.get('content-type') || '';
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  if (type.includes('text/html')) throw new Error(`${name}: file not found`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${name}: invalid JSON`);
  }
}

const viewport = document.getElementById('viewport');
const panelEl = document.getElementById('panel');
const { renderer, scene, camera, controls, frame } = createScene(viewport);
const mannequin = new Mannequin();
scene.add(mannequin.root);

const state = { sex: 'female', heightCm: 163, weightKg: 68, values: {}, manual: new Set() };
let bodies = null;
let est = null;
let model = null;      // prepareBody() of the current sex
let body = null;       // bodies.json entry of the current sex
let solution = null;
const shoulderOff = {};       // per sex: last A-pose minus hanging shoulder breadth (cm), warm start for update()
let sexRequest = 0;
let animator = null;   // null until animations_mixamo.glb is loaded (the body works without it)
let armFit = null;     // geometric arm-hang fit (clearance.js), with its own sampler skeleton
let armDirty = false;

/** Re-fit the arm hang to the current body if a solve happened since the last fit. */
function fitArms() {
  if (!armDirty || !animator || !mannequin.mesh) return;
  armDirty = false;
  // always fitted to the skin: the garment is simulated cloth that the arm pushes aside. Fitting to
  // the dressed body (the rigid shell shirt of WP17) held the arms ~12 degrees out with a shirt on
  const arm = armFit.fit({ mesh: mannequin.mesh, skel: mannequin.skel, rest: mannequin.restPositions,
    heads: mannequin.heads, leg: animator.angles.leg, scale: solution.scale, clips: animator.clipsFor(state.sex) });
  animator.setBody(mannequin.head('Hips'), { arm, leg: animator.angles.leg });
}
const jiggle = new Jiggle(); // soft-tissue secondary motion (jiggle.js)
const poseDelay = new PoseDelay(); // body drawn as late as the live cloth
const bodyFold = new BodyFold();   // self-contact corrective: armpit, thigh against the belly (bodyFold.js)
const skin = new Skin();     // skin colour + painted undergarment (skin.js)
const braShape = new BraShape(); // the breast as carried by the drawn bra (braShape.js)
mannequin.shaper = braShape;
try { const t = localStorage.getItem('mycloset.skin'); if (t) skin.setTone(t); } catch { /* private mode */ }
let garment = null;    // WP17 true-to-size T-shirt (garment.js); null if its data failed to load
let clothing = null;   // its panel block (garmentUi.js)
let patternView = null; // WP19 flat sewing pattern overlay (patternView.js)
let stitched = null;   // WP20 sewn + draped shirt (cloth/stitched.js)
let cart = null;       // demo cart { currency, items } (cart.js) and its tab (cartUi.js)
let cartUi = null;

// The shopper flow: 'intro' (body pop-up) -> 'adjust' (fine-tune the body, later steps locked) ->
// 'shop' (cart and fit). The shirt is only worn outside the Body tab, so body edits never re-drape.
const flow = { stage: 'intro', worn: null, wearOn: true, cartSizes: {}, dev: readDev() };

function readDev() {
  if (new URLSearchParams(window.location.search).has('dev')) return true;
  try { return localStorage.getItem('mycloset.dev') === '1'; } catch { return false; }
}

/** Overall drape progress 0..1 from the worker's phase progress. */
function drapeProgress(st) {
  if (st.phase === 'sewing') return 0.35 * st.progress;
  if (st.phase === 'settled') return 1;
  if (st.phase === 'waiting' || st.phase === 'idle') return 0;
  return 0.35 + 0.65 * st.progress;
}

/** WP20: refresh the stitched-mode part of the Clothing block. */
function syncStitched() {
  if (!stitched || !clothing) return;
  clothing.setStitched({ status: stitched.status, busy: stitched.busy, strain: stitched.regionStrain(),
    liveText: stitched.liveText, restarts: stitched.restarts, showSewing: stitched.showSewing });
  syncVeil();
}

/** The fitting veil covers the 3D view while a drape is prepared; only the settled result shows. */
function syncVeil() {
  if (flow.bodyLoading) {
    panel.setVeil({ show: true, title: 'Updating your avatar', sub: `Loading the ${flow.bodyLoading} body`, progress: null });
    return;
  }
  const show = Boolean(stitched?.pending) && flow.stage === 'shop';
  flow.veil = show;
  holdStill(show);
  const it = flow.worn;
  const settling = show && !stitched.job && !stitched.timer;
  panel.setVeil({ show, title: it ? `Fitting your ${it.name}` : 'Fitting your shirt',
    sub: settling ? `Size ${garment?.size ?? ''} · settling the fabric on your moving body` : `Size ${garment?.size ?? ''} · sewing the pattern and draping it on your body`,
    progress: settling ? 1 : stitched?.job ? drapeProgress(stitched.status) : 0 });
}

/**
 * While a drape is prepared the avatar stands still (rest pose, eased in 0.35 s): the drape is sewn at rest,
 * and a moving body under it made the reveal glitch. The clip that was playing (or one picked
 * meanwhile) resumes when the shirt is shown.
 */
function holdStill(draping) {
  if (!animator) return;
  if (draping && !flow.draping) {
    flow.draping = true;
    flow.resumeClip = animator.selected;
    if (animator.selected) animator.select(null, { fade: 0.35 }); // eases to the rest pose while the veil fades in; the drape waits for it
    showAnim();
  } else if (!draping && flow.draping) {
    flow.draping = false;
    const c = flow.resumeClip;
    flow.resumeClip = null;
    if (c) animator.select(c);
    showAnim();
  }
}

/** The playbar shows the clip that will play (the queued one while draping). */
function showAnim() {
  if (animator) panel.setAnimation({ clip: clipType(flow.draping ? flow.resumeClip : animator.selected), playing: animator.playing });
}

/** Shirt on only when an item is worn, the user has it on, and the Body tab is not open. */
function applyWear() {
  if (!garment) return;
  const on = Boolean(flow.worn) && flow.wearOn && panel.tab !== 'body' && flow.stage === 'shop';
  if (on !== garment.on) garment.setOn(on);
  clothing?.update(garment.report());
  syncVeil();
}

function syncCart() { cartUi?.set({ sizes: flow.cartSizes, worn: flow.worn?.id ?? null }); }

function goTab(id) {
  panel.setTab(id);
  applyWear();
}

/** Wear a cart item (another product: colour, fit and size chart) in its cart size. */
function tryOn(item) {
  if (flow.worn?.id === item.id) { goTab('fit'); return; }
  flow.worn = item;
  flow.wearOn = true;
  garment.setData(item.garment, flow.cartSizes[item.id]);
  clothing.setData(item.garment);
  clothing.setItem(item, flow.cartSizes[item.id]);
  patternView?.destroy();
  patternView = null;
  if (item.garment.pattern) {
    try {
      patternView = createPatternView(viewport, item.garment, { size: garment.size, onToggle: (open) => clothing.setPatternOpen(open) });
    } catch (err) {
      panel.setError(`Sewing pattern unavailable: ${err.message}`);
      console.error(err);
    }
  }
  panel.setFitReady(true);
  syncCart();
  goTab('fit');
}

function setStage(stage) {
  flow.stage = stage;
  panel.setStage(stage);
  panel.setFitReady(Boolean(flow.worn));
  mannequin.root.visible = stage !== 'intro';
  applyWear();
}

/** Body pop-up ranges per sex. */
function onboardRanges() {
  return Object.fromEntries(['female', 'male'].map((sex) => {
    const h = bodies.bodies[sex].sliders.find((s) => s.id === 'height');
    const [wMin, wMax] = est.inputRange[sex].weightKg;
    return [sex, { height: { min: Math.ceil(h.min), max: Math.floor(h.max) }, weight: { min: Math.ceil(wMin), max: Math.floor(wMax) }, defaults: est.defaults[sex] }];
  }));
}

function openOnboarding() {
  setStage('intro');
  panel.setTab('body');
  panel.openOnboarding(onboardRanges(), { sex: state.sex, heightCm: Math.round(state.heightCm), weightKg: Math.round(state.weightKg) });
}

function setDev(on) {
  flow.dev = on;
  try { localStorage.setItem('mycloset.dev', on ? '1' : '0'); } catch { /* private mode */ }
  panel.setDev(on);
  if (!on && panel.tab === 'advanced') goTab(flow.stage === 'shop' && flow.worn ? 'fit' : 'body');
}

/** Recompute the shirt if the body or the size changed (at most once per frame); refresh its readout. */
function refreshGarment() {
  if (!garment || !mannequin.mesh || !solution) return;
  const did = garment.refresh({ rest: mannequin.restPositions, normals: mannequin.restNormals,
    heads: mannequin.headsByName, scale: solution.scale, solution });
  if (did) clothing?.update(garment.report());
}

const panel = createPanel({ panel: panelEl, viewport }, {
  onSex: (sex) => { if (sex !== state.sex || !body) setSex(sex); },
  skinTones: SKIN_TONES, skinTone: skin.tone,
  onSkin: (id) => { skin.setTone(id); try { localStorage.setItem('mycloset.skin', id); } catch { /* private mode */ } },
  onInput: (id, v) => {
    if (id === 'height') state.heightCm = v; else state.weightKg = v;
    update();
    if (id === 'height') frame(v / 100); // keep the whole body in view (view direction kept)
  },
  onMeasure: (id, v) => {
    state.values[id] = v;
    state.manual.add(id);
    update({ reestimate: false });
  },
  onRevert: (id) => { state.manual.delete(id); update(); },
  onReestimate: () => { state.manual.clear(); update(); },
  onReset: () => { resetInputs(); update(); frame(state.heightCm / 100); },
  onClip: (id) => {
    if (flow.draping) { flow.resumeClip = id; showAnim(); return; } // queued: plays when the shirt is shown
    if (!animator?.playing) { jiggle.skip(); stitched?.live.teleport(); poseDelay.reset(); }
    animator?.select(id); syncAnim();
  },
  onPlay: () => { animator?.setPlaying(!animator.playing); syncAnim(); },
  onSoft: (on) => { jiggle.setEnabled(on); panel.setSoft(jiggle.enabled); },
  onTab: (id) => goTab(id),
  onDev: () => setDev(!flow.dev),
  onRestart: () => openOnboarding(),
  onDone: () => {
    if (flow.stage !== 'shop') setStage('shop');
    goTab(flow.worn ? 'fit' : 'cart');
  },
  onOnboard: async ({ sex, heightCm, weightKg }) => {
    if (sex !== state.sex || !body) await setSex(sex);
    state.heightCm = heightCm;
    state.weightKg = weightKg;
    state.manual.clear();
    update();
    frame(state.heightCm / 100);
    panel.closeOnboarding();
    setStage('adjust');
    goTab('body');
    panel.setHint(true);
    setTimeout(() => panel.setHint(false), 5000);
  },
});
panel.setDev(flow.dev);
panel.setTab('body');

function syncAnim() {
  showAnim();
  syncStitched();
}

const morphSliders = () => body.sliders.filter((s) => s.kind === 'morph');

/** Panel order: bodies.json order, except a slider with `panelAfter` follows that slider (WP12). */
function panelSliders() {
  const list = morphSliders().filter((s) => !s.panelAfter);
  for (const s of morphSliders().filter((x) => x.panelAfter)) {
    let i = list.findIndex((x) => x.id === s.panelAfter);
    while (i >= 0 && i + 1 < list.length && list[i + 1].panelAfter === s.panelAfter) i++;
    list.splice(i < 0 ? list.length : i + 1, 0, s);
  }
  return list;
}

/** Derived read-outs (e.g. Bust) are shown after the last row of the group they belong to. */
function derivedConfig(order) {
  return (body.derived ?? []).map((d) => {
    let after = d.of;
    for (const s of order) if (s.panelAfter === d.of) after = s.id;
    return { ...d, after };
  });
}

function panelConfig() {
  const h = body.sliders.find((s) => s.id === 'height');
  const [wMin, wMax] = est.inputRange[state.sex].weightKg;
  const sliders = panelSliders();
  return { sex: state.sex, height: { min: h.min, max: h.max }, weight: { min: wMin, max: wMax }, sliders, derived: derivedConfig(sliders) };
}

function resetInputs() {
  const d = est.defaults[state.sex];
  state.heightCm = d.heightCm;
  state.weightKg = d.weightKg;
  state.manual.clear();
}

/** Estimator -> every slider that is not manually edited (clamped to range, 0.1 cm). */
function reestimateValues() {
  const { values } = estimate(est, state.sex, body, state.heightCm, state.weightKg);
  for (const s of morphSliders()) {
    if (!state.manual.has(s.id)) state.values[s.id] = Math.round(values[s.id] * 10) / 10;
  }
}

/** Re-estimate (non-manual sliders), solve, apply, refresh the panel. */
function update({ reestimate = true } = {}) {
  if (!body) return;
  if (reestimate) reestimateValues();
  solution = solveBody(model, state.heightCm, state.values);
  mannequin.apply(solution);
  // Shoulder width is the breadth with the arms hanging (shoulders.js); the keys are calibrated on the
  // A-pose, which reads 3 - 4 cm more. Re-solve with the target moved by the measured difference.
  {
    const want = state.values.shoulderWidth;
    let off = shoulderOff[state.sex] ?? 0, got = null;
    for (let it = 0; it < 4 && want !== undefined; it++) {
      if (off) { solution = solveBody(model, state.heightCm, { ...state.values, shoulderWidth: want + off }); mannequin.apply(solution); }
      got = bideltoidCm(mannequin, solution.scale);
      if (got === null) break;
      const err = want - got;
      if (Math.abs(err) < 0.1 || (it > 0 && solution.clamped.includes('shoulderWidth'))) break;
      off += err;
    }
    if (got !== null) { shoulderOff[state.sex] = off; solution.predicted.shoulderWidth = got; solution.residual.shoulderWidth = got - want; }
  }
  if (animator) {
    // Leg clearance from the solved measurements at root scale 1; arm hang fitted to the geometry.
    const m1 = Object.fromEntries(model.ids.map((id) => [id, solution.predicted[id] / solution.scale]));
    const { leg } = clearanceAngles(model.basis, m1);
    animator.setBody(mannequin.head('Hips'), { arm: animator.angles.arm, leg });
    armDirty = true; // the geometric fit (~30-70 ms) runs at most once per frame, see fitArms()
  }
  braShape.enabled = skin.underwear;
  skin.setBust(solution.influences.breast_max ?? 0);
  jiggle.support = skin.underwear && state.sex === 'female' ? 0.5 : 0;
  jiggle.setBody(solution.influences);
  garment?.markBodyDirty();
  bodyFold.setBody({ rest: mannequin.restPositions, normals: mannequin.restNormals, heads: mannequin.headsByName, scale: solution.scale,
    key: `${state.sex}|${solution.scale}|${Object.entries(solution.influences).map(([n, w]) => `${n}:${w.toFixed(5)}`).join(',')}` });
  for (const s of morphSliders()) {
    panel.setValue(s.id, state.values[s.id]);
    panel.setManual(s.id, state.manual.has(s.id));
  }
  for (const [id, cm] of Object.entries(solution.derived)) panel.setDerived(id, cm);
  panel.refreshGroups();
  panel.setValue('height', state.heightCm);
  panel.setValue('weight', state.weightKg);
  panel.setBmi(bmiOf(state.heightCm, state.weightKg));
  const lines = morphSliders()
    .filter((s) => Math.abs(solution.residual[s.id]) > WARN_CM)
    .map((s) => `${s.label.toLowerCase()} ${solution.predicted[s.id].toFixed(1)} (asked ${state.values[s.id].toFixed(1)})`);
  panel.setWarning(lines);
  document.body.dataset.clamped = String(solution.clamped.length);
}

async function setSex(sex) {
  if (!bodies?.bodies[sex]) return;
  const request = ++sexRequest;
  panel.setBusy(true);
  if (body) { flow.bodyLoading = sex; syncVeil(); } // not on the first load (the pop-up covers it)
  panel.setError('');
  const next = bodies.bodies[sex];
  try {
    await mannequin.show(sex, new URL(next.model, BASE).href, prepareBody(next).keys.flatMap((k) => [k.min, k.max]), next);
  } catch (err) {
    if (request !== sexRequest) return;
    panel.setError(`Could not load the ${sex} body: ${err.message}`);
    panel.setBusy(false);
    flow.bodyLoading = null; syncVeil();
    console.error(err);
    return;
  }
  if (request !== sexRequest) return;
  state.sex = sex;
  body = next;
  model = prepareBody(body);
  animator?.setSex(sex);          // per-sex clips: keep the clip type, switch to this body's version
  animator?.attach(mannequin.mesh);
  jiggle.attach(mannequin.mesh, model.keys, mannequin.skel);
  garment?.attach(mannequin.mesh, body); // the selected size is kept across sex switches
  skin.attach(mannequin.mesh, body);
  braShape.attach(mannequin.mesh, body);
  bodyFold.attach(mannequin.mesh);
  resetInputs();
  state.values = {};
  reestimateValues();
  panel.build(panelConfig(), state);
  update();
  frame(state.heightCm / 100);
  panel.setStatus(`Model: ${body.model} · ${body.vertexCount ?? '?'} vertices · ANSUR II estimator`);
  document.body.dataset.sex = sex;
  panel.setBusy(false);
  flow.bodyLoading = null;
  syncVeil();
}

/** QA handle: set any of { sex, heightCm, weightKg } (and optionally manual measurement values). */
async function setInputs({ sex, heightCm, weightKg, manual } = {}) {
  if (sex && sex !== state.sex) await setSex(sex);
  if (heightCm !== undefined) state.heightCm = heightCm;
  if (weightKg !== undefined) state.weightKg = weightKg;
  for (const [id, v] of Object.entries(manual ?? {})) {
    state.values[id] = v;
    state.manual.add(id);
  }
  update();
  if (heightCm !== undefined) frame(state.heightCm / 100);
  return report();
}

/** Numbers for QA: inputs, slider values, solver result and the measured stature. */
function report() {
  refreshGarment();
  fitArms();
  const r = (x) => Math.round(x * 1000) / 1000;
  const map = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r(v)]));
  return {
    sex: state.sex, heightCm: state.heightCm, weightKg: state.weightKg,
    bmi: r(bmiOf(state.heightCm, state.weightKg)),
    values: { ...state.values }, manual: [...state.manual],
    scale: r(solution.scale), weights: map(solution.weights),
    residual: map(solution.residual), clamped: solution.clamped, derived: map(solution.derived),
    predicted: map(solution.predicted),
    statureSolverCm: r(solution.stature), statureMeasuredCm: r(mannequin.statureCm),
    clip: animator?.selected ?? null, clipName: animator?.current ?? null, clipTime: r(animator?.time ?? 0),
    garment: garment?.report() ?? null,
    clearanceDeg: animator ? map({ armNow: animator.armNow * 180 / Math.PI, ...Object.fromEntries(Object.entries(armFit?.last ?? {}).map(([id, v]) => [`armMax_${id}`, v.maxDeg])), leg: animator.angles.leg * 180 / Math.PI }) : null,
  };
}

/**
 * animations_mixamo.glb -> Animator data (bone names from bodies.json). Failure only disables
 * playback (no fallback to the superseded animations.glb: its clips were rejected).
 */
async function loadAnimData() {
  let gltf;
  try {
    gltf = await loadGlb(new URL(ANIM_FILE, BASE).href);
  } catch (err) {
    throw new Error(`${ANIM_FILE} could not be loaded (${err.message}); run blender/build_animations.py`);
  }
  const extras = gltf.parser.json.asset?.extras ?? {};
  const names = [...new Set(['female', 'male'].flatMap((s) => bodies.bodies[s].skeleton?.bones.map((b) => b.name) ?? []))];
  const hipsRest = extras.hipsRest ?? gltf.scene.getObjectByName('Hips')?.position.toArray();
  const missing = CLIP_NAMES.filter((c) => !gltf.animations.some((a) => a.name === c));
  if (!hipsRest || missing.length) throw new Error(`${ANIM_FILE}: missing ${missing.length ? missing.join(', ') : 'hipsRest'}`);
  const sourceLocal = Object.fromEntries(names.map((n) => [n, gltf.scene.getObjectByName(n)?.position.toArray()]).filter(([, p]) => p));
  return { animations: gltf.animations, hipsRest, names, sourceLocal,
    restSkeletons: extras.restSkeletons ?? {}, clipInfo: extras.clips ?? {} };
}

async function main() {
  let animError = null;
  try {
    [bodies, est] = await Promise.all([loadJson('bodies.json'), loadJson('estimator.json')]);
    if (!bodies?.bodies?.female || !bodies?.bodies?.male) throw new Error('bodies.json: missing female/male bodies');
  } catch (err) {
    panel.setError(`Could not load the body data: ${err.message}`);
    console.error(err);
    return;
  }
  try {
    const data = await loadAnimData();
    animator = new Animator(data);
    armFit = new ArmFit(data);
    animator.select('idle', { fade: 0 });
  } catch (err) {
    animError = err;
  }
  try {
    cart = await loadCart(loadJson, window.location.href);
    if (!cart.items.length) throw new Error('cart.json: no items');
    for (const it of cart.items) flow.cartSizes[it.id] = it.size;
    garment = new Garment(cart.items[0].garment, jiggle);
    garment.setOn(false); // nothing is worn until an item is tried on (step 2)
    const sync = () => { clothing.update(garment.report()); };
    clothing = createClothing({ fit: panel.fitSlot, advanced: panel.advancedSlot }, garment.data, {
      onOn: (on) => { flow.wearOn = on; applyWear(); },
      onSize: (id) => { garment.setSize(id); patternView?.setSize(id); sync(); },
      onMap: (on) => { garment.setMap(on); sync(); },
      onPattern: () => patternView?.toggle(),
      onSkip: () => stitched?.skip(),
      onShowSewing: (on) => stitched?.setShowSewing(on),
      onKeep: (size) => { flow.cartSizes[flow.worn.id] = size; clothing.setCartSize(size); syncCart(); sync(); },
      onBack: () => goTab('cart'),
    });
    cartUi = createCart(panel.cartSlot, cart, { onTry: (it) => tryOn(it) });
    panel.setCartCount(cart.items.length);
    syncCart();
    stitched = new Stitched(garment, jiggle, syncStitched, () => Boolean(animator && animator.clipWeight > 0));
    syncStitched();
  } catch (err) {
    garment = null;
    panel.setError(`Clothing unavailable: ${err.message}`);
    console.error(err);
  }
  panel.setAnimationEnabled(Boolean(animator));
  panel.setSoft(jiggle.enabled);
  await setSex('female');
  syncAnim();
  openOnboarding();
  document.body.classList.add('ready');
  if (animError) {
    panel.setError(`Animations unavailable: ${animError.message}`);
    console.error(animError);
  }

  let statureShown = -1;
  let last = performance.now();
  // WP21: the live cloth must not simulate across a jump (tab hidden, long stall)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) stitched?.live.teleport(); });
  /** One frame of the app (also driven by QA at a fixed dt, see cloth/liveQa.js play()). */
  const tick = (dt) => {
    dt *= stitched?.rate ?? 1; // slower when the cloth simulation cannot keep up (physics stays consistent)
    refreshGarment();
    stitched?.update();
    fitArms();
    animator?.update(dt);
    if (mannequin.mesh) {
      mannequin.root.updateMatrixWorld(true);
      // the newest pose goes to the cloth simulation; the body is drawn as late as the cloth (poseDelay.js)
      jiggle.update(dt); // soft-tissue motion of the newest pose: the cloth simulation collides with it
      const want = stitched?.capture(dt) ?? 0;
      if (poseDelay.bones !== mannequin.mesh.skeleton.bones) poseDelay.attach(mannequin.mesh.skeleton.bones);
      const lag = poseDelay.step(dt, want, Boolean(stitched?.live.qa)); // QA poses body and cloth together: no delay
      if (lag > 0) mannequin.root.updateMatrixWorld(true);
      jiggle.show(lag);  // ... and is drawn as late as the body and the cloth
      stitched?.frame(dt, lag);
      bodyFold.frame();  // the shown pose -> skin flattened where the body meets itself
    }
  };
  let qaDriving = false;
  const loop = (now) => {
    const raw = Math.max(0, (now - last) / 1000);
    const dt = Math.min(0.1, raw);
    if (raw > 0.25) { stitched?.live.teleport(); poseDelay.reset(); }
    last = now;
    if (!qaDriving) tick(dt);
    if (stitched && (stitched.pending && flow.stage === 'shop') !== Boolean(flow.veil)) syncVeil(); // e.g. the post-drape hold ended
    controls.update();
    if (mannequin.model) {
      const cm = mannequin.statureCm;
      if (Math.abs(cm - statureShown) > 0.01) {
        panel.setStature(cm);
        statureShown = cm;
      }
    }
    renderer.render(scene, camera);
  };
  renderer.setAnimationLoop(loop);

  window.mycloset = {
    loop, // QA: the frame function (a hidden preview pane gets no animation frames; a timer can drive it)
    mannequin, bodies, estimator: est, state, scene, camera, controls, renderer, skin, bodyFold, braShape,
    setInputs, report, setSex, solveBody, prepareBody, estimate, flow, cart,
    tryOn: (id) => tryOn(cart.items.find((it) => it.id === id)), goTab, setStage,
    get solution() { return solution; },
    get model() { return model; },
    garment: garmentQa(),
    stitched: stitched ? stitchedQa(liveQa({ stitched, animator, mannequin, jiggle, render: () => renderer.render(scene, camera), tick, drive: (on) => { qaDriving = on; } })) : { available: false },
    get pattern() { return patternView ? patternQa(patternView, (id) => { garment.setSize(id); clothing.update(garment.report()); }) : { available: false }; },
    anim: createQa({ animator, mannequin, jiggle, armFit, clearance: CLEARANCE, armFitConfig: ARM_FIT, onSeek: () => { stitched?.live.teleport(); poseDelay.reset(); },
      render: () => renderer.render(scene, camera),
      sync: () => { syncAnim(); panel.setSoft(jiggle.enabled); },
      refresh: () => { update({ reestimate: false }); syncAnim(); } }),
  };
}

/** QA handle for the stitched shirt (window.mycloset.stitched); settle() waits for the drape. */
function stitchedQa(live) {
  const kick = () => { refreshGarment(); stitched.update(); };
  return {
    stitched,
    setHighDetail(on) { stitched.setHighDetail(on); kick(); return stitched.status; },
    skip() { stitched.skip(); },
    async settle() { kick(); const s = await stitched.whenSettled(); renderer.render(scene, camera); return s; },
    get stats() { return stitched.stats; },
    get status() { return stitched.status; },
    live,
  };
}

/** QA handle for the shirt (window.mycloset.garment). Every setter recomputes and renders synchronously. */
function garmentQa() {
  if (!garment) return { available: false };
  const now = () => { refreshGarment(); fitArms(); animator?.update(0); mannequin.root.updateMatrixWorld(true); renderer.render(scene, camera); return garment.report(); };
  return {
    available: true, garment, data: garment.data,
    get size() { return garment.size; },
    setSize(id) { garment.setSize(id); patternView?.setSize(id); return now(); },
    setOn(on) { garment.setOn(on); return now(); },
    setFitMap(on) { garment.setMap(on); return now(); },
    report: () => now(),
    /** Recompute timing over `n` forced body recomputes (ms). */
    time(n = 5) { const t = []; for (let i = 0; i < n; i++) { garment.markBodyDirty(); const t0 = performance.now(); refreshGarment(); t.push(performance.now() - t0); } return { min: Math.min(...t), max: Math.max(...t), mean: t.reduce((a, b) => a + b, 0) / n }; },
  };
}

main();
