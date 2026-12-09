// Fit tab (step 3) and the garment part of the Advanced tab. Fit tab: the worn cart item, size picker
// with the recommended size (the user's pick is never changed by the recommendation), a visual fit
// summary (a t-shirt diagram coloured per region + one line per region in plain words), the fit
// heat-map switch and the sewing pattern. Advanced (developer mode): "show the sewing", drape status, live
// simulation numbers and the per-region ease / fabric strain numbers.

import { FIT_RAMP } from './garment.js';
import { VERDICTS, LENGTH_VERDICTS, formatSigned, isBottom } from './garmentFit.js';
import { el, segmented, toggle, ICONS } from './ui.js';

const TOP_ROWS = [
  ['shoulders', 'Shoulders'], ['chest', 'Chest'], ['waist', 'Waist'], ['hem', 'Hem / hips'], ['sleeves', 'Sleeves'], ['length', 'Length'],
];
// a bottom (pants, shorts): its own regions; labels from the garment JSON (fit.regions[id].label) where it has them
const BOTTOM_ROWS = [
  ['waist', 'Waist'], ['hip', 'Hip'], ['thigh', 'Thigh'], ['knee', 'Knee'], ['legOpening', 'Leg opening'], ['length', 'Length'],
];
const BOTTOM_TIPS = {
  waist: 'Relaxed elastic waistband − your waist girth where the band sits; it fits while it stretches up to its limit',
  hip: 'Garment hip − your hip (seat) girth',
  thigh: 'Garment thigh − your thigh girth 2.5 cm below the crotch',
  knee: 'Garment knee − your leg girth at the garment\'s knee line',
  legOpening: 'Leg opening − the girth the hem has to pass (heel to instep) or sit round (your leg at the hem)',
  length: 'Inseam − the inseam that would end the hem at the ideal height',
};
const TIPS = {
  chest: 'Garment chest − your bust / chest girth',
  waist: 'Garment waist − your waist girth',
  hem: 'Garment hem opening − your girth where the hem falls',
  shoulders: 'Seam-to-seam width − your shoulder width; + means the seam drops onto the arm',
  sleeves: 'Sleeve opening − your arm girth at the sleeve end',
  length: 'Body length − the length that would end the hem 6 cm above the crotch',
};
const STRAIN_TICKS = ['10 % stretch', '6 %', 'relaxed', '3 cm off', '6 cm off'];
const icon = (markup, cls = 'ic') => { const s = el('span', { className: cls, ariaHidden: 'true' }); s.innerHTML = markup; return s; };

const PANTS_THUMB = '<svg viewBox="0 0 64 64"><path d="M19 5h26l2.5 13L51 60H37.5L32 24l-5.5 36H13l3.5-42L19 5Z" fill="var(--tee)" stroke="rgba(0,0,0,.2)" stroke-width="1.2" stroke-linejoin="round"/><path d="M18.6 10h26.8" stroke="rgba(0,0,0,.3)" stroke-width="1.4"/><path d="M32 10v14" stroke="rgba(0,0,0,.28)" stroke-width="1.2"/><path d="M13.3 56h13.5M37.2 56h13.5" stroke="rgba(0,0,0,.22)" stroke-width="1.6"/></svg>';
const SHORTS_THUMB = '<svg viewBox="0 0 64 64"><path d="M16 12h32l4 14 4 20H37l-5-15-5 15H8l4-20 4-14Z" fill="var(--tee)" stroke="rgba(0,0,0,.2)" stroke-width="1.2" stroke-linejoin="round"/><path d="M15.6 17h32.8" stroke="rgba(0,0,0,.3)" stroke-width="1.4"/><path d="M32 17v14" stroke="rgba(0,0,0,.28)" stroke-width="1.2"/><path d="M8.7 42.5h18.6M36.7 42.5h18.6" stroke="rgba(0,0,0,.22)" stroke-width="1.6"/><path d="M27 17.5c-.5 3 0 6 1 7.5M37 17.5c.5 3 0 6-1 7.5" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="1"/></svg>';

