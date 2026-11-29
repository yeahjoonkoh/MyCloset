// "Clothing" block of the panel (PLAN.md section 15, WP17): T-shirt on/off, size buttons with the
// recommended size marked (the user's pick is never changed by the recommendation), fit-map toggle
// + legend, and a compact per-region readout (ease = garment - body, verdict).

import { FIT_RAMP } from './garment.js';
import { VERDICTS, LENGTH_VERDICTS, formatSigned } from './garmentFit.js';

const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) node.append(c);
  return node;
};

const ROWS = [
  ['chest', 'Chest'], ['waist', 'Waist'], ['hem', 'Hem / hips'], ['shoulders', 'Shoulders'], ['sleeves', 'Sleeves'], ['length', 'Length'],
];
const STRAIN_TICKS = ['10 % stretch', '6 %', 'relaxed', '3 cm off', '6 cm off'];
const TIPS = {
  chest: 'Garment chest − body bust/chest girth',
  waist: 'Garment waist − body waist girth',
  hem: 'Garment hem opening − body girth where the hem falls',
  shoulders: 'Seam-to-seam width − body shoulder width (over the shoulder top); + means the seam drops onto the arm',
  sleeves: 'Sleeve opening − arm girth at the sleeve end',
  length: 'Body length − the length that would end the hem 6 cm above the crotch (along the body, front/back average)',
};

/**
 * @param {HTMLElement} slot  panel.clothingSlot
 * @param {object} garment    public/garments/<id>.json
 * @param {{ onOn(on), onSize(id), onMap(on), onPattern?(), onMode?(mode), onSkip?(), onMotion?(m) }} h
 */
