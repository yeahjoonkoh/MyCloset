// One sew-and-drape job with everything the page needs at the end (WP20). Pure: the worker runs
// it in chunks; node tests run it straight through. The body SDF is cached by body key.

import { Drape } from './drape.js';
import { buildSdf } from './sdf.js';
import { bindCloth, clothFit } from './bind.js';
import { edgeFields } from './fields.js';
import { garmentMeasures } from './measure.js';

let sdfCache = { key: null, sdf: null };

/** Regions of the readout: 0 chest, 1 waist, 2 hem / hips, 3 shoulders, 4 sleeves (255: none, the hood). */
export const REGIONS = ['chest', 'waist', 'hem', 'shoulders', 'sleeves'];
/**
 * Region names of a pattern's readout: a top's REGIONS; a bottom's from pattern.regions (the ones
 * measured on a pattern line: waist, hip, thigh, knee, legOpening; not the length).
 */
export function regionNames(G) {
  if (G.pattern.family !== 'bottom') return REGIONS;
  return Object.keys(G.pattern.regions).filter((k) => k === 'waist' || k === 'legOpening' || Number.isFinite(G.pattern.regions[k].y));
}
/** Bottom: each vertex in the region whose pattern line is nearest in y (waist line y = 0 at the side, leg opening = the hem). */
function bottomRegions(G, names) {
  const m = G.mesh, V = m.vertices, out = new Uint8Array(m.vertexCount), R = G.pattern.regions;
  const hem = Object.values(G.pattern.pieces)[0].levels.hem;
  const lineY = names.map((k) => (k === 'waist' ? 0 : k === 'legOpening' ? hem : R[k].y));
  for (let g = 0; g < m.vertexCount; g++) {
    const y = V[2 * g + 1];
    let best = 0;
    for (let r = 1; r < lineY.length; r++) if (Math.abs(y - lineY[r]) < Math.abs(y - lineY[best])) best = r;
    out[g] = best;
  }
  return out;
}
function vertexRegions(G) {
  if (G.pattern.family === 'bottom') return bottomRegions(G, regionNames(G));
  const m = G.mesh, V = m.vertices, out = new Uint8Array(m.vertexCount);
  const lv = G.pattern.pieces.front.levels;
  const cw = 0.5 * (lv.chest + lv.waist), wh = 0.5 * (lv.waist + lv.hem);
  for (let g = 0; g < m.vertexCount; g++) {
    const y = V[2 * g + 1];
    const kind = m.vertexKind[g];
    out[g] = kind === 2 ? 255 : kind === 1 ? 4 : y > lv.underarm ? 3 : y > cw ? 0 : y > wh ? 1 : 2;
  }
  return out;
}

export class DrapeJob {
  /** @param {{ garment, size, h, body: { pos, nrm, tris, B, key } }} req */
  constructor(req, clothOpt = undefined) {
    const { body } = req;
    const t0 = Date.now();
    // the collision mesh depends on the garment family (a bottom collides down to the floor, without the arms)
    const sdfKey = `${body.key}|${body.tris.length}`;
    if (sdfCache.key !== sdfKey || !sdfCache.sdf) sdfCache = { key: sdfKey, sdf: buildSdf(body.pos, body.nrm, body.tris, { cell: 0.5, band: 1.5 }), ms: Date.now() - t0 };
    this.sdfMs = sdfCache.ms;
    this.req = req;
    this.D = new Drape(req.garment, req.size, body, { h: req.h, sdf: sdfCache.sdf, cloth: clothOpt });
    this.mesh = { n: this.D.cloth.n, triangles: this.D.G.mesh.triangles, rep: this.D.cloth.rep, fields: edgeFields(this.D.G), vertexPiece: this.D.G.mesh.vertexPiece,
      vertexKind: this.D.G.mesh.vertexKind, pieceOrder: this.D.G.mesh.pieceOrder, uv: this.D.G.mesh.vertices };
  }

  get done() { return this.D.done; }
  get progress() { return this.D.progress; }
  get phase() { return this.D.phase; }
  advance(frames) { return this.D.advance(frames); }
  positions() { return this.D.positions(); }

  /** Final products: binding, fit, numbers. */
  finish() {
    const D = this.D, c = D.cloth, body = this.req.body;
    const t0 = Date.now();
    const vk = D.G.mesh.vertexKind, longSleeve = D.G.pattern.params.sleeve > 40;
    // body, hood and leg panels (kind 3) bind to the torso / legs / neck (class 0); sleeves to the upper arm too, long sleeves also to the forearm / hand
    const bind = bindCloth(c.x, c.n, body.pos, body.tris, (i, k) => (vk[i] !== 1 ? k === 0 : k < (longSleeve ? 3 : 2)), body.triClass);
    const fit = clothFit(c, D.sdf, bind.dist);
    const names = regionNames(D.G);
    const reg = vertexRegions(D.G), maxS = new Float64Array(names.length), sumS = new Float64Array(names.length), cnt = new Float64Array(names.length);
    for (let k = 0; k < reg.length; k++) { if (reg[k] === 255) continue; const e = fit.strain[k]; maxS[reg[k]] = Math.max(maxS[reg[k]], e); sumS[reg[k]] += e; cnt[reg[k]]++; }
    const pen = D.penetration();
    let maxSeamGap = 0;
    for (let q = 0; q < c.pairs.length; q += 2) { const a = c.pairs[q], b = c.pairs[q + 1]; maxSeamGap = Math.max(maxSeamGap, Math.hypot(c.x[3 * a] - c.x[3 * b], c.x[3 * a + 1] - c.x[3 * b + 1], c.x[3 * a + 2] - c.x[3 * b + 2])); }
    let sMax = 0, sSum = 0;
    for (let k = 0; k < reg.length; k++) { const e = fit.strain[k]; sMax = Math.max(sMax, e); sSum += e; }
    let tMax = 0;
    for (let k = 0; k < fit.tri.length; k += 2) tMax = Math.max(tMax, fit.tri[k] - 1);
    const stats = {
      size: this.req.size, h: this.req.h, particles: c.n, triangles: c.tris.length / 3,
      constraints: { stretch: c.edges.length / 2, bend: c.bends.length / 2, seamBend: c.seamBends.length / 2, seamPairs: c.pairs.length / 2 },
      ms: { ...D.ms, sdf: this.sdfMs, finish: Date.now() - t0 }, simTime: D.t, frames: D.frame,
      placement: D.placement, weldGapCm: D.weldGap, maxSeamGapCm: maxSeamGap,
      maxPenetrationCm: pen.maxDepth, insideCount: pen.inside,
      strain: { max: sMax, mean: sSum / reg.length, maxTriangle: tMax, regions: Object.fromEntries(names.map((r, i) => [r, { max: maxS[i], mean: cnt[i] ? sumS[i] / cnt[i] : 0 }])) },
      measures: garmentMeasures(D.G, c.x),
    };
    return { x: D.positions(), bind, strain: fit.strain, clear: fit.clear, stats };
  }
}
