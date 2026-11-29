// Side panel: sex toggle, height / weight inputs, one slider per measurement in bodies.json,
// readouts, the animation control and buttons. Holds no body state; every user action is
// reported through the handlers.

import { CLIPS } from './animation.js';

const STEP = 0.5;

const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) node.append(c);
  return node;
};

const snap = (v) => Math.round(v / STEP) * STEP;
const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

const TOOLTIPS = {
  upperArm: 'ANSUR II measures the biceps flexed; the mannequin arm is relaxed.',
  armLength: 'Shoulder point (acromion) to wrist.',
  legLength: 'Inseam: crotch to floor.',
  headWidth: 'Scales the whole head; set as head breadth above the ears (ANSUR).',
};

/**
 * One labelled range + number row. `onValue(v)` fires on every change (already clamped/snapped
 * on commit). Returns { row, set(v), tools } where `tools` is a slot for extra controls.
 */
function sliderRow({ id, label, unit, min, max, value, onValue }) {
  const inputId = `in-${id}`;
  const range = el('input', { type: 'range', id: inputId, min, max, step: STEP, value });
  const number = el('input', {
    type: 'number', min, max, step: STEP, value: fmt(value), className: 'num',
    ariaLabel: `${label} (${unit})`,
  });
  const tools = el('span', { className: 'tools' });
  const extra = el('span', { className: 'extra' });
  const labelEl = el('label', { htmlFor: inputId, textContent: label });
  if (TOOLTIPS[id]) labelEl.title = TOOLTIPS[id];
  const row = el('div', { className: 'row' }, [
    el('div', { className: 'row-top' }, [
      labelEl, extra, tools,
      el('span', { className: 'value' }, [number, el('span', { className: 'unit', textContent: unit })]),
    ]),
    range,
  ]);
  row.dataset.id = id;
  const set = (v, fromNumber = false) => {
    range.value = v;
    if (!fromNumber) number.value = fmt(v);
  };
  range.addEventListener('input', () => {
    const v = Number(range.value);
    set(v);
    onValue(v);
  });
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
  return { row, set, tools, extra };
}

/** Compact clip picker (None + CLIPS) and a play / pause toggle. */
function animationRow(h) {
  const opts = [{ id: null, label: 'None' }, ...CLIPS];
  const btns = opts.map((c) => {
    const b = el('button', { type: 'button', className: 'seg', textContent: c.label,
      title: c.id ? `Play “${c.label}”` : 'Rest pose (A-pose)' });
    b.dataset.clip = c.id ?? '';
    b.addEventListener('click', () => h.onClip(c.id));
    return b;
  });
  const play = el('button', { type: 'button', className: 'play', ariaLabel: 'Pause' });
  play.addEventListener('click', () => h.onPlay());
  const soft = el('input', { type: 'checkbox', checked: true });
  soft.addEventListener('change', () => h.onSoft(soft.checked));
  const softLabel = el('label', { className: 'soft', title: 'Soft tissue (belly, chest, hips, thighs, upper arms) lags and settles while moving' },
    [soft, el('span', { textContent: 'Soft motion' })]);
  const row = el('div', { className: 'anim' }, [
    el('span', { className: 'anim-label', textContent: 'Animation' }),
    softLabel,
    el('div', { className: 'segmented clips', role: 'group', ariaLabel: 'Animation clip' }, btns),
    play,
  ]);
  return {
    row,
    setSoft(on) { soft.checked = on; },
    set({ clip, playing }) {
      for (const b of btns) b.classList.toggle('active', b.dataset.clip === (clip ?? ''));
      play.textContent = playing ? '❚❚' : '▶';
      play.ariaLabel = playing ? 'Pause' : 'Play';
      play.title = playing ? 'Pause' : 'Play';
      play.disabled = !clip;
    },
    enable(on) { row.hidden = !on; },
  };
}

/**
 * @param {HTMLElement} container
 * @param {{ onSex(sex), onInput(id, v), onMeasure(id, v), onRevert(id), onReestimate(), onReset(),
 *   onClip(id|null), onPlay(), onSoft(on) }} h
 */
