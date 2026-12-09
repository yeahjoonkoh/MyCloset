// Flat pattern sheet as an SVG string (WP19). Pure: works in node (export / review) and in the page
// (patternView.js puts it in the DOM). User units are real cm (export = 1:1); annotation sizes are
// given in "display px" times `u` (cm per px): on screen u = 1 / (px per cm), for export a fixed u.
// Layout is computed from all sizes (largest wins), so switching sizes or nesting them never moves
// a piece. Elements carry data-seam / data-piece / data-edge for hover highlighting.

import { add, mul, sub, norm, dist, bbox, pointAt, sliceX } from './patternGeom.js';

export const SEAM_COLORS = { shoulder: '#c2410c', side: '#2563eb', capFront: '#15803d', capBack: '#7e22ce', underarm: '#be185d',
  hoodNeckFront: '#0e7490', hoodNeckBack: '#a16207', crown: '#4d7c0f',
  outseam: '#2563eb', inseam: '#be185d', riseFront: '#15803d', riseBack: '#7e22ce' };
const INK = '#1f1f1d', MUTED = '#74746f';
const SEAM_KEY = [
  ['shoulder', 'A', 'Shoulder', 'front ↔ back'], ['side', 'B', 'Side seam', 'front ↔ back'],
  ['capFront', 'C', 'Front armhole', 'sleeve cap, front half'], ['capBack', 'D', 'Back armhole', 'sleeve cap, back half'],
  ['underarm', 'E', 'Sleeve underarm', 'front edge ↔ back edge'],
];
const HOOD_KEY = [
  ['hoodNeckFront', 'F', 'Hood to front neck', 'hood neck edge ↔ front neckline (to the zip)'],
  ['hoodNeckBack', 'G', 'Hood to back neck', 'hood neck edge ↔ back neckline'], ['crown', 'H', 'Hood crown', 'left ↔ right hood panel'],
];
const PANTS_KEY = [
  ['outseam', 'A', 'Outseam', 'front ↔ back, side of the leg'], ['inseam', 'B', 'Inseam', 'front ↔ back, inside leg'],
  ['riseFront', 'C', 'Front rise', 'left ↔ right front, centre front to crotch'], ['riseBack', 'D', 'Back rise', 'left ↔ right back, centre back to crotch'],
];
/** Bottoms: panels laid out as the garment opened flat, fronts as seen from the front, backs from the back. */
const BOTTOM_ORDER = ['frontR', 'frontL', 'backL', 'backR'];
const TAG_AT = { side: 0.5, armhole: 0.5, cap: 0.5, underarm: 0.5, shoulder: 0.5 };
const f = (v) => String(Math.round(v * 100) / 100);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * Piece origins + sheet box (cm, y up) for a set of drafts of the same garment. A bottom's legend is
 * sized for its text at the annotation scale o.u (cm per display px, as patternSvg) and o.title.
 */
export function layoutSheet(drafts, o = {}) {
  const ext = (id) => bbox(...drafts.map((d) => d.pieces[id].allowance));
  if (drafts[0].family === 'bottom') return layoutBottom(drafts, ext, o.u ?? 0.18, o.title);
  const F = ext('front'), B = ext('back'), SL = ext('sleeveL'), SR = ext('sleeveR');
  const gap = 12, top = 9;
  const org = {};
  org.front = [-F.x0, 0];
  org.back = [F.w + gap - B.x0, 0];
  const row2 = F.y0 - 9 - 4.5;                       // room for hem size tags / sleeve cap
  org.sleeveL = [-SL.x0 + 3, row2 - SL.y1];
  org.sleeveR = [org.sleeveL[0] + SL.x1 + gap - SR.x0, row2 - SR.y1];
  const bodyW = org.back[0] + B.x1;
  let right = org.sleeveR[0] + SR.x1;
  if (drafts[0].pieces.hoodL) { // hood panels next to the sleeves
    const HL = ext('hoodL'), HR = ext('hoodR');
    org.hoodL = [right + gap - HL.x0, row2 - HL.y1];
    org.hoodR = [org.hoodL[0] + HL.x1 + gap - HR.x0, row2 - HR.y1];
    right = org.hoodR[0] + HR.x1;
  }
  const legend = [right + gap, row2];
  const x1 = Math.max(bodyW, legend[0] + 50) + 4;
  const y0 = Math.min(org.sleeveL[1] + SL.y0, org.sleeveR[1] + SR.y0) - 11;
  return { org, legend, x0: -4, y0, x1, y1: top, w: x1 + 4, h: top - y0, first: 'front' };
}

