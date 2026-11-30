// App shell: the side panel (brand bar, step tabs 1 Body · 2 Cart · 3 Fit, and Advanced in developer
// mode), the Body tab (basics + grouped measurement sliders, the "make it look like you" coaching
// with glowing groups and the Done button), the first-run body pop-up, the floating playbar and the
// "fitting" veil over the 3D view. Holds no body state; every user action goes through the handlers.

import { CLIPS } from './animation.js';

const STEP = 0.5;

export const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
};
const svg = (markup, cls = 'ic') => {
  const s = el('span', { className: cls, ariaHidden: 'true' });
  s.innerHTML = markup;
  return s;
};

export const ICONS = {
  hanger: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7.5a2.2 2.2 0 1 1 2.2-2.2c0 1.2-1 1.7-2.2 2.6v1.3"/><path d="M12 9.2 3.4 15.6a1.3 1.3 0 0 0 .8 2.4h15.6a1.3 1.3 0 0 0 .8-2.4L12 9.2Z"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m8 7-5 5 5 5M16 7l5 5-5 5"/></svg>',
  restart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4v4.5H8"/></svg>',
  body: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="4.6" r="2.1"/><path d="M6 9.2c4 .9 8 .9 12 0M12 9.8v5.4M12 15.2l-3 6M12 15.2l3 6"/></svg>',
  bag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8h14l-1.1 11.2a2 2 0 0 1-2 1.8H8.1a2 2 0 0 1-2-1.8L5 8Z"/><path d="M9 10V7a3 3 0 0 1 6 0v3"/></svg>',
  ruler: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m3 16.5 13.5-13.5 4.5 4.5L7.5 21 3 16.5Z"/><path d="m7 12.5 2 2M10 9.5l1.5 1.5M13 6.5l2 2"/></svg>',
  sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  sparkle: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5c.5 3.9 2.6 6 6.5 6.5-3.9.5-6 2.6-6.5 6.5-.5-3.9-2.6-6-6.5-6.5 3.9-.5 6-2.6 6.5-6.5ZM18.5 14c.3 2 1.2 2.9 3 3.2-1.8.3-2.7 1.2-3 3.2-.3-2-1.2-2.9-3-3.2 1.8-.3 2.7-1.2 3-3.2Z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.9l10.2-6.5a1 1 0 0 0 0-1.7L9.5 4.6A1 1 0 0 0 8 5.5Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.1"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  female: '<svg viewBox="0 0 48 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="24" cy="9" r="5.5"/><path d="M15 21c3-3 15-3 18 0l2 13-5 1 2 10H16l2-10-5-1 2-13Z"/><path d="M20 45v14M28 45v14"/></svg>',
  male: '<svg viewBox="0 0 48 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="24" cy="9" r="5.5"/><path d="M13 20c4-2 18-2 22 0l1 16h-4l-1-8v31M17 59V28l-1 8h-4l1-16"/><path d="M17 40h14"/></svg>',
};

const snap = (v) => Math.round(v / STEP) * STEP;
const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

/** How to measure yourself (shown under ⓘ). */
const HOWTO = {
  height: 'Stand barefoot against a wall, heels together, and measure to the top of your head.',
  weight: 'Your body weight in kilograms.',
  shoulderWidth: 'Across your back from one shoulder point (where the arm starts) to the other.',
  chest: 'Around the chest under the arms, tape level, breathing out normally.',
  breast: 'How far the bust projects. Compare the Bust result below with your full-bust measurement.',
  waist: 'Around your natural waist, the narrowest part above the belly button.',
  hips: 'Around the fullest part of the hips and buttocks, feet together.',
  thigh: 'Around the fullest part of one thigh, just below the crotch.',
  upperArm: 'Around the fullest part of the upper arm, arm hanging relaxed.',
  armLength: 'From the shoulder point down the outside of the slightly bent arm to the wrist bone.',
  legLength: 'Inseam: from the crotch straight down to the floor, barefoot.',
  headWidth: 'Overall head size; width just above the ears.',
};

export const GROUPS = [
  { id: 'upper', title: 'Upper body', ids: ['shoulderWidth', 'chest', 'breast', 'waist'] },
  { id: 'lower', title: 'Hips & legs', ids: ['hips', 'thigh', 'legLength'] },
  { id: 'arms', title: 'Arms', ids: ['upperArm', 'armLength'] },
  { id: 'head', title: 'Head', ids: ['headWidth'] },
];