export function createClothing(slot, garment, h) {
  const on = el('input', { type: 'checkbox', checked: true });
  on.addEventListener('change', () => h.onOn(on.checked));
  const map = el('input', { type: 'checkbox' });
  map.addEventListener('change', () => h.onMap(map.checked));
  const sizeBtns = garment.sizes.map((s) => {
    const b = el('button', { type: 'button', className: 'seg size', textContent: s.id, ariaLabel: `Size ${s.id}`,
      title: `${garment.name} ${s.id}: chest ${s.chest}, length ${s.length}, shoulder ${s.shoulder} cm` });
    b.dataset.size = s.id;
    b.addEventListener('click', () => h.onSize(s.id));
    return b;
  });
  const rec = el('div', { className: 'g-rec' });
  // WP20: garment mode (shell shirt / stitched + simulated pattern), status, skip, high detail
  const modeBtns = [['shell', 'Shell', 'Shirt shaped from the body surface (fast, no folds)'], ['stitched', 'Stitched', 'The sewing pattern sewn and draped by cloth simulation']].map(([id, label, title]) => {
    const b = el('button', { type: 'button', className: 'seg', textContent: label, title });
    b.dataset.mode = id;
    b.addEventListener('click', () => h.onMode?.(id));
    return b;
  });
  const skip = el('button', { type: 'button', className: 'g-skip', textContent: 'Skip', title: 'Jump to the settled result' });
  skip.addEventListener('click', () => h.onSkip?.());
  const statusText = el('span', { className: 'g-status-text' });
  const status = el('div', { className: 'g-status' }, [statusText, skip]);
  const note = el('div', { className: 'g-note' });
  // WP21: cloth motion while a clip plays (live simulation / follow the body by skinning)
  const motionBtns = [['live', 'Live', 'Simulate the sewn cloth while the body moves (swing, folds, contact)'], ['off', 'Off (follow body)', 'The draped cloth follows the body by skinning (no simulation)']].map(([id, label, title]) => {
    const b = el('button', { type: 'button', className: 'seg', textContent: label, title });
    b.dataset.motion = id;
    b.addEventListener('click', () => h.onMotion?.(id));
    return b;
  });
  const motionRow = el('div', { className: 'g-mode', hidden: true }, [
    el('span', { className: 'g-mode-label', textContent: 'Cloth motion' }),
    el('div', { className: 'segmented', role: 'group', ariaLabel: 'Cloth motion' }, motionBtns),
  ]);
  const modeRow = el('div', { className: 'g-mode', hidden: !h.onMode }, [
    el('span', { className: 'g-mode-label', textContent: 'Garment' }),
    el('div', { className: 'segmented', role: 'group', ariaLabel: 'Garment mode' }, modeBtns),
    // High detail (1 cm mesh) is not offered: at ~9,100 particles the solver does not hold the
    // garment's true size within the time budget (see docs/NOTES.md WP20); QA: setHighDetail().
  ]);
  // WP19: flat sewing pattern of the selected size (patternView.js overlay over the 3D view)
  const patternBtn = el('button', { type: 'button', className: 'btn secondary g-pattern', textContent: 'Sewing pattern',
    title: 'Show the flat sewing pattern of the selected size', ariaPressed: 'false' });
  patternBtn.addEventListener('click', () => h.onPattern?.());
  patternBtn.hidden = !h.onPattern;
  const table = el('div', { className: 'g-table' });
  const cells = {};
  for (const [id, label] of ROWS) {
    const ease = el('span', { className: 'g-ease' });
    const verdict = el('span', { className: 'g-verdict' });
    const strain = el('span', { className: 'g-strain' });
    const row = el('div', { className: 'g-row', title: TIPS[id] }, [el('span', { className: 'g-name', textContent: label }), ease, verdict, strain]);
    cells[id] = { row, ease, verdict, strain };
    table.append(row);
  }
  const ticks = el('div', { className: 'g-ticks' });
  const legend = el('div', { className: 'g-legend', hidden: true }, [
    el('div', { className: 'g-ramp', style: `background: linear-gradient(90deg, ${FIT_RAMP.join(', ')})` }), ticks,
  ]);
  let tickMode = null;
  const setTicks = (stitched) => {
    if (tickMode === stitched) return;
    tickMode = stitched;
    ticks.replaceChildren(...(stitched ? STRAIN_TICKS : VERDICTS).map((v) => el('span', { textContent: v })));
  };
  slot.replaceChildren(
    el('div', { className: 'g-head' }, [
      el('h2', { className: 'group-title', textContent: 'Clothing' }),
      el('label', { className: 'soft', title: `${garment.name} (${garment.fitType}, ${garment.gender})` }, [on, el('span', { textContent: 'T-shirt' })]),
      el('label', { className: 'soft', title: 'Colour the shirt by fit: tight (orange) to loose (blue)' }, [map, el('span', { textContent: 'Fit map' })]),
    ]),
    el('div', { className: 'segmented sizes', role: 'group', ariaLabel: 'T-shirt size' }, sizeBtns),
    modeRow, motionRow, status, note, rec, table, legend, patternBtn,
  );
  slot.hidden = false;
  setTicks(false);
  status.hidden = true;
  note.hidden = true;

  return {
    /** WP19: reflect the pattern overlay state on its button. */
    setPatternOpen(open) {
      patternBtn.ariaPressed = String(open);
      patternBtn.classList.toggle('on', open);
      patternBtn.textContent = open ? 'Close pattern' : 'Sewing pattern';
    },
    /**
     * WP20: stitched-mode state { mode, hd, status: { phase, text }, busy, clipPlaying,
     * strain: { region: { max } } | null }; WP21: motion ('live' | 'off'), fallback (reason or ''), liveText.
     */
    setStitched(st) {
      for (const b of modeBtns) b.classList.toggle('active', b.dataset.mode === st.mode);
      const on = st.mode === 'stitched';
      status.hidden = !on || !st.status.text;
      statusText.textContent = st.status.text;
      status.classList.toggle('error', st.status.phase === 'error');
      skip.hidden = !(st.busy && st.status.phase !== 'waiting');
      motionRow.hidden = !on || !h.onMotion;
      for (const b of motionBtns) b.classList.toggle('active', b.dataset.motion === (st.motion ?? 'off'));
      const live = st.motion === 'live' && !st.fallback;
      note.textContent = st.fallback ? `Cloth motion paused (${st.fallback}): the cloth follows the body${st.recovering ? ' and restarts in a moment' : ' by skinning; click Live to retry'}.`
        : live ? (st.liveText || 'Cloth motion: live simulation starts when the drape has settled.')
          : 'Cloth motion off: the draped cloth follows the body by skinning (not simulated).';
      note.classList.toggle('info', live);
      note.hidden = !on || (!st.fallback && !(st.clipPlaying || live));
      setTicks(on);
      table.classList.toggle('stitched', on && Boolean(st.strain));
      for (const [id] of ROWS) {
        const v = on ? st.strain?.[id] : null;
        cells[id].strain.textContent = v ? `${v.max.toFixed(1)} %` : '';
        cells[id].strain.title = v ? `largest fabric stretch in this region (mean ${v.mean.toFixed(1)} %)` : '';
      }
    },
    /** Refresh from Garment.report(). */
    update(r) {
      on.checked = r.on;
      map.checked = r.fitMap;
      legend.hidden = !(r.on && r.fitMap);
      for (const b of sizeBtns) {
        b.classList.toggle('active', b.dataset.size === r.size);
        b.classList.toggle('rec', b.dataset.size === r.recommended?.size);
        b.ariaLabel = `Size ${b.dataset.size}${b.dataset.size === r.recommended?.size ? ' (recommended)' : ''}`;
        b.disabled = !r.on;
      }
      rec.textContent = r.recommended ? `Recommended ${r.recommended.size}: ${r.recommended.reason}.` : '';
      table.classList.toggle('off', !r.on);
      for (const [id] of ROWS) {
        const f = r.fit?.[id];
        const c = cells[id];
        if (!f) { c.ease.textContent = '–'; c.verdict.textContent = ''; continue; }
        c.ease.textContent = `${formatSigned(f.ease)} cm`;
        c.verdict.textContent = f.verdict;
        const k = (id === 'length' ? LENGTH_VERDICTS : VERDICTS).indexOf(f.verdict);
        c.verdict.style.setProperty('--chip', FIT_RAMP[k] ?? '#ccc');
        c.verdict.classList.toggle('dark', k === 0 || k === 4);
        c.row.title = `${TIPS[id]}: ${f.garment.toFixed(1)} − ${f.body.toFixed(1)} cm`;
      }
    },
  };
}