/** Small garment picture in a colour (cart cards, Fit header): a t-shirt, a hooded zip jacket, trousers or shorts. */
export function teeThumb(color, type = 'tshirt') {
  const s = el('span', { className: 'thumb', ariaHidden: 'true' });
  s.style.setProperty('--tee', color);
  s.innerHTML = type === 'pants' ? PANTS_THUMB : type === 'shorts' ? SHORTS_THUMB : type === 'hoodie'
    ? '<svg viewBox="0 0 64 64"><path d="M22 12c1-6 5-9 10-9s9 3 10 9l10 4 6 12 4 26-7 1-5-24v30H16V31l-5 24-7-1 4-26 6-12 8-4Z" fill="var(--tee)" stroke="rgba(0,0,0,.2)" stroke-width="1.2" stroke-linejoin="round"/><path d="M22 12c2 5 6 8 10 8s8-3 10-8" fill="none" stroke="rgba(0,0,0,.3)" stroke-width="1.5"/><path d="M32 20v41" stroke="rgba(0,0,0,.45)" stroke-width="1.4"/><path d="M16 55h32M8.5 51l6.5 1M55.5 51l-6.5 1" stroke="rgba(0,0,0,.25)" stroke-width="2.4"/><rect x="47" y="21" width="5" height="6" rx="1.2" fill="#1b1d22"/></svg>'
    : '<svg viewBox="0 0 64 64"><path d="M23 9c2 4 5.5 6 9 6s7-2 9-6l11 5 8 13-8 5-4-5v28H16V27l-4 5-8-5 8-13 11-5Z" fill="var(--tee)" stroke="rgba(0,0,0,.18)" stroke-width="1.2" stroke-linejoin="round"/><path d="M23 9c2 4 5.5 6 9 6s7-2 9-6" fill="none" stroke="rgba(0,0,0,.28)" stroke-width="1.6"/></svg>';
  return s;
}

const fitLabel = (t) => ({ slim: 'Slim fit', regular: 'Regular fit', oversized: 'Oversized fit' }[t] ?? `${t} fit`);
export { fitLabel };

/** Plain-language line for a region's ease. */
function plain(id, f, bottom = false) {
  const a = Math.abs(f.ease).toFixed(1);
  if (bottom) {
    if (id === 'waist' && f.extra) {
      const p = Math.round(100 * f.extra.stretch);
      return p >= 0 ? `${p} % stretch, max ${Math.round(100 * f.extra.limit)}` : `band ${a} cm over your waist`;
    }
    if (id === 'length' && f.extra) {
      const x = f.extra, d = `${formatSigned(f.ease)} cm`;
      if (x.ref === 'knee') return `${d} · hem ${Math.round(x.hemAboveFloor - x.kneeAboveFloor)} cm over knee`;
      return `${d} · ${x.hemAboveFloor < 0.5 ? 'hem on the floor' : `hem ${Math.round(x.hemAboveFloor)} cm up`}`;
    }
    if (id === 'legOpening' && f.extra?.ref === 'heel') return f.ease >= 0 ? `${a} cm over the heel` : `${a} cm tight on the heel`;
  }
  if (id === 'length') return f.ease >= 0 ? `${a} cm longer than ideal` : `${a} cm shorter than ideal`;
  if (id === 'shoulders') return f.ease >= 0 ? `seam ${a} cm past your shoulder` : `seam ${a} cm inside your shoulder`;
  return f.ease >= 0 ? `${a} cm of room` : `stretches ${a} cm`;
}

/** Shopper version of the recommendation reason ("S would be tight at the hem"). */
function shortReason(r, bottom = false) {
  const first = r.reason.split(';')[0].replace(/\s*\([^)]*\)/g, '');
  if (/would be|even/.test(first)) return `${first[0].toUpperCase()}${first.slice(1)}.`;
  return bottom ? 'The smallest size with room at the hip and thigh and a waistband that holds.' : 'The smallest size with comfortable room at the chest.';
}