/** A ⓘ button that shows its text in a popover (click / focus) — works on touch too. */
function infoTip(text) {
  if (!text) return null;
  const b = el('button', { type: 'button', className: 'tip', ariaLabel: text, title: text });
  b.append(svg(ICONS.info));
  b.dataset.tip = text;
  return b;
}

/**
 * One labelled range + number row. `onValue(v)` fires on every change (clamped / snapped on commit).
 * Returns { row, set(v), tools, extra }.
 */
function sliderRow({ id, label, unit, min, max, value, onValue }) {
  const inputId = `in-${id}`;
  const range = el('input', { type: 'range', id: inputId, min, max, step: STEP, value });
  const number = el('input', {
    type: 'number', min, max, step: STEP, value: fmt(value), className: 'num', inputMode: 'decimal',
    ariaLabel: `${label} (${unit})`,
  });
  const tools = el('span', { className: 'tools' });
  const extra = el('span', { className: 'extra' });
  const labelEl = el('label', { htmlFor: inputId, textContent: label });
  const row = el('div', { className: 'row' }, [
    el('div', { className: 'row-top' }, [
      el('span', { className: 'row-label' }, [labelEl, infoTip(HOWTO[id])]), extra, tools,
      el('span', { className: 'value' }, [number, el('span', { className: 'unit', textContent: unit })]),
    ]),
    range,
  ]);
  row.dataset.id = id;
  const paint = () => range.style.setProperty('--p', `${(100 * (Number(range.value) - min)) / (max - min)}%`);
  const set = (v, fromNumber = false) => {
    range.value = v;
    paint();
    if (!fromNumber) number.value = fmt(v);
  };
  paint();
  range.addEventListener('input', () => { const v = Number(range.value); set(v); onValue(v); });
  number.addEventListener('input', () => {
    const v = Number(number.value);
    if (number.value === '' || !Number.isFinite(v) || v < min || v > max) return;
    set(v, true);
    onValue(v);
  });
  number.addEventListener('change', () => {
    let v = Number(number.value);
    if (number.value === '' || !Number.isFinite(v)) v = Number(range.value);
    v = Math.min(max, Math.max(min, snap(v)));
    set(v);
    onValue(v);
  });
  return { row, set, tools, extra, range, number };
}

/** iOS-style switch with a label. */
export function toggle(label, title, onChange) {
  const input = el('input', { type: 'checkbox', className: 'sw-in' });
  input.addEventListener('change', () => onChange(input.checked));
  const node = el('label', { className: 'switch', title: title ?? '' }, [el('span', { className: 'sw-label', textContent: label }), input, el('span', { className: 'sw', ariaHidden: 'true' })]);
  return { node, input, set(on) { input.checked = Boolean(on); } };
}

/** Segmented control. opts = [[id, label, title?]]. */
export function segmented(opts, onPick, { label = '', cls = '' } = {}) {
  const btns = opts.map(([id, text, title]) => {
    const b = el('button', { type: 'button', className: 'seg', textContent: text, title: title ?? '' });
    b.dataset.id = id;
    b.addEventListener('click', () => onPick(id));
    return b;
  });
  const node = el('div', { className: `segmented ${cls}`, role: 'group', ariaLabel: label }, btns);
  return { node, btns, set(id) { for (const b of btns) { const on = b.dataset.id === String(id); b.classList.toggle('active', on); b.ariaPressed = String(on); } } };
}

/** Floating playbar over the 3D view: play / pause and the clip chips. */
function playbar(host, h) {
  const play = el('button', { type: 'button', className: 'pb-play', ariaLabel: 'Play' });
  play.addEventListener('click', () => h.onPlay());
  const clips = segmented([['', 'Still', 'Rest pose'], ...CLIPS.map((c) => [c.id, c.label, `Play “${c.label}”`])], (id) => h.onClip(id || null), { label: 'Animation', cls: 'pb-clips' });
  const node = el('div', { className: 'playbar', hidden: true }, [play, clips.node]);
  host.append(node);
  return {
    node,
    set({ clip, playing }) {
      clips.set(clip ?? '');
      play.replaceChildren(svg(playing ? ICONS.pause : ICONS.play));
      play.ariaLabel = playing ? 'Pause' : 'Play';
      play.title = playing ? 'Pause' : 'Play';
      play.disabled = !clip;
    },
  };
}

