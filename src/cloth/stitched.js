// "Stitched" garment mode (WP20): main-thread controller of the sew-and-drape worker. Watches the
// body / size / detail, re-drapes (debounced), shows the sewing live (or skips to the result),
// then binds the settled cloth to the body (stopgap for clips: it follows by skinning, it is not
// simulated in motion), hides the covered skin and feeds the real-tension fit map.

import { ClothMesh } from './clothMesh.js';
import { clothBodyInput } from './bodyInput.js';
import { REGIONS } from './job.js';

const DEBOUNCE_MS = 350;

export class Stitched {
  /** @param {import('../garment.js').Garment} garment @param {object} jiggle @param {() => void} onChange */
  constructor(garment, jiggle, onChange) {
    this.garment = garment;
    this.cloth = new ClothMesh(garment, jiggle);
    this.onChange = onChange;
    this.mode = 'shell';
    this.hd = false;
    this.worker = null;
    this.jobId = 0;
    this.job = null;        // { id, k, tris, size, h, t0, live }
    this.key = null;        // what the shown / running drape was made for
    this.timer = null;
    this.status = { phase: 'idle', progress: 0, text: '' };
    this.stats = null;
    this.settled = false;
    this.bodyKey = 0;
    this.lastFit = null;
    this.waiters = [];
  }

  setMode(mode) {
    this.mode = mode === 'stitched' ? 'stitched' : 'shell';
    this.garment.setStitched(this.mode === 'stitched');
    this._vis();
    this.onChange();
  }

  setHighDetail(on) { this.hd = Boolean(on); this.onChange(); }

  _vis() {
    this.cloth.visible = this.mode === 'stitched' && this.garment.on && Boolean(this.job || this.settled);
  }

  /** Called every frame after the garment refresh. */
  update() {
    const g = this.garment, p = g.cur;
    this._vis();
    if (this.mode !== 'stitched' || !g.on || !p?.fit || !g.lastBody) return;
    if (p.fit !== this.lastFit) { this.lastFit = p.fit; this.bodyKey++; }
    const key = `${this.bodyKey}|${g.size}|${this.hd ? 1 : 2}`;
    if (key === this.key) return;
    this.key = key;
    clearTimeout(this.timer);
    const first = !this.settled && !this.job;
    this.timer = setTimeout(() => this._start(), first ? 0 : DEBOUNCE_MS);
    this.status = { phase: 'waiting', progress: 0, text: 'Re-draping…' };
    this.onChange();
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._message(e.data);
    this.worker.onerror = (e) => { this.status = { phase: 'error', progress: 0, text: `Simulation failed: ${e.message}` }; this.job = null; this.onChange(); };
  }

  _start() {
    this.timer = null;
    const g = this.garment, p = g.cur, body = g.lastBody;
    if (!p?.fit || !body) return;
    this._ensureWorker();
    const inp = clothBodyInput(p.S, p.fit, { rest: body.rest, normals: body.normals, scale: body.scale, garment: g.data, size: g.size });
    const id = ++this.jobId, h = this.hd ? 1 : 2;
    this.job = { id, k: inp.B.k, tris: inp.tris, size: g.size, h, t0: performance.now(), live: true };
    this.garment.setCoverOverride(null);
    this.worker.postMessage({ type: 'drape', job: id, garment: g.data, size: g.size, h, live: this.job.live,
      body: { key: `${this.bodyKey}`, pos: inp.pos, nrm: inp.nrm, tris: inp.tris, triClass: inp.triClass, B: inp.B } });
    this.status = { phase: 'sewing', progress: 0, text: 'Sewing…' };
    this.onChange();
  }

  /** Jump to the settled result (no more live frames for the running job). */
  skip() {
    if (!this.job) return;
    this.job.live = false;
    this.worker.postMessage({ type: 'skip', job: this.job.id });
    this.status = { ...this.status, text: 'Finishing…' };
    this.onChange();
  }

  _message(m) {
    const job = this.job;
    if (!job || m.job !== job.id) return;
    if (m.type === 'start') {
      this.cloth.setTopology(m.mesh, this.garment.cur.mesh);
      this.cloth.setPositions(m.x, job.k);
      this.settled = false;
      this.cloth.setFit(new Float32Array(m.mesh.n), new Float32Array(m.mesh.n));
      this._vis();
    } else if (m.type === 'frame') {
      if (!job.live) return;
      this.cloth.setPositions(m.x, job.k);
      this.status = { phase: m.phase, progress: m.progress, text: `${m.phase === 'sewing' ? 'Sewing' : 'Draping'}… ${Math.round(m.progress * 100)} %` };
      this.onChange();
    } else if (m.type === 'done') {
      this.cloth.setPositions(m.x, job.k);
      this.cloth.bindTo(m.bind, job.tris);
      this.cloth.setFit(m.strain, m.clear);
      this.garment.setCoverOverride(m.cover);
      this.stats = { ...m.stats, wallMs: Math.round(performance.now() - job.t0) };
      this.settled = true;
      this.job = null;
      this.status = { phase: 'settled', progress: 1, text: `Draped in ${(this.stats.wallMs / 1000).toFixed(1)} s · ${m.stats.particles.toLocaleString('en')} particles` };
      this._vis();
      this.onChange();
      for (const w of this.waiters.splice(0)) w(this.stats);
    } else if (m.type === 'error') {
      this.job = null;
      this.status = { phase: 'error', progress: 0, text: `Simulation failed: ${m.message}` };
      console.error(`cloth simulation: ${m.message}`);
      this.onChange();
      for (const w of this.waiters.splice(0)) w(null);
    }
  }

  /** Resolves with the stats when the current / next drape has settled (QA). */
  whenSettled() {
    if (this.settled && !this.job && this.key && !this.timer) return Promise.resolve(this.stats);
    return new Promise((res) => this.waiters.push(res));
  }

  get busy() { return Boolean(this.job) || this.status.phase === 'waiting'; }

  /** Per-region max / mean strain (%) for the readout. */
  regionStrain() {
    const r = this.stats?.strain?.regions;
    if (!r) return null;
    return Object.fromEntries(REGIONS.map((k) => [k, { max: 100 * r[k].max, mean: 100 * r[k].mean }]));
  }
}