/** The fit diagram (front), one shape per region: a t-shirt, trousers ('pants') or shorts. */
function diagram(kind = 'top') {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 224 206');
  s.setAttribute('class', 'fitdia');
  s.setAttribute('role', 'img');
  s.setAttribute('aria-label', 'Fit by region');
  if (kind === 'pants' || kind === 'shorts') {
    const sh = kind === 'shorts';
    s.setAttribute('viewBox', sh ? '24 0 200 134' : '24 0 200 206');
    // outline: waistband, hips, the two legs from the crotch (112, 92) to the hems
    const out = sh ? 'M56 14H168l10 56 8 50h-56l-18-24-18 24H38l8-50 10-56Z' : 'M56 14H168l10 58-8 126h-48l-10-102-10 102H54L46 72l10-58Z';
    const hem = sh ? 120 : 198;
    const bands = sh
      ? [['waist', 14, 13], ['hip', 27, 55], ['thigh', 82, 26], ['legOpening', 108, 14]]
      : [['waist', 14, 13], ['hip', 27, 55], ['thigh', 82, 40], ['knee', 122, 40], ['legOpening', 162, 36]];
    s.innerHTML = `
      <defs><clipPath id="fd-legs-${kind}"><path d="${out}"/></clipPath></defs>
      <g clip-path="url(#fd-legs-${kind})">${bands.map(([r, y, h]) => `<rect data-region="${r}" x="40" y="${y}" width="150" height="${h}"/>`).join('')}</g>
      <path class="fd-outline" d="${out}"/>
      <path class="fd-seam" d="M56 27H168M112 27v69"/>
      <g data-region="length" class="fd-len"><path d="M212 94V${hem}M206 94h12M206 ${hem}h12"/></g>`;
    return s;
  }
  s.innerHTML = `
    <defs><clipPath id="fd-body"><path d="M62 34 88 26c6 9 13 13 22 13s16-4 22-13l26 8-4 40 2 122H64l2-122-4-40Z"/></clipPath></defs>
    <g clip-path="url(#fd-body)">
      <rect data-region="shoulders" x="40" y="10" width="140" height="40"/>
      <rect data-region="chest" x="40" y="50" width="140" height="50"/>
      <rect data-region="waist" x="40" y="100" width="140" height="50"/>
      <rect data-region="hem" x="40" y="150" width="140" height="56"/>
    </g>
    <path data-region="sleeves" d="M62 34 24 78l22 18 20-22-4-40Z"/>
    <path data-region="sleeves" d="M158 34l38 44-22 18-20-22 4-40Z"/>
    <path class="fd-outline" d="M88 26c6 9 13 13 22 13s16-4 22-13l26 8 38 44-22 18-20-22 2 122H64l2-122-20 22-22-18 38-44 26-8Z"/>
    <g data-region="length" class="fd-len"><path d="M212 26v170M206 26h12M206 196h12"/></g>`;
  return s;
}

/**
 * @param {{ fit: HTMLElement, advanced: HTMLElement }} slots
 * @param {object} garment  garment JSON (the worn item's)
 * @param {object} h  { onOn(on), onSize(id), onMap(on), onPattern?(), onSkip?(), onShowSewing?(on), onKeep(size), onBack() }
 */
