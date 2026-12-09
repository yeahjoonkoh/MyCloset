// Flat pattern view (WP19): an overlay over the 3D viewport showing the selected size's pattern
// sheet (patternSvg.js), with toggles for seam allowance, mesh overlay (1 / 2 cm), compare sizes,
// seam hover / click highlighting of the partner edge with both lengths, and 1:1 SVG export.
// The 3D view keeps running underneath; closing the overlay restores it untouched.

import { draftAll } from './pattern.js';
import { buildGarmentPattern } from './patternMesh.js';
import { patternSvg, layoutSheet } from './patternSvg.js';

const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) node.append(c);
  return node;
};
const fmt = (v) => v.toFixed(2);
const EXPORT_U = 0.075; // cm per "display px" in the exported sheet (10.5 px dims -> 7.9 mm text)

/**
 * @param {HTMLElement} host   #viewport
 * @param {object} data        a garment JSON (public/garments/), any registered type
 * @param {{ size: string, onToggle?(open: boolean): void }} opt
 */
export function createPatternView(host, data, opt) {
  const drafts = draftAll(data);
  const layout = layoutSheet(drafts);
  const meshes = new Map();
  const st = { open: false, size: opt.size, mesh: false, h: data.pattern?.mesh?.target ?? 1, compare: false, allowance: true, pinned: null };
  const garmentFor = (size, h = st.h) => {
    const key = `${size}@${h}`;
    if (!meshes.has(key)) meshes.set(key, buildGarmentPattern(data, size, { h }));
    return meshes.get(key);
  };
  const draft = (size) => drafts.find((d) => d.size === size);

  const check = (label, title, key, on) => {
    const input = el('input', { type: 'checkbox', checked: on });
    input.addEventListener('change', () => { st[key] = input.checked; render(); });
    return [el('label', { className: 'soft', title }, [input, el('span', { textContent: label })]), input];
  };
  const [allowLbl, allowIn] = check('Seam allowance', 'Dashed cut line outside the sewn line', 'allowance', true);
  const [meshLbl, meshIn] = check('Mesh', 'Triangulation used for the cloth simulation (step 2)', 'mesh', false);
  const [cmpLbl, cmpIn] = check('Compare sizes', 'All six sizes nested (graded set), selected size bold', 'compare', false);
  const hSel = el('select', { className: 'pv-select', title: 'Mesh element size', ariaLabel: 'Mesh element size' },
    [...new Set([data.pattern?.mesh?.target ?? 1, data.pattern?.mesh?.coarse ?? 2])].map((h) => el('option', { value: String(h), textContent: `${h} cm` })));
  hSel.addEventListener('change', () => { st.h = Number(hSel.value); render(); });
  const exportBtn = el('button', { type: 'button', className: 'btn secondary pv-btn', textContent: 'Export SVG', title: 'Download the sheet at 1:1 (real cm)' });
  exportBtn.addEventListener('click', () => download());
  const closeBtn = el('button', { type: 'button', className: 'pv-close', textContent: '×', title: 'Close the pattern (Esc)', ariaLabel: 'Close pattern view' });
  closeBtn.addEventListener('click', () => setOpen(false));
  const title = el('div', { className: 'pv-title' });
  const stage = el('div', { className: 'pv-stage' });
  const info = el('div', { className: 'pv-info' });
  const stats = el('div', { className: 'pv-stats' });
  const root = el('section', { className: 'pv', hidden: true, ariaLabel: 'Flat sewing pattern' }, [
    el('header', { className: 'pv-bar' }, [title, allowLbl, el('span', { className: 'pv-mesh' }, [meshLbl, hSel]), cmpLbl, exportBtn, closeBtn]),
    stage,
    el('footer', { className: 'pv-foot' }, [info, stats]),
  ]);
  host.append(root);

  const seamInfo = (id) => {
    const d = draft(st.size), s = d.seams.find((x) => x.id === id);
    if (!s) return '';
    const pn = (r) => `${d.pieces[r.piece].name} ${r.edge}`;
    const isCap = s.type.startsWith('cap');
    const diff = isCap ? `cap ease ${s.diff >= 0 ? '+' : ''}${fmt(s.diff)} cm` : `difference ${fmt(Math.abs(s.diff))} cm`;
    const m = st.mesh ? garmentFor(st.size).mesh.seams.find((x) => x.id === id) : null;
    return `${s.label} · ${s.name}: ${pn(s.a)} ${fmt(s.lengthA)} cm ↔ ${pn(s.b)} ${fmt(s.lengthB)} cm · ${diff}${m ? ` · ${m.segments + 1} matched vertices each` : ''}`;
  };
  const highlight = (id) => {
    for (const n of stage.querySelectorAll('.hl')) n.classList.remove('hl');
    if (id) for (const n of stage.querySelectorAll(`[data-seam="${id}"]`)) n.classList.add('hl');
    info.textContent = id ? seamInfo(id) : 'Hover or click a coloured seam edge to see its partner and both lengths.';
    info.classList.toggle('on', Boolean(id));
  };
  stage.addEventListener('pointerover', (e) => { if (!st.pinned) highlight(e.target.closest?.('[data-seam]')?.dataset.seam ?? null); });
  stage.addEventListener('pointerleave', () => { if (!st.pinned) highlight(null); });
  stage.addEventListener('click', (e) => {
    const id = e.target.closest?.('[data-seam]')?.dataset.seam ?? null;
    st.pinned = id && id !== st.pinned ? id : null;
    highlight(st.pinned ?? id);
  });

  function render() {
    if (!st.open) return;
    const w = Math.max(200, stage.clientWidth - 16), h = Math.max(200, stage.clientHeight - 16);
    // the sheet's size depends on the annotation scale (a bottom's legend is sized for its text, u = 1 / px per cm):
    // a few fixed-point steps (a top's layout does not depend on it)
    let pxPerCm = Math.min(w / layout.w, h / layout.h);
    if (layout.legendCol !== undefined) for (let k = 0; k < 6; k++) { const Lk = layoutSheet(drafts, { u: 1 / pxPerCm, title: data.name }); pxPerCm = Math.min(w / Lk.w, h / Lk.h); }
    const g = st.mesh ? garmentFor(st.size) : null;
    const { svg } = patternSvg(drafts, st.size, { u: 1 / pxPerCm, mesh: g?.mesh, compare: st.compare, allowance: st.allowance, title: data.name });
    stage.innerHTML = svg;
    title.textContent = `${data.name} pattern · size ${st.size}`;
    const d = draft(st.size), c = d.checks;
    stats.textContent = g
      ? `Mesh ${st.h} cm: ${g.mesh.vertexCount} vertices, ${g.mesh.triangles.length / 3} triangles, min angle ${Math.min(...Object.values(g.mesh.pieces).map((p) => p.stats.minAngle)).toFixed(1)}°`
      : d.family === 'bottom'
        ? `Waist ${fmt(c.waist)} · hip ${fmt(c.hip)} · rise ${fmt(c.frontRise)} / ${fmt(c.backRise)} · inseam ${fmt(c.inseam)} · outseam ${fmt(c.outseam)} cm`
        : `Armhole ${fmt(c.armhole)} · cap ${fmt(c.cap)} (ease ${fmt(c.capEase)}) · cap height ${c.capHeight.toFixed(1)} cm`;
    hSel.disabled = !st.mesh;
    highlight(st.pinned);
  }

  function svgFor(size = st.size, o = {}) {
    const g = (o.mesh ?? st.mesh) ? garmentFor(size, o.h ?? st.h) : null;
    return patternSvg(drafts, size, { u: EXPORT_U, export: true, mesh: g?.mesh, compare: o.compare ?? st.compare, allowance: o.allowance ?? st.allowance, title: data.name }).svg;
  }
  function download() {
    const url = URL.createObjectURL(new Blob([svgFor()], { type: 'image/svg+xml' }));
    const a = el('a', { href: url, download: `${data.id}-${st.size}-pattern.svg` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function setOpen(on) {
    st.open = on;
    root.hidden = !on;
    if (on) render();
    opt.onToggle?.(on);
  }
  const onKey = (e) => { if (st.open && e.key === 'Escape') setOpen(false); };
  window.addEventListener('keydown', onKey);
  let rz = 0;
  const ro = new ResizeObserver(() => { cancelAnimationFrame(rz); rz = requestAnimationFrame(render); });
  ro.observe(stage);

  return {
    get state() { return { ...st }; },
    get open() { return st.open; },
    setOpen, toggle: () => setOpen(!st.open),
    /** Remove the overlay (the garment was swapped for another product). */
    destroy() { window.removeEventListener('keydown', onKey); ro.disconnect(); root.remove(); },
    setSize(id) { if (id !== st.size) { st.size = id; st.pinned = null; render(); } },
    set(o) {
      for (const k of ['mesh', 'compare', 'allowance', 'h']) if (o[k] !== undefined) st[k] = o[k];
      meshIn.checked = st.mesh; cmpIn.checked = st.compare; allowIn.checked = st.allowance; hSel.value = String(st.h);
      if ('pinned' in o) st.pinned = o.pinned;
      render();
      return this.state;
    },
    highlight: (id) => { st.pinned = id; highlight(id); },
    draft, drafts, garment: garmentFor, svg: svgFor,
  };
}

/**
 * QA handle (window.mycloset.pattern). `setGarmentSize(id)` keeps the shirt / panel in step.
 * garment(size, h) returns the whole structure for step 2 (pieces, vertices, triangles, edge vertex
 * lists, seams as index pairs, placement hints).
 */
export function patternQa(v, setGarmentSize) {
  return {
    available: true, view: v,
    get state() { return v.state; },
    open: (on = true) => { v.setOpen(on); return v.state; },
    setSize: (id) => { setGarmentSize(id); v.setSize(id); return v.state; },
    set: (o) => v.set(o),
    highlight: (seamId) => v.highlight(seamId),
    draft: (size = v.state.size) => v.draft(size),
    garment: (size = v.state.size, h) => v.garment(size, h),
    svg: (size, o) => v.svg(size, o),
  };
}