/** "Fitting your shirt" veil: the drape runs behind it and only the settled result is revealed. */
function veil(host) {
  const title = el('div', { className: 'veil-title' });
  const sub = el('div', { className: 'veil-sub' });
  const fill = el('div', { className: 'veil-fill' });
  const pct = el('span', { className: 'veil-pct' });
  const card = el('div', { className: 'veil-card', role: 'status', ariaLive: 'polite' }, [
    el('div', { className: 'veil-spin', ariaHidden: 'true' }), title, sub,
    el('div', { className: 'veil-bar' }, [fill]), pct,
  ]);
  const node = el('div', { className: 'veil', hidden: true }, [card]);
  host.append(node);
  let shown = false;
  return {
    set({ show, title: t = '', sub: s = '', progress = null }) {
      if (show !== shown) {
        shown = show;
        node.hidden = false;
        requestAnimationFrame(() => node.classList.toggle('on', show));
        if (!show) setTimeout(() => { if (!shown) node.hidden = true; }, 380);
      }
      if (!show) return;
      title.textContent = t;
      sub.textContent = s;
      const p = progress === null ? null : Math.max(0, Math.min(1, progress));
      fill.style.width = p === null ? '8%' : `${Math.round(100 * p)}%`;
      fill.classList.toggle('indet', p === null);
      pct.textContent = p === null ? '' : `${Math.round(100 * p)} %`;
    },
  };
}

/** First-run pop-up: body type, height and weight. */
function onboarding(h) {
  const st = { sex: 'female', heightCm: 163, weightKg: 68 };
  let ranges = null;
  const sexBtns = ['female', 'male'].map((sex) => {
    const b = el('button', { type: 'button', className: 'ob-sex' }, [svg(ICONS[sex], 'ob-fig'), el('span', { textContent: sex === 'female' ? 'Female' : 'Male' })]);
    b.dataset.sex = sex;
    b.addEventListener('click', () => { st.sex = sex; sync(true); });
    return b;
  });
  const field = (id, label, unit) => {
    const number = el('input', { type: 'number', className: 'ob-num', inputMode: 'decimal', ariaLabel: `${label} (${unit})` });
    const range = el('input', { type: 'range', step: 1, ariaLabel: label });
    const key = id === 'height' ? 'heightCm' : 'weightKg';
    const paint = () => range.style.setProperty('--p', `${(100 * (Number(range.value) - Number(range.min))) / (Number(range.max) - Number(range.min))}%`);
    range.addEventListener('input', () => { st[key] = Number(range.value); number.value = range.value; paint(); });
    number.addEventListener('input', () => { const v = Number(number.value); if (Number.isFinite(v) && v >= Number(range.min) && v <= Number(range.max)) { st[key] = v; range.value = v; paint(); } });
    number.addEventListener('change', () => { let v = Number(number.value); if (!Number.isFinite(v)) v = st[key]; v = Math.min(Number(range.max), Math.max(Number(range.min), Math.round(v))); st[key] = v; number.value = v; range.value = v; paint(); });
    const node = el('div', { className: 'ob-field' }, [
      el('div', { className: 'ob-field-top' }, [el('span', { className: 'ob-label', textContent: label }), el('span', { className: 'ob-value' }, [number, el('span', { className: 'ob-unit', textContent: unit })])]),
      range,
    ]);
    return { node, set(min, max, v) { range.min = min; range.max = max; range.value = v; number.min = min; number.max = max; number.value = v; paint(); } };
  };
  const height = field('height', 'Height', 'cm');
  const weight = field('weight', 'Weight', 'kg');
  const go = el('button', { type: 'button', className: 'btn primary lg ob-go' }, [el('span', { textContent: 'Create my avatar' }), svg(ICONS.arrow)]);
  const card = el('div', { className: 'ob-card', role: 'dialog', ariaModal: 'true', ariaLabelledby: 'ob-title' }, [
    el('div', { className: 'ob-steps', ariaHidden: 'true' }, [el('span', { className: 'on' }), el('span'), el('span')]),
    el('div', { className: 'ob-kicker', textContent: 'Step 1 of 3 · Your body' }),
    el('h2', { id: 'ob-title', className: 'ob-title', textContent: 'Let’s build your avatar' }),
    el('p', { className: 'ob-sub', textContent: 'Start with three basics. We estimate every other measurement from a large survey of real bodies, and you fine-tune it next.' }),
    el('div', { className: 'ob-label', textContent: 'Body type' }),
    el('div', { className: 'ob-sexes' }, sexBtns),
    height.node, weight.node, go,
  ]);
  const node = el('div', { className: 'ob', hidden: true }, [card]);
  document.body.append(node);
  const sync = (sexChanged) => {
    for (const b of sexBtns) { const on = b.dataset.sex === st.sex; b.classList.toggle('active', on); b.ariaPressed = String(on); }
    if (!ranges) return;
    const r = ranges[st.sex];
    if (sexChanged) { st.heightCm = r.defaults.heightCm; st.weightKg = r.defaults.weightKg; }
    height.set(r.height.min, r.height.max, st.heightCm);
    weight.set(r.weight.min, r.weight.max, st.weightKg);
  };
  go.addEventListener('click', () => { go.disabled = true; h.onOnboard({ ...st }); });
  return {
    /** ranges = { female|male: { height:{min,max}, weight:{min,max}, defaults:{heightCm,weightKg} } } */
    open(r, cur) {
      ranges = r;
      Object.assign(st, cur);
      sync(false);
      go.disabled = false;
      node.hidden = false;
      requestAnimationFrame(() => { node.classList.add('on'); go.focus({ preventScroll: true }); });
    },
    close() { node.classList.remove('on'); setTimeout(() => { node.hidden = true; }, 300); },
    get open_() { return !node.hidden; },
  };
}