export function createClothing(slots, garment, h) {
  // ---- Fit tab
  const thumbHost = el('div', { className: 'wear-thumb' });
  const wearName = el('div', { className: 'wear-name' });
  const wearSub = el('div', { className: 'wear-sub' });
  const onSw = toggle('Wear', 'Show or hide the shirt', (on) => h.onOn(on));
  const wear = el('div', { className: 'card wear' }, [thumbHost, el('div', { className: 'wear-text' }, [wearName, wearSub]), onSw.node]);

  let sizes = segmented([], () => {}, {});
  const sizeHost = el('div', { className: 'size-host' });
  const recLine = el('div', { className: 'rec-line' });
  const cartNote = el('div', { className: 'cart-note', hidden: true });
  const sizeCard = el('div', { className: 'card' }, [
    el('div', { className: 'card-title' }, [el('span', { textContent: 'Size' }), el('span', { className: 'card-hint', textContent: 'try any size — the cart is not changed' })]),
    sizeHost, recLine, cartNote,
  ]);

  let dia = diagram();
  const diaHost = el('div', { className: 'fitdia-host' }, [dia]);
  const list = el('div', { className: 'fitlist' });
  let cells = {};
  let ROWS = TOP_ROWS, tips = TIPS, bottom = false, diaKind = 'top';
  /** Fit rows (and their dev-table lines) for the garment family. */
  const buildRows = () => {
    cells = {};
    list.replaceChildren();
    for (const [id, label] of ROWS) {
      const chip = el('span', { className: 'vchip' });
      const text = el('span', { className: 'fl-text' });
      const row = el('div', { className: 'fl-row', title: tips[id] }, [el('span', { className: 'fl-dot' }), el('span', { className: 'fl-main' }, [el('span', { className: 'fl-name', textContent: label }), text]), chip]);
      row.dataset.region = id;
      row.addEventListener('pointerenter', () => dia.classList.add(`hl-${id}`));
      row.addEventListener('pointerleave', () => dia.classList.remove(`hl-${id}`));
      cells[id] = { row, chip, text };
      list.append(row);
    }
  };
  buildRows();
  const headline = el('div', { className: 'fit-head' });
  const mapSw = toggle('Fit heat-map on the avatar', 'Colour the shirt by fit: tight (orange) to loose (blue)', (on) => h.onMap(on));
  const ticks = el('div', { className: 'ramp-ticks' });
  const legend = el('div', { className: 'ramp-legend', hidden: true }, [el('div', { className: 'ramp', style: `background: linear-gradient(90deg, ${FIT_RAMP.join(', ')})` }), ticks]);
  const patternBtn = el('button', { type: 'button', className: 'btn secondary grow', title: 'Show the flat sewing pattern of the selected size', ariaPressed: 'false' }, [icon(ICONS.ruler), el('span', { className: 'pat-label', textContent: 'Sewing pattern' })]);
  patternBtn.addEventListener('click', () => h.onPattern?.());
  patternBtn.hidden = !h.onPattern;
  const fitCard = el('div', { className: 'card' }, [
    el('div', { className: 'card-title', textContent: 'How it fits' }), headline,
    el('div', { className: 'fitgrid' }, [diaHost, list]),
    el('div', { className: 'divider' }), mapSw.node, legend,
  ]);
  const back = el('button', { type: 'button', className: 'btn ghost' }, [el('span', { textContent: 'Cart' })]);
  back.addEventListener('click', () => h.onBack());
  const keep = el('button', { type: 'button', className: 'btn primary grow' });
  keep.addEventListener('click', () => h.onKeep(current.size));
  slots.fit.replaceChildren(
    el('div', { className: 'tp-scroll' }, [wear, sizeCard, fitCard, el('div', { className: 'row-btns' }, [patternBtn])]),
    el('div', { className: 'tp-foot' }, [back, keep]),
  );

  // ---- Advanced tab: garment
  const sewSw = toggle('Show sewing & draping', 'Watch the simulation frames instead of only the settled result', (on) => h.onShowSewing?.(on));
  const skip = el('button', { type: 'button', className: 'btn secondary sm', textContent: 'Skip', title: 'Jump to the settled result' });
  skip.addEventListener('click', () => h.onSkip?.());
  const statusText = el('span', { className: 'g-status-text' });
  const status = el('div', { className: 'g-status' }, [statusText, skip]);
  const note = el('div', { className: 'g-note' });
  const recFull = el('div', { className: 'dev-line' });
  const table = el('div', { className: 'g-table' });
  let dev = {};
  const buildTable = () => {
    dev = {};
    table.replaceChildren();
    for (const [id, label] of ROWS) {
      const ease = el('span', { className: 'g-ease' });
      const strain = el('span', { className: 'g-strain' });
      table.append(el('span', { className: 'g-name', textContent: label }), ease, strain);
      dev[id] = { ease, strain };
    }
  };
  buildTable();
  slots.advanced.replaceChildren(el('div', { className: 'card' }, [
    el('div', { className: 'card-title', textContent: 'Garment simulation' }),
    sewSw.node, status, note,
    el('div', { className: 'card-title sub', textContent: 'Ease (cm) · max fabric stretch' }), table, recFull,
  ]));

  let current = { size: null, cartSize: null };
  let item = null;
  const setTicks = (stitched) => ticks.replaceChildren(...(stitched ? STRAIN_TICKS : VERDICTS).map((v) => el('span', { textContent: v })));
  setTicks(true);

  const api = {
    /** Rebuild the size buttons for a garment JSON (cart items can have their own charts). */
    setData(data) {
      // rows, tips and diagram of the garment's family (a top / a bottom: pants or shorts)
      const wasBottom = bottom, kind = isBottom(data) ? data.type : 'top';
      bottom = isBottom(data);
      if (bottom !== wasBottom) {
        ROWS = bottom ? BOTTOM_ROWS.filter(([id]) => data.fit?.regions?.[id]) : TOP_ROWS;
        tips = bottom ? BOTTOM_TIPS : TIPS;
        buildRows(); buildTable();
      } else if (bottom) {
        const want = BOTTOM_ROWS.filter(([id]) => data.fit?.regions?.[id]);
        if (want.map((r) => r[0]).join() !== ROWS.map((r) => r[0]).join()) { ROWS = want; buildRows(); buildTable(); }
      }
      if (kind !== diaKind) { diaKind = kind; dia = diagram(kind); diaHost.replaceChildren(dia); }
      onSw.node.title = bottom ? 'Show or hide the garment' : 'Show or hide the shirt';
      // region names from the garment (a hoodie: "Waistband", "Cuffs"; a bottom: all its labels) where it has its own
      for (const [id, label] of ROWS) {
        const own = data.type === 'hoodie' || bottom ? data.fit?.regions?.[id]?.label : null;
        cells[id].row.querySelector('.fl-name').textContent = own ?? label;
      }
      const title = (s) => (bottom ? `${data.name} ${s.id}: waist ${s.waist} (relaxed), hip ${s.hip}, inseam ${s.inseam} cm` : `${data.name} ${s.id}: chest ${s.chest}, length ${s.length}, shoulder ${s.shoulder} cm`);
      sizes = segmented(data.sizes.map((s) => [s.id, s.id, title(s)]), (id) => h.onSize(id), { label: 'Size', cls: 'sizes full' });
      sizeHost.replaceChildren(sizes.node);
    },
    /** The worn cart item and its size in the cart. */
    setItem(it, cartSize) {
      item = it;
      current.cartSize = cartSize;
      thumbHost.replaceChildren(teeThumb(it.color, it.garment?.type));
      wearName.textContent = it.name;
      wearSub.textContent = `${it.colorName} · ${fitLabel(it.fitType)}`;
      api._weight();
    },
    /** Estimated garment weight of the selected size, when the garment data has one. */
    _weight() {
      if (!item) return;
      const w = item.garment?.sizes?.find((x) => x.id === current.size)?.weightG;
      wearSub.textContent = `${item.colorName} · ${fitLabel(item.fitType)}${w ? ` · ≈ ${w} g (${current.size})` : ''}`;
      wearSub.title = w ? 'Estimated garment weight (fabric area x fabric weight + rib, zip and trims)' : '';
    },
    setCartSize(s) { current.cartSize = s; api._foot(); },
    _foot() {
      const s = current.size, c = current.cartSize;
      keep.disabled = s === c;
      keep.replaceChildren(s === c ? icon(ICONS.check) : '', el('span', { textContent: s === c ? `${s} is in your cart` : `Keep ${s} in cart` }));
    },
    setPatternOpen(open) {
      patternBtn.ariaPressed = String(open);
      patternBtn.classList.toggle('on', open);
      patternBtn.querySelector('.pat-label').textContent = open ? 'Close pattern' : 'Sewing pattern';
    },
    /** Advanced: stitched-mode state (see Stitched). */
    setStitched(st) {
      status.hidden = !st.status.text;
      statusText.textContent = st.status.text;
      status.classList.toggle('error', st.status.phase === 'error');
      skip.hidden = !(st.busy && st.status.phase !== 'waiting');
      sewSw.set(st.showSewing);
      note.textContent = `${st.liveText || 'Live simulation starts when the drape has settled.'}${st.restarts ? ` · ${st.restarts} watchdog restart${st.restarts > 1 ? 's' : ''}` : ''}`;
      setTicks(true);
      for (const [id] of ROWS) {
        const v = st.strain?.[id];
        dev[id].strain.textContent = v ? `${v.max.toFixed(1)} %` : '–';
      }
    },
    /** Refresh from Garment.report(). */
    update(r) {
      onSw.set(r.on);
      mapSw.set(r.fitMap);
      legend.hidden = !(r.on && r.fitMap);
      current.size = r.size;
      sizes.set(r.size);
      api._weight();
      const rec = r.recommended?.size;
      for (const b of sizes.btns) {
        const isRec = b.dataset.id === rec;
        b.classList.toggle('rec', isRec);
        b.ariaLabel = `Size ${b.dataset.id}${isRec ? ' (recommended)' : ''}`;
        b.disabled = !r.on;
      }
      recLine.replaceChildren(...(r.recommended ? [icon(ICONS.sparkle, 'rec-ic'), el('span', {}, [el('span', { textContent: 'We recommend ' }), el('b', { textContent: rec }), el('span', { textContent: ` for you. ${shortReason(r.recommended, bottom)}` })])] : []));
      recFull.textContent = r.recommended ? `Recommendation: ${r.recommended.size}: ${r.recommended.reason}.` : '';
      const c = current.cartSize;
      cartNote.hidden = !rec || !c || c === rec;
      if (!cartNote.hidden) {
        const sw = el('button', { type: 'button', className: 'link', textContent: `Switch to ${rec}` });
        sw.addEventListener('click', () => { h.onSize(rec); });
        cartNote.replaceChildren(el('span', { textContent: `Your cart has ${c}. ` }), sw);
      }
      const tight = [], snug = [];
      for (const [id] of ROWS) {
        const f = r.fit?.[id];
        const cell = cells[id];
        const shapes = dia.querySelectorAll(`[data-region="${id}"]`);
        if (!f) { cell.text.textContent = '–'; cell.chip.textContent = ''; for (const s of shapes) s.style.removeProperty('--fc'); continue; }
        const k = (id === 'length' ? LENGTH_VERDICTS : VERDICTS).indexOf(f.verdict);
        const col = FIT_RAMP[k] ?? '#ccc';
        cell.chip.textContent = f.verdict;
        cell.chip.style.setProperty('--chip', col);
        cell.chip.classList.toggle('dark', k === 0 || k === 4);
        cell.row.style.setProperty('--fc', col);
        cell.text.textContent = plain(id, f, bottom);
        cell.row.title = `${tips[id]}: ${f.garment.toFixed(1)} − ${f.body.toFixed(1)} cm`;
        for (const s of shapes) s.style.setProperty('--fc', col);
        dev[id].ease.textContent = `${formatSigned(f.ease)}`;
        if (k === 0) tight.push(id);
        if (k === 1 && id !== 'length') snug.push(id);
      }
      const bad = tight.length > 0;
      const label = (id) => ({ hem: 'hem', shoulders: 'shoulders', legOpening: 'leg opening' }[id] ?? id);
      const names = tight.filter((id) => id !== 'length').map(label);
      const and = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0] ?? '');
      const msg = [names.length ? `too tight at the ${and(names)}` : '', tight.includes('length') ? 'too short' : ''].filter(Boolean).join(' and ');
      headline.className = `fit-head ${bad ? 'bad' : 'good'}`;
      headline.replaceChildren(icon(bad ? ICONS.info : ICONS.check), el('span', {
        textContent: !(bottom ? r.fit?.hip : r.fit?.chest) ? '' : bad ? `${r.size} is ${msg}.` : r.size !== rec && snug.length ? `${r.size} fits closely at the ${and(snug.map(label))}.` : `${r.size} fits you${r.size === rec ? ' — our pick' : ''}.`,
      }));
      list.classList.toggle('off', !r.on);
      api._foot();
    },
  };
  api.setData(garment);
  return api;
}