export function createPanel(container, h) {
  container.replaceChildren();
  const sexBtns = ['female', 'male'].map((sex) => {
    const b = el('button', { type: 'button', className: 'seg', textContent: sex === 'female' ? 'Female' : 'Male' });
    b.dataset.sex = sex;
    b.addEventListener('click', () => h.onSex(sex));
    return b;
  });
  const inputs = el('section', { className: 'group inputs' });
  const clothing = el('section', { className: 'group clothing', hidden: true }); // WP17, filled by garmentUi.js
  const measures = el('section', { className: 'group measures' });
  const stature = el('div', { className: 'readout stature' });
  const warning = el('div', { className: 'readout warning', hidden: true });
  const error = el('div', { className: 'error', hidden: true, role: 'alert' });
  const status = el('p', { className: 'status' });
  const reestimate = el('button', { type: 'button', className: 'btn secondary', textContent: 'Re-estimate all' });
  const reset = el('button', { type: 'button', className: 'btn primary', textContent: 'Reset' });
  reestimate.addEventListener('click', () => h.onReestimate());
  reset.addEventListener('click', () => h.onReset());

  const scroll = el('div', { className: 'panel-scroll' }, [
    el('header', { className: 'panel-header' }, [
      el('h1', { textContent: 'MyCloset' }),
      el('div', { className: 'segmented', role: 'group', ariaLabel: 'Sex' }, sexBtns),
    ]),
    error,
    inputs,
    clothing,
    el('h2', { className: 'group-title', textContent: 'Measurements (cm)' }),
    measures,
    stature,
    warning,
  ]);
  const anim = animationRow(h);
  anim.enable(false);
  container.append(scroll, el('footer', { className: 'panel-footer' }, [
    anim.row, el('div', { className: 'buttons' }, [reestimate, reset]), status,
  ]));

  let rows = new Map();
  let derived = new Map();
  let bmiEl = null;

  return {
    clothingSlot: clothing,
    /** Rebuild the rows for one body. `cfg` = { sex, height:{min,max}, weight:{min,max}, sliders } */
    build(cfg, state) {
      for (const b of sexBtns) b.classList.toggle('active', b.dataset.sex === cfg.sex);
      rows = new Map();
      const hRow = sliderRow({ id: 'height', label: 'Height', unit: 'cm', ...cfg.height,
        value: state.heightCm, onValue: (v) => h.onInput('height', v) });
      const wRow = sliderRow({ id: 'weight', label: 'Weight', unit: 'kg', ...cfg.weight,
        value: state.weightKg, onValue: (v) => h.onInput('weight', v) });
      bmiEl = el('span', { className: 'bmi' });
      wRow.extra.append(bmiEl);
      rows.set('height', hRow);
      rows.set('weight', wRow);
      inputs.replaceChildren(hRow.row, wRow.row);
      measures.replaceChildren();
      for (const s of cfg.sliders) {
        const r = sliderRow({ ...s, value: state.values[s.id], onValue: (v) => h.onMeasure(s.id, v) });
        const tag = el('span', { className: 'tag', textContent: 'manual' });
        const revert = el('button', { type: 'button', className: 'revert', textContent: '↺',
          title: 'Back to the estimate', ariaLabel: `Reset ${s.label} to the estimate` });
        revert.addEventListener('click', () => h.onRevert(s.id));
        r.tools.append(tag, revert);
        rows.set(s.id, r);
        measures.append(r.row);
      }
      // Read-only derived lines (WP12: "Bust: xx.x cm" after Chest / Breasts), placed after a row.
      derived = new Map();
      for (const d of cfg.derived ?? []) {
        const value = el('span', { className: 'derived-value', textContent: '–' });
        const line = el('div', { className: 'readout derived', title: d.note ?? '' },
          [el('span', { textContent: `${d.label}: ` }), value, el('span', { textContent: ` ${d.unit ?? 'cm'}` })]);
        line.dataset.id = d.id;
        const after = rows.get(d.after)?.row;
        if (after) after.after(line); else measures.append(line);
        derived.set(d.id, value);
      }
    },
    setDerived(id, cm) { const v = derived.get(id); if (v) v.textContent = cm.toFixed(1); },
    setValue(id, v) { rows.get(id)?.set(v); },
    setManual(id, manual) { rows.get(id)?.row.classList.toggle('manual', manual); },
    setBmi(bmi) { if (bmiEl) bmiEl.textContent = `BMI ${bmi.toFixed(1)}`; },
    setStature(cm) { stature.textContent = `Stature on screen: ${cm.toFixed(1)} cm`; },
    /** Lines like "Hips 97.3 (asked 90.0)"; empty array hides the warning. */
    setWarning(lines) {
      warning.hidden = !lines.length;
      warning.textContent = lines.length
        ? `Outside what this body can do; closest fit: ${lines.join(', ')}.` : '';
    },
    setError(text) { error.hidden = !text; error.textContent = text || ''; },
    setStatus(text) { status.textContent = text; },
    setBusy(busy) { container.classList.toggle('busy', busy); },
    setAnimation(st) { anim.set(st); },
    setAnimationEnabled(on) { anim.enable(on); },
    setSoft(on) { anim.setSoft(on); },
  };
}