/**
 * One row of leg panels (largest size wins), the legend to the right, as wide and as tall as its text
 * needs at the annotation scale u (every size's legend measured, the widest wins: switching sizes never
 * moves anything). Text widths are estimated (EM per character).
 */
function layoutBottom(drafts, ext, u, title) {
  const gap = 9, top = 9, org = {};
  let x = 0, y0 = Infinity;
  for (const [k, id] of BOTTOM_ORDER.entries()) {
    const E = ext(id);
    if (k === 2) x += gap; // a wider gap between the fronts and the backs
    org[id] = [x - E.x0, 0];
    x += E.w + gap;
    y0 = Math.min(y0, E.y0);
  }
  const legend = [x + 4, -2];
  const box = drafts.map((d) => legendBox(legendSpecBottom(d, d.size, title), u));
  const lw = Math.max(...box.map((b) => b.w)), lh = Math.max(...box.map((b) => b.h));
  const x1 = legend[0] + lw + 2;
  y0 = Math.min(y0 - 14, legend[1] - lh - 3);
  return { org, legend, legendCol: Math.max(...box.map((b) => b.col)), x0: -4, y0, x1, y1: top, w: x1 + 4, h: top - y0, first: BOTTOM_ORDER[0] };
}

const EM = 0.6; // estimated advance of an average character of the sheet's sans-serif, in em (digits ~0.55)
const textW = (s, px, u) => String(s).length * EM * px * u;

/** Bottoms: the legend's lines (header, seam key, chart rows), shared by the layout (its size) and legendBottom. */
function legendSpecBottom(d, sizeId, title) {
  const c = d.checks, A = d.params.allowance, p = d.params, gathered = (c.waistGather ?? 1) > 1;
  return {
    title: title ?? 'Trousers',
    sub: [`Size ${sizeId} · cm · sewn line solid · cut line dashed`,
      `allowance ${A.seam} (waist ${A.waist ?? A.seam}, hems ${A.legHem ?? A.hem}) · waistband ${p.waistband.width}${p.waistband.elastic ? ' elastic' : ''}`],
    chartTitle: 'Chart (finished, cm) · measured on this pattern',
    rows: [
      [gathered ? 'Waist (relaxed elastic)' : 'Waist (top edge)', c.waist, p.waist],
      ...(gathered ? [[`Top edge (casing, gathered x ${f(c.waistGather)})`, c.waistCasing, null]] : []),
      ['Hip (' + f(-d.pieces.frontR.levels.hip) + ' below waist)', c.hip, p.hip],
      ['Thigh (2.5 below crotch, one leg)', c.thigh, p.thigh], ...(p.knee !== null ? [['Knee (one leg)', c.knee, p.knee]] : []),
      ['Leg opening (one leg)', c.legOpening, p.opening], ['Front rise', c.frontRise, p.frontRise], ['Back rise', c.backRise, p.backRise],
      ['Inseam', c.inseam, p.inseam], ['Outseam (derived)', c.outseam, null],
    ].map(([name, got, want]) => [name, want === null ? f(got) : `${f(got)} / ${f(want)}`]),
    foot: `back waist raised ${f(c.backWaistRaise)} · back crotch dropped ${f(d.solve.backCrotchDrop)}`,
  };
}

/** Width / height (cm) of a bottom legend at scale u, and the x of its value column (right-aligned). */
function legendBox(L, u) {
  const row = 17 * u;
  const labelW = Math.max(...L.rows.map((r) => textW(r[0], 10.5, u))), valW = Math.max(...L.rows.map((r) => textW(r[1], 10.5, u)));
  const col = labelW + 1.2 * 10.5 * u + valW;
  const w = Math.max(textW(L.title, 15, u) * 1.08, ...L.sub.map((s) => textW(s, 10.5, u)),
    ...PANTS_KEY.map(([, , name, what]) => 30 * u + textW(`${name} · ${what}`, 10.5, u)), textW(L.chartTitle, 10.5, u) * 1.05, col, textW(L.foot, 10.5, u), 11 + textW('10 cm', 10.5, u));
  const h = row * (1.2 + 1 + 1.5 + PANTS_KEY.length + 0.6 + 1 + L.rows.length + 1.6) + 1.2 + 1; // down to the scale bar
  return { w, h, col };
}