/**
 * @param {{ panel: HTMLElement, viewport: HTMLElement }} hosts
 * @param {object} h  handlers: onSex, onInput, onMeasure, onRevert, onReestimate, onReset, onClip,
 *   onPlay, onSoft, onDone, onTab, onDev, onRestart, onOnboard
 */
export function createPanel({ panel: container, viewport }, h) {
  container.replaceChildren();
  const tabsDef = [
    { id: 'body', n: '1', label: 'Body', icon: ICONS.body },
    { id: 'cart', n: '2', label: 'Cart', icon: ICONS.bag },
    { id: 'fit', n: '3', label: 'Fit', icon: ICONS.ruler },
    { id: 'advanced', n: '', label: 'Advanced', icon: ICONS.sliders },
  ];
  const tabBtns = new Map();
  const tabPanels = new Map();
  for (const t of tabsDef) {
    const b = el('button', { type: 'button', className: 'tab', role: 'tab', id: `tab-${t.id}`, ariaSelected: 'false' }, [
      t.n ? el('span', { className: 'tab-n', textContent: t.n }) : svg(t.icon, 'tab-ic'),
      el('span', { className: 'tab-label', textContent: t.label }),
      el('span', { className: 'tab-badge', hidden: true }),
      svg(ICONS.lock, 'tab-lock'),
    ]);
    b.dataset.tab = t.id;
    if (!t.n) { b.title = t.label; b.ariaLabel = t.label; }
    b.addEventListener('click', () => { if (!b.disabled) h.onTab(t.id); });
    tabBtns.set(t.id, b);
    tabPanels.set(t.id, el('section', { className: `tabpanel tp-${t.id}`, role: 'tabpanel', hidden: true, ariaLabelledby: `tab-${t.id}` }));
  }
  const devBtn = el('button', { type: 'button', className: 'icon-btn', title: 'Developer mode: show the simulation controls and numbers', ariaLabel: 'Developer mode', ariaPressed: 'false' }, [svg(ICONS.code)]);
  devBtn.addEventListener('click', () => h.onDev());
  const restartBtn = el('button', { type: 'button', className: 'icon-btn', title: 'Start over', ariaLabel: 'Start over' }, [svg(ICONS.restart)]);
  restartBtn.addEventListener('click', () => h.onRestart());
  const grip = el('button', { type: 'button', className: 'sheet-grip', ariaLabel: 'Expand or collapse the panel' });
  grip.addEventListener('click', () => container.classList.toggle('collapsed'));
  const error = el('div', { className: 'error', hidden: true, role: 'alert' });

  // ---- Body tab
  const sexSeg = segmented([['female', 'Female'], ['male', 'Male']], (id) => h.onSex(id), { label: 'Body type', cls: 'full' });
  // skin colour swatches (h.skinTones: [{ id, label, color }]; color null = the model's own grey)
  const skinBtns = new Map();
  const skinRow = el('div', { className: 'skin-row', role: 'radiogroup', ariaLabel: 'Skin colour' }, (h.skinTones ?? []).map((t) => {
    const b = el('button', { type: 'button', className: 'skin-sw', title: t.label, ariaLabel: t.label, role: 'radio', ariaChecked: 'false' });
    b.style.background = t.color ?? '#cfcfcf';
    b.addEventListener('click', () => { setSkin(t.id); h.onSkin?.(t.id); });
    skinBtns.set(t.id, b);
    return b;
  }));
  const setSkin = (id) => { for (const [k, b] of skinBtns) { b.classList.toggle('active', k === id); b.ariaChecked = String(k === id); } };
  setSkin(h.skinTone ?? 'mannequin');
  const skinField = el('div', { className: 'skin-field', hidden: !skinBtns.size }, [el('div', { className: 'skin-label', textContent: 'Skin colour' }), skinRow]);
  const basics = el('div', { className: 'basics' });
  const coach = el('div', { className: 'coach', hidden: true }, [
    svg(ICONS.sparkle, 'coach-ic'),
    el('div', {}, [
      el('div', { className: 'coach-title', textContent: 'Now make it look like you' }),
      el('div', { className: 'coach-text', textContent: 'Your avatar is an estimate. Open each glowing area and set your real measurements — a soft tape measure helps. Press Done when it matches you.' }),
      el('div', { className: 'coach-progress' }),
    ]),
  ]);
  const groupsHost = el('div', { className: 'mgroups' });
  const warning = el('div', { className: 'warning', hidden: true });
  const stature = el('div', { className: 'dev-line stature' });
  const reestimate = el('button', { type: 'button', className: 'btn ghost', title: 'Forget every manual measurement and estimate them again from height and weight' }, [svg(ICONS.undo), el('span', { textContent: 'Re-estimate' })]);
  reestimate.addEventListener('click', () => h.onReestimate());
  const done = el('button', { type: 'button', className: 'btn primary grow' }, [el('span', { className: 'done-label', textContent: 'Done' }), svg(ICONS.arrow)]);
  done.addEventListener('click', () => h.onDone());
  tabPanels.get('body').append(
    el('div', { className: 'tp-scroll' }, [
      coach,
      el('div', { className: 'card' }, [el('div', { className: 'card-title', textContent: 'Basics' }), sexSeg.node, basics, skinField]),
      el('div', { className: 'section-title' }, [el('span', { textContent: 'Measurements' }), el('span', { className: 'section-hint', textContent: 'cm' })]),
      groupsHost, warning, stature,
    ]),
    el('div', { className: 'tp-foot' }, [reestimate, done]),
  );

  // ---- Advanced tab (developer mode)
  const advBody = el('div', { className: 'adv-slot' });
  const softToggle = toggle('Soft-tissue motion', 'Belly, chest, hips, thighs and upper arms lag and settle while moving', (on) => h.onSoft(on));
  const status = el('p', { className: 'dev-line' });
  const resetBtn = el('button', { type: 'button', className: 'btn secondary grow', textContent: 'Reset body to defaults' });
  resetBtn.addEventListener('click', () => h.onReset());
  tabPanels.get('advanced').append(el('div', { className: 'tp-scroll' }, [
    el('div', { className: 'card' }, [el('div', { className: 'card-title', textContent: 'Body' }), softToggle.node, status]),
    advBody,
  ]), el('div', { className: 'tp-foot' }, [resetBtn]));

  container.append(
    grip,
    el('header', { className: 'ph' }, [
      el('div', { className: 'brand' }, [svg(ICONS.hanger, 'brand-ic'), el('span', { textContent: 'MyCloset' })]),
      el('div', { className: 'ph-actions' }, [restartBtn, devBtn]),
    ]),
    el('nav', { className: 'tabs', role: 'tablist', ariaLabel: 'Steps' }, [...tabBtns.values()]),
    error,
    ...tabPanels.values(),
  );

  const bar = playbar(viewport, h);
  const vl = veil(viewport);
  const ob = onboarding(h);
  const hint = el('div', { className: 'vp-hint', textContent: 'Drag to rotate · pinch or scroll to zoom' });
  viewport.append(hint);

  let rows = new Map();
  let derived = new Map();
  let groups = [];
  let bmiEl = null;
  let stage = 'intro';
  let tab = 'body';

  const coachProgress = () => {
    const seen = groups.filter((g) => g.seen).length;
    coach.querySelector('.coach-progress').replaceChildren(
      el('div', { className: 'cp-bar' }, [el('div', { className: 'cp-fill', style: `width:${groups.length ? (100 * seen) / groups.length : 0}%` })]),
      el('span', { textContent: `${seen} of ${groups.length} areas checked` }),
    );
  };
  const groupSummary = (g) => {
    const vals = g.ids.map((id) => rows.get(id)).filter(Boolean).slice(0, 3)
      .map((r) => `${r.label} ${r.number.value}`);
    g.sum.textContent = vals.join(' · ');
    const manual = g.ids.filter((id) => rows.get(id)?.row.classList.contains('manual')).length;
    g.badge.hidden = !manual;
    g.badge.textContent = `${manual} edited`;
  };

  return {
    advancedSlot: advBody,
    cartSlot: tabPanels.get('cart'),
    fitSlot: tabPanels.get('fit'),
    /** Rebuild the rows for one body. cfg = { sex, height:{min,max}, weight:{min,max}, sliders, derived } */
    build(cfg, state) {
      sexSeg.set(cfg.sex);
      rows = new Map();
      const hRow = sliderRow({ id: 'height', label: 'Height', unit: 'cm', ...cfg.height, value: state.heightCm, onValue: (v) => h.onInput('height', v) });
      const wRow = sliderRow({ id: 'weight', label: 'Weight', unit: 'kg', ...cfg.weight, value: state.weightKg, onValue: (v) => h.onInput('weight', v) });
      bmiEl = el('span', { className: 'chip' });
      wRow.extra.append(bmiEl);
      rows.set('height', hRow);
      rows.set('weight', wRow);
      basics.replaceChildren(hRow.row, wRow.row);
      const byId = new Map(cfg.sliders.map((s) => [s.id, s]));
      const listed = new Set(GROUPS.flatMap((g) => g.ids));
      const defs = [...GROUPS.map((g) => ({ ...g, ids: g.ids.filter((id) => byId.has(id)) })),
        { id: 'other', title: 'Other', ids: cfg.sliders.map((s) => s.id).filter((id) => !listed.has(id)) }].filter((g) => g.ids.length);
      const prevSeen = new Set(groups.filter((g) => g.seen).map((g) => g.id));
      groups = [];
      groupsHost.replaceChildren();
      for (const g of defs) {
        const sum = el('span', { className: 'mg-sum' });
        const badge = el('span', { className: 'chip warm', hidden: true });
        const det = el('details', { className: 'mgroup' }, [
          el('summary', {}, [
            el('span', { className: 'mg-text' }, [el('span', { className: 'mg-title', textContent: g.title }), sum]),
            badge, svg(ICONS.check, 'mg-seen'), svg(ICONS.chevron, 'mg-chev'),
          ]),
        ]);
        const inner = el('div', { className: 'mg-body' });
        det.append(inner);
        const entry = { ...g, det, sum, badge, seen: prevSeen.has(g.id) };
        det.classList.toggle('seen', entry.seen);
        det.addEventListener('toggle', () => {
          if (det.open && !entry.seen) { entry.seen = true; det.classList.add('seen'); coachProgress(); }
        });
        for (const id of g.ids) {
          const s = byId.get(id);
          const r = sliderRow({ ...s, value: state.values[s.id], onValue: (v) => { h.onMeasure(s.id, v); groupSummary(entry); } });
          r.label = s.label;
          const revert = el('button', { type: 'button', className: 'revert', title: 'Back to the estimate', ariaLabel: `Reset ${s.label} to the estimate` }, [svg(ICONS.undo)]);
          revert.addEventListener('click', () => h.onRevert(s.id));
          r.tools.append(el('span', { className: 'chip warm', textContent: 'yours' }), revert);
          rows.set(s.id, r);
          inner.append(r.row);
        }
        groups.push(entry);
        groupsHost.append(det);
      }
      derived = new Map();
      for (const d of cfg.derived ?? []) {
        const value = el('b', { textContent: '–' });
        const line = el('div', { className: 'derived', title: d.note ?? '' }, [el('span', { textContent: `${d.label} ` }), value, el('span', { textContent: ` ${d.unit ?? 'cm'}` })]);
        const after = rows.get(d.after)?.row;
        if (after) after.after(line); else groupsHost.append(line);
        derived.set(d.id, value);
      }
      this.setStage(stage);
      for (const g of groups) groupSummary(g);
      coachProgress();
    },
    setDerived(id, cm) { const v = derived.get(id); if (v) v.textContent = cm.toFixed(1); },
    setValue(id, v) { rows.get(id)?.set(v); },
    setManual(id, manual) { rows.get(id)?.row.classList.toggle('manual', manual); },
    /** After a batch of setValue / setManual: refresh the group summaries. */
    refreshGroups() { for (const g of groups) groupSummary(g); },
    setBmi(bmi) { if (bmiEl) bmiEl.textContent = `BMI ${bmi.toFixed(1)}`; },
    setStature(cm) { stature.textContent = `Stature on screen: ${cm.toFixed(1)} cm`; },
    setWarning(lines) {
      warning.hidden = !lines.length;
      warning.textContent = lines.length ? `This body can’t quite reach every value; closest fit: ${lines.join(', ')}.` : '';
    },
    setError(text) { error.hidden = !text; error.textContent = text || ''; },
    setStatus(text) { status.textContent = text; },
    setBusy(busy) { container.classList.toggle('busy', busy); },
    setAnimation(st) { bar.set(st); },
    setAnimationEnabled(on) { bar.node.hidden = !on; },
    setSoft(on) { softToggle.set(on); },
    setVeil(v) { vl.set(v); },
    setCartCount(n) { const b = tabBtns.get('cart').querySelector('.tab-badge'); b.hidden = !n; b.textContent = String(n); },
    /** 'intro' (pop-up open) | 'adjust' (fine-tune the body; later steps locked) | 'shop' */
    setStage(s) {
      stage = s;
      container.dataset.stage = s;
      coach.hidden = s !== 'adjust';
      for (const g of groups) g.det.classList.toggle('glow', s === 'adjust' && !g.seen);
      for (const id of ['cart', 'fit']) {
        const b = tabBtns.get(id);
        b.disabled = s !== 'shop';
        b.classList.toggle('locked', s !== 'shop');
        b.title = s !== 'shop' ? 'Finish your body first' : '';
      }
      done.querySelector('.done-label').textContent = s === 'shop' ? 'Back to fitting' : 'Done — go to cart';
      coachProgress();
    },
    /** Mark the Fit tab as available (an item is being worn). */
    setFitReady(on) { const b = tabBtns.get('fit'); if (stage === 'shop') { b.disabled = !on; b.classList.toggle('locked', !on); b.title = on ? '' : 'Try something on from your cart first'; } },
    setTab(id) {
      tab = id;
      for (const [k, b] of tabBtns) { const on = k === id; b.classList.toggle('active', on); b.ariaSelected = String(on); b.tabIndex = on ? 0 : -1; }
      for (const [k, p] of tabPanels) p.hidden = k !== id;
      container.classList.remove('collapsed');
    },
    get tab() { return tab; },
    setDev(on) {
      document.body.classList.toggle('dev', on);
      devBtn.ariaPressed = String(on);
      devBtn.classList.toggle('on', on);
      tabBtns.get('advanced').hidden = !on;
    },
    openOnboarding(ranges, cur) { ob.open(ranges, cur); },
    closeOnboarding() { ob.close(); },
    setHint(on) { hint.classList.toggle('on', on); },
  };
}