/**
 * @param {object[]} drafts  draftAll() output (every size, chart order)
 * @param {string} sizeId    the size drawn in full
 * @param {{ u?: number, mesh?: object, compare?: boolean, allowance?: boolean, grid?: boolean, export?: boolean, title?: string }} o
 */
export function patternSvg(drafts, sizeId, o = {}) {
  const u = o.u ?? 0.18, L = layoutSheet(drafts, { u, title: o.title }), d = drafts.find((x) => x.size === sizeId);
  const X = (p, pc) => f(p[0] + (pc ? L.org[pc][0] : 0) - L.x0), Y = (p, pc) => f(L.y1 - (p[1] + (pc ? L.org[pc][1] : 0)));
  const P = (p, pc) => `${X(p, pc)} ${Y(p, pc)}`;
  const path = (curves, pc) => `M${P(curves[0][0], pc)}` + curves.map((c) => `C${P(c[1], pc)} ${P(c[2], pc)} ${P(c[3], pc)}`).join('');
  const poly = (pts, pc, close = true) => `M${pts.map((p) => P(p, pc)).join('L')}${close ? 'Z' : ''}`;
  const px = (v) => f(v * u);
  const out = [];
  const text = (p, pc, s, cls, extra = '') => out.push(`<text x="${X(p, pc)}" y="${Y(p, pc)}" class="${cls}"${extra}>${esc(s)}</text>`);
  const W = f(L.w), H = f(L.h);
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}"${o.export ? ` width="${W}cm" height="${H}cm"` : ' preserveAspectRatio="xMidYMid meet"'} font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif">`);
  out.push(`<style>
    .sheet{fill:#fff}.g1{stroke:#efefeb;stroke-width:${px(0.6)}px}.g5{stroke:#e3e3de;stroke-width:${px(0.8)}px}.g10{stroke:#d3d3cd;stroke-width:${px(1)}px}
    .cut{fill:none;stroke:${MUTED};stroke-width:${px(1)}px;stroke-dasharray:${px(5)}px ${px(3)}px}
    .fill{fill:#f7f6f2}.sewn{fill:none;stroke:${INK};stroke-width:${px(1.6)}px;stroke-linejoin:round}
    .seam{fill:none;stroke-width:${px(2.6)}px;stroke-linecap:round}.hit{fill:none;stroke:transparent;stroke-width:${px(14)}px;cursor:pointer;pointer-events:stroke}
    .hl .seam,.seam.hl{stroke-width:${px(5.5)}px}.tag.hl rect{stroke-width:${px(2.2)}px}
    .mesh{fill:none;stroke:#8f8f88;stroke-width:${px(0.45)}px;stroke-opacity:.75}.mv{stroke:none}
    .cl{stroke:${MUTED};stroke-width:${px(1)}px;stroke-dasharray:${px(10)}px ${px(3)}px ${px(2)}px ${px(3)}px}
    .grain{stroke:${INK};stroke-width:${px(1.1)}px;fill:none}.ah{fill:${INK}}
    .notch{stroke:${INK};stroke-width:${px(1.3)}px}
    .dim{stroke:#4b5563;stroke-width:${px(0.9)}px;fill:none}.dimx{stroke:#9ca3af;stroke-width:${px(0.7)}px;stroke-dasharray:${px(2)}px ${px(2)}px}.dh{fill:#4b5563}
    .grade{fill:none;stroke:#a8a29e;stroke-width:${px(0.9)}px}.grade.on{stroke:${INK}}
    text{paint-order:stroke;stroke:#fff;stroke-width:${px(3)}px;stroke-linejoin:round;fill:${INK}}
    .t-title{font-size:${px(15)}px;font-weight:650}.t-sub{font-size:${px(10.5)}px;fill:${MUTED}}.t-piece{font-size:${px(14)}px;font-weight:700;letter-spacing:.06em}
    .t-dim{font-size:${px(10.5)}px;fill:#374151;font-variant-numeric:tabular-nums}.t-cl{font-size:${px(10)}px;fill:${MUTED};font-weight:600}
    .t-tag{font-size:${px(9.5)}px;font-weight:700;fill:#fff;stroke:none}.t-grade{font-size:${px(9)}px;fill:#78716c}.t-leg{font-size:${px(10.5)}px}.t-legm{font-size:${px(10.5)}px;fill:${MUTED}}
  </style>`);
  out.push(`<rect class="sheet" x="0" y="0" width="${W}" height="${H}"/>`);
  if (o.grid !== false) {
    const g = { g1: '', g5: '', g10: '' };
    for (let x = Math.ceil(L.x0); x <= L.x1; x++) g[x % 10 === 0 ? 'g10' : x % 5 === 0 ? 'g5' : 'g1'] += `M${f(x - L.x0)} 0V${H}`;
    for (let y = Math.ceil(L.y0); y <= L.y1; y++) g[y % 10 === 0 ? 'g10' : y % 5 === 0 ? 'g5' : 'g1'] += `M0 ${f(L.y1 - y)}H${W}`;
    for (const k of ['g1', 'g5', 'g10']) out.push(`<path class="${k}" d="${g[k]}"/>`);
  }
  const seamOf = {}; // "piece.edge" -> seam
  for (const s of d.seams) { seamOf[`${s.a.piece}.${s.a.edge}`] = s; seamOf[`${s.b.piece}.${s.b.edge}`] = s; }
  const arrow = (tip, dir, size, cls) => {
    const b = sub(tip, mul(dir, size)), n = [-dir[1], dir[0]];
    return `<path class="${cls}" d="M${P(tip)}L${P(add(b, mul(n, size * 0.38)))}L${P(sub(b, mul(n, size * 0.38)))}Z"/>`;
  };
  const dim = (a, b, label, pc, { side = 1, ext = null, t = 0.5 } = {}) => {
    const A = add(a, L.org[pc]), B = add(b, L.org[pc]), dir = norm(sub(B, A)), s = 7 * u;
    if (ext) for (const [from, to] of ext) out.push(`<path class="dimx" d="M${P(add(from, L.org[pc]))}L${P(add(to, L.org[pc]))}"/>`);
    out.push(`<path class="dim" d="M${P(A)}L${P(B)}"/>`, arrow(A, mul(dir, -1), s, 'dh'), arrow(B, dir, s, 'dh'));
    const m = add(A, mul(sub(B, A), t)), vert = Math.abs(dir[1]) > 0.7;
    const at = vert ? add(m, [side > 0 ? -3.5 * u : 11 * u, 0]) : add(m, [0, side * 4.5 * u]); // rotated text extends to -x of its baseline
    out.push(`<text x="${X(at)}" y="${Y(at)}" class="t-dim" text-anchor="middle"${vert ? ` transform="rotate(-90 ${X(at)} ${Y(at)})"` : ''}>${esc(label)}</text>`);
  };

  for (const pc of Object.values(d.pieces)) {
    const id = pc.id;
    out.push(`<g data-piece="${id}">`);
    out.push(`<path class="fill" d="${poly(pc.outline, id)}"/>`);
    if (o.allowance !== false) out.push(`<path class="cut" d="${poly(pc.allowance, id)}"/>`);
    if (o.compare) {
      const hems = drafts.map((g) => (g.pieces[id].edges.find((e) => e.kind === 'hem') ?? g.pieces[id].edges[0]).points.at(-1));
      const lx = Math.max(...hems.map((h) => h[0])) + 3.2;
      for (const [k, g] of drafts.entries()) {
        out.push(`<path class="grade${g.size === sizeId ? ' on' : ''}" d="${poly(g.pieces[id].outline, id)}"/>`);
        if (id === L.first) { // size names in a column right of the largest hem corner, each at its own hem level
          out.push(`<path class="grade" d="M${P(add(hems[k], [0.4, 0]), id)}L${P([lx - 0.4, hems[k][1]], id)}"/>`);
          text([lx, hems[k][1] - 3 * u], id, g.size, 't-grade', g.size === sizeId ? ' font-weight="700" fill="#1f1f1d"' : '');
        }
      }
    }
    if (o.mesh) {
      const m = o.mesh.pieces[id], v = m.vertices, seen = new Set();
      let dd = '';
      for (let t = 0; t < m.triangles.length; t += 3) for (let k = 0; k < 3; k++) {
        const a = m.triangles[t + k], b = m.triangles[t + (k + 1) % 3], key = a < b ? a * 1e6 + b : b * 1e6 + a;
        if (seen.has(key)) continue;
        seen.add(key);
        dd += `M${P([v[2 * a], v[2 * a + 1]], id)}L${P([v[2 * b], v[2 * b + 1]], id)}`;
      }
      out.push(`<path class="mesh" d="${dd}"/>`);
    }
    const [c0, c1] = pc.centreLine ?? [[0, 0], [0, 0]];
    if (pc.centre) out.push(`<path class="cl" d="M${P(c0, id)}L${P(c1, id)}"/>`);
    if (pc.centre) text(add(c0, [0.8, -1.6 - 9 * u]), id, pc.centre === 'CF' ? 'CF' : 'CB', 't-cl');
    const [g0, g1] = pc.grainline;
    out.push(`<path class="grain" d="M${P(g0, id)}L${P(g1, id)}"/>`, arrow(add(g0, L.org[id]), [0, 1], 8 * u, 'ah'), arrow(add(g1, L.org[id]), [0, -1], 8 * u, 'ah'));
    for (const e of pc.edges) {
      const s = seamOf[`${id}.${e.id}`];
      out.push(s ? `<g data-seam="${s.id}" data-edge="${e.id}"><path class="seam" stroke="${SEAM_COLORS[s.type]}" d="${path(e.curves, id)}"/><path class="hit" d="${path(e.curves, id)}"/></g>`
        : `<path class="sewn" d="${path(e.curves, id)}"/>`);
    }
    for (const n of pc.notches) {
      const e = pc.edges.find((x) => x.id === n.edge), len = e.allowance, tan = [-n.normal[1], n.normal[0]];
      for (let k = 0; k < n.count; k++) {
        const base = add(n.at, mul(tan, (k - (n.count - 1) / 2) * 0.5));
        out.push(`<path class="notch" d="M${P(add(base, mul(n.normal, -0.15)), id)}L${P(add(base, mul(n.normal, len)), id)}"/>`);
      }
    }
    if (o.mesh) for (const e of pc.edges) {
      const s = seamOf[`${id}.${e.id}`];
      if (!s) continue;
      const m = o.mesh.pieces[id], v = m.vertices;
      out.push(`<g class="mv" fill="${SEAM_COLORS[s.type]}" data-seam="${s.id}">${m.edges[e.id].map((i) => `<circle cx="${X([v[2 * i], v[2 * i + 1]], id)}" cy="${Y([v[2 * i], v[2 * i + 1]], id)}" r="${px(1.9)}"/>`).join('')}</g>`);
    }
    for (const e of pc.edges) {
      const s = seamOf[`${id}.${e.id}`];
      if (!s) continue;
      const { p, tan } = pointAt(e.points, TAG_AT[e.kind] ?? 0.5);
      const c = add(p, mul([tan[1], -tan[0]], e.allowance + 1.2 + 7 * u)); // outside the cut line
      const w = 22 * u, h = 13 * u;
      out.push(`<g class="tag" data-seam="${s.id}" data-edge="${e.id}" style="cursor:pointer"><rect x="${X(add(c, [-w / 2, h / 2]), id)}" y="${Y(add(c, [-w / 2, h / 2]), id)}" width="${f(w)}" height="${f(h)}" rx="${f(h / 2)}" fill="${SEAM_COLORS[s.type]}" stroke="#fff" stroke-width="${px(1.2)}"/>`
        + `<text x="${X(c, id)}" y="${Y(add(c, [0, -3.4 * u]), id)}" class="t-tag" text-anchor="middle">${s.label}</text></g>`);
    }
    out.push('</g>');
  }
  if (d.family === 'bottom') {
    annotateBottom(d, { L, u, text, dim, out, P });
    legendBottom(d, { L, u, text, out, P, sizeId, o });
  } else {
    annotate(d, { L, u, text, dim, out, X, Y });
    legend(d, { L, u, text, out, P, sizeId, o });
  }
  out.push('</svg>');
  return { svg: out.join('\n'), layout: L };
}

/** Labels and key dimensions of the selected size. */
function annotate(d, { L, u, text, dim }) {
  const { front, back, sleeveL, sleeveR } = d.pieces, p = d.params;
  for (const pc of [front, back]) {
    const lx = -(pc.landmarks.C[0] + pc.landmarks.HPS[0]) / 2 + 1, ly = (pc.levels.waist + pc.levels.hem) / 2 + 3;
    text([lx, ly], pc.id, pc.name.toUpperCase(), 't-piece', ' text-anchor="middle"');
    text([lx, ly - 18 * u], pc.id, `Size ${d.size} · cut 1`, 't-sub', ' text-anchor="middle"');
    text([lx, ly - 32 * u], pc.id, 'right side up', 't-sub', ' text-anchor="middle"');
  }
  const C = front.landmarks.C, Hm = front.landmarks.H;
  dim([-C[0], C[1] - 2.5], [C[0], C[1] - 2.5], `Chest ½ ${f(p.chest / 2)} (circ. ${f(p.chest)})`, 'front');
  dim([-Hm[0], Hm[1] + 3.5], [Hm[0], Hm[1] + 3.5], `Hem ½ ${f(p.hem / 2)} (circ. ${f(p.hem)})`, 'front');
  const W = front.landmarks.W;
  dim([-W[0], W[1]], [W[0], W[1]], `Waist ½ ${f(p.waist / 2)}`, 'front');
  const hx = back.landmarks.HPS[0], SP = back.landmarks.SP;
  dim([hx, 0], [hx, -p.length], `Length ${f(p.length)} (HPS)`, 'back', { side: -1 });
  dim([-SP[0], 4], [SP[0], 4], `Shoulder ${f(p.shoulder)}`, 'back', { ext: [[[-SP[0], SP[1] + 0.6], [-SP[0], 4.8]], [[SP[0], SP[1] + 0.6], [SP[0], 4.8]]] });
  dim([-front.landmarks.HPS[0], 2.5], [front.landmarks.HPS[0], 2.5], `Neck ${f(p.neckWidth)} · drop ${f(p.dropFront)} / ${f(p.dropBack)}`, 'front',
    { ext: [[[-front.landmarks.HPS[0], 0.4], [-front.landmarks.HPS[0], 3.2]], [[front.landmarks.HPS[0], 0.4], [front.landmarks.HPS[0], 3.2]]] });
  for (const sl of [sleeveL, sleeveR]) {
    const ch = -sl.levels.bicep, B2 = p.bicep / 2, O2 = p.opening / 2, top = sl.landmarks.top, m = sl.side === 'L' ? -1 : 1;
    const ly = -ch - 1.6 - 14 * u, lx = m * B2 * 0.42; // just under the bicep line (short XS sleeves too)
    text([lx, ly], sl.id, 'SLEEVE', 't-piece', ' text-anchor="middle"');
    text([lx, ly - 16 * u], sl.id, `${sl.side === 'L' ? 'left' : 'right'} · ${d.size} · cut 1`, 't-sub', ' text-anchor="middle"');
    dim([-B2, -ch], [B2, -ch], `Bicep ${f(p.bicep)}`, sl.id, { side: -1, t: sl.side === 'L' ? 0.75 : 0.25 });
    dim([-O2, -p.sleeve - 4.6], [O2, -p.sleeve - 4.6], `Opening ${f(p.opening)}`, sl.id, { side: -1 });
    dim([top[0], 0], [top[0], -p.sleeve], `Sleeve ${f(p.sleeve)}`, sl.id, { side: m, t: 0.66 });
    text([m * B2 * 0.36, -ch + 1.3], sl.id, 'front', 't-cl', ' text-anchor="middle"');
    text([-m * B2 * 0.36, -ch + 1.3], sl.id, 'back', 't-cl', ' text-anchor="middle"');
    text([top[0], 1.2 + 4 * u], sl.id, `cap height ${f(ch)}`, 't-cl', ' text-anchor="middle"');
  }
}

/** Title block, seam key and scale bar. */
function legend(d, { L, u, text, out, P, sizeId, o }) {
  const [lx, ly] = L.legend, row = 17 * u;
  let y = ly - 1;
  text([lx, y], null, o.title ?? 'Crew-neck T-shirt', 't-title');
  y -= row * 1.2;
  const A = d.params.allowance;
  text([lx, y], null, `Size ${sizeId} · cm · sewn line solid · cut line dashed`, 't-sub');
  y -= row;
  text([lx, y], null, `allowance ${A.seam} (neck ${A.neckline}, hems ${A.hem}) · cap ease ${f(d.cap.ease)}`, 't-sub');
  y -= row * 1.5;
  for (const [type, letter, name, what] of d.pieces.hoodL ? [...SEAM_KEY, ...HOOD_KEY] : SEAM_KEY) {
    out.push(`<g data-seam-type="${type}"><rect x="${f(lx - L.x0)}" y="${f(L.y1 - y - 5.5 * u)}" width="${f(22 * u)}" height="${f(13 * u)}" rx="${f(6.5 * u)}" fill="${SEAM_COLORS[type]}"/>`
      + `<text x="${f(lx - L.x0 + 11 * u)}" y="${f(L.y1 - y + 4 * u)}" class="t-tag" text-anchor="middle">${letter}</text></g>`);
    out.push(`<text x="${f(lx - L.x0 + 30 * u)}" y="${f(L.y1 - y + 4 * u)}" class="t-leg">${esc(name)}<tspan class="t-legm"> · ${esc(what)}</tspan></text>`);
    y -= row;
  }
  y -= row * 0.6;
  out.push(`<path class="dim" d="M${P([lx, y])}L${P([lx + 10, y])}M${P([lx, y - 0.6])}L${P([lx, y + 0.6])}M${P([lx + 5, y - 0.4])}L${P([lx + 5, y + 0.4])}M${P([lx + 10, y - 0.6])}L${P([lx + 10, y + 0.6])}"/>`);
  text([lx + 11, y - 3.5 * u], null, '10 cm', 't-dim');
}

/** Bottoms: panel labels, reference lines (waistband, hip, crotch, knee), crease, key dimensions. */
function annotateBottom(d, { L, u, text, dim, out, P }) {
  const p = d.params;
  const at = (pc, y) => sliceX(pc.outline, y);
  for (const pc of Object.values(d.pieces)) {
    const id = pc.id, lv = pc.levels, wb = p.waistband.width;
    // waistband stitch line and the reference lines across the panel
    const refs = [['waistband', -wb], ['hip', lv.hip], ['crotch', lv.crotch], ...(lv.knee !== null ? [['knee', lv.knee]] : [])];
    for (const [name, y] of refs) {
      const r = at(pc, y);
      if (!r) continue;
      out.push(`<path class="${name === 'waistband' ? 'cl' : 'dimx'}" d="M${P([r[0] + 0.3, y], id)}L${P([r[1] - 0.3, y], id)}"/>`);
      if (id === L.first || id === 'backL') text([r[0] + (id === L.first ? 0.6 : 0.6), y + 0.6], id, name === 'waistband' ? `waistband ${f(wb)}${p.waistband.elastic ? ' · elastic' : ''}` : name.toUpperCase(), 't-cl');
    }
    // crease / grain label
    const [g0] = pc.grainline;
    text([g0[0] + 0.7, g0[1] - 6], id, 'crease · grain', 't-cl', ` transform="rotate(-90 ${P([g0[0] + 0.7, g0[1] - 6], id)})"`);
    const ly = lv.knee !== null ? (lv.crotch + lv.knee) / 2 : (lv.hip - wb) / 2 - 1; // shorts: between the waistband and the hip line
    const lx = 0;
    text([lx + (pc.crotchSide === '+x' ? 1.5 : -1.5), ly + 4], id, pc.name.toUpperCase(), 't-piece', ' text-anchor="middle"');
    text([lx + (pc.crotchSide === '+x' ? 1.5 : -1.5), ly + 4 - 18 * u], id, `Size ${d.size} · cut 1`, 't-sub', ' text-anchor="middle"');
    text([lx + (pc.crotchSide === '+x' ? 1.5 : -1.5), ly + 4 - 32 * u], id, 'right side up', 't-sub', ' text-anchor="middle"');
  }
  // panel widths on the right leg (front and back), lengths along the edges
  for (const id of ['frontR', 'backR']) {
    const pc = d.pieces[id], lv = pc.levels, face = pc.face;
    const rows = [['Hip', lv.hip - 1.2, lv.hip], ['Thigh', lv.thigh, lv.thigh], ...(lv.knee !== null ? [['Knee', lv.knee - 1.2, lv.knee]] : []), ['Hem', lv.hem - 3.5, lv.hem + 1e-6]];
    for (const [name, yd, ym] of rows) {
      const r = at(pc, ym);
      if (!r) continue;
      dim([r[0], yd], [r[1], yd], `${name} ${f(r[1] - r[0])}`, id, { side: -1 });
    }
    const e = (k) => pc.edges.find((x) => x.id === k);
    const lab = (edge, label, s, off) => {
      const { p: q, tan } = pointAt(edge.points, s), nrm = [tan[1], -tan[0]];
      const c0 = add(q, mul(nrm, edge.allowance + off));
      const ang = Math.atan2(-tan[1], tan[0]) * 180 / Math.PI, a = ang > 90 ? ang - 180 : ang < -90 ? ang + 180 : ang;
      const [tx, ty] = P(c0, id).split(' ');
      out.push(`<text x="${tx}" y="${ty}" class="t-dim" text-anchor="middle" transform="rotate(${f(a)} ${tx} ${ty})">${esc(label)}</text>`);
    };
    lab(e('rise'), `${face} rise ${f(e('rise').length)}`, 0.55, 3.2);
    lab(e('inseam'), `inseam ${f(e('inseam').length)}`, 0.62, 3.2);
    lab(e('outseam'), `outseam ${f(e('outseam').length)}`, 0.62, 3.2);
    lab(e('waist'), `waist ${f(e('waist').length)}`, 0.5, 3.4);
  }
}

/** Bottoms: title, seam key, chart (key dimensions), scale bar (lines from legendSpecBottom; layoutBottom sized the box). */
function legendBottom(d, { L, u, text, out, P, sizeId, o }) {
  const [lx, ly] = L.legend, row = 17 * u, S = legendSpecBottom(d, sizeId, o.title);
  let y = ly - 1;
  text([lx, y], null, S.title, 't-title');
  y -= row * 1.2;
  text([lx, y], null, S.sub[0], 't-sub');
  y -= row;
  text([lx, y], null, S.sub[1], 't-sub');
  y -= row * 1.5;
  for (const [type, letter, name, what] of PANTS_KEY) {
    out.push(`<g data-seam-type="${type}"><rect x="${f(lx - L.x0)}" y="${f(L.y1 - y - 5.5 * u)}" width="${f(22 * u)}" height="${f(13 * u)}" rx="${f(6.5 * u)}" fill="${SEAM_COLORS[type]}"/>`
      + `<text x="${f(lx - L.x0 + 11 * u)}" y="${f(L.y1 - y + 4 * u)}" class="t-tag" text-anchor="middle">${letter}</text></g>`);
    out.push(`<text x="${f(lx - L.x0 + 30 * u)}" y="${f(L.y1 - y + 4 * u)}" class="t-leg">${esc(name)}<tspan class="t-legm"> · ${esc(what)}</tspan></text>`);
    y -= row;
  }
  y -= row * 0.6;
  text([lx, y], null, S.chartTitle, 't-leg', ' font-weight="650"');
  y -= row;
  for (const [name, val] of S.rows) {
    text([lx, y], null, name, 't-legm');
    text([lx + L.legendCol, y], null, val, 't-leg', ' text-anchor="end"');
    y -= row;
  }
  text([lx, y], null, S.foot, 't-legm');
  y -= row * 1.6;
  out.push(`<path class="dim" d="M${P([lx, y])}L${P([lx + 10, y])}M${P([lx, y - 0.6])}L${P([lx, y + 0.6])}M${P([lx + 5, y - 0.4])}L${P([lx + 5, y + 0.4])}M${P([lx + 10, y - 0.6])}L${P([lx + 10, y + 0.6])}"/>`);
  text([lx + 11, y - 3.5 * u], null, '10 cm', 't-dim');
}
