// The garment (WP20 + WP21; one type since Round 11): main-thread controller of the cloth worker.
// Watches the body / size / product, re-drapes (debounced), binds the settled cloth to the body,
// hides the covered skin and feeds the real-tension fit map. The settled cloth is always simulated
// live while the body moves (liveClient.js); there is no shell shirt and no follow-the-body mode.
// The cloth is drawn only when settled: during any re-drape it is hidden (the UI shows a fitting
// veil), and while a clip plays it stays hidden until the live simulation has dressed the new drape
// onto the moving body. If the simulation's watchdog gives up, it restarts from the settled drape
// at once (hidden the same way). Developer option showSewing: the sewing is shown, and a re-drape
// while a clip plays keeps the old cloth on the body until the new one has settled at rest.

import { ClothMesh } from './clothMesh.js';
import { clothBodyInput } from './bodyInput.js';
import { REGIONS } from './job.js';
import { LiveClient } from './liveClient.js';

const DEBOUNCE_MS = 350;
const HOLD_LIVE_MS = 650, HOLD_MAX_MS = 4000; // reveal after the live simulation has dressed the new drape

export class Stitched {
  /**
   * @param {import('../garment.js').Garment} garment @param {object} jiggle @param {() => void} onChange
   * @param {() => boolean} posed  true while the body is not in its rest pose (a clip is applied)
   */
  constructor(garment, jiggle, onChange, posed = () => false) {
    this.garment = garment;
    this.cloth = new ClothMesh(garment, jiggle);
    garment.setStitched(true); // the sewn + simulated cloth is the only garment shown
    this.onChange = onChange;
    this.posed = posed;
    this.restarts = 0;      // live-simulation restarts after a watchdog stop
    this.hd = false;
    this.showSewing = false; // false: the drape runs hidden and only the settled result is shown
    this.worker = null;
    this.jobId = 0;
    this.job = null;        // { id, k, tris, size, h, t0, live, keep }
    this.key = null;        // what the shown / running drape was made for
    this.timer = null;
    this.status = { phase: 'idle', progress: 0, text: '' };
    this.stats = null;
    this.settled = null;    // { id, k, x (rest drape, cm), cover } of the shown drape
    this.bodyKey = 0;
    this.lastFit = null;
    this.waiters = [];
    this.live = new LiveClient({
      onReady: (info) => { this.liveInfo = info; this.liveReadyAt = performance.now(); this.onChange(); },
      onFold: (d) => { if (this.liveInfo?.foldIdx && this.settled) this.garment.setFold(this.liveInfo.foldIdx, d, this.settled.k); },
      onStats: (st, fit) => this._liveStats(st, fit),
      onFail: (why) => this._fail(why),
    });
    this.liveStats = null;
  }

  setHighDetail(on) { this.hd = Boolean(on); this.onChange(); }

  /** Developer option: watch the sewing and draping frames instead of only the settled result. */
  setShowSewing(on) { this.showSewing = Boolean(on); this.onChange(); }

  /**
   * The cloth is only drawn when it is a settled result (or, while a clip plays, the old settled
   * cloth following the body until the new one is ready). Sewing / draping frames stay hidden
   * unless showSewing is on.
   */
  _vis() {
    let show;
    if (this.showSewing) show = this.job ? this.job.keep || this.job.live : Boolean(this.settled);
    else show = Boolean(this.settled) && !this.job && !this.timer && !this.holding;
    this.cloth.visible = this.garment.on && show;
  }

  /**
   * After a drape, while a clip plays, the live simulation first dresses the rest drape onto the
   * moving body (~0.5 s): the shirt stays hidden until that is done (at most HOLD_MAX_MS).
   */
  get holding() {
    if (!this.holdFrom) return false;
    const now = performance.now();
    const dressed = this.live.ready && now - (this.liveReadyAt ?? Infinity) > HOLD_LIVE_MS;
    if (dressed || now - this.holdFrom > HOLD_MAX_MS) { this.holdFrom = 0; return false; }
    return true;
  }

  /** True while any change is being draped and the shirt is hidden (the UI shows the fitting veil). */
  get pending() {
    if (!this.garment.on || this.showSewing) return false;
    return Boolean(this.job || this.timer || this.holding);
  }

  /** Start / stop the live simulation to match the garment and the shown drape. */
  _syncLive() {
    const want = this.garment.on && this.settled && !this.job;
    if (want && !(this.live.active && this.live.job === this.settled.id)) {
      this.live.start(this.worker, this.settled.id, this.cloth, this.cloth.body, this.settled.k, this.garment.lastBody.heads, this.cloth.skin);
    } else if (!want && this.live.active) this._pause();
  }

  /**
   * The watchdog gave up (or the worker failed): restart the simulation from the settled drape at
   * once; the shirt is hidden (veil) until it has been dressed onto the body again.
   */
  _fail(why) {
    console.warn(`live cloth stopped: ${why}; restarting`);
    this.restarts++;
    this._pause();
    if (this.posed() && !this.showSewing) { this.holdFrom = performance.now(); this.liveReadyAt = null; }
    this._syncLive();
    this.onChange();
  }

  /** Stop simulating; the cloth goes back to the settled rest drape (the next start dresses it again). */
  _pause() {
    this.live.stop();
    this.garment.setFold(null);
    if (this.settled && !this.job) {
      this.cloth.setPositions(this.settled.x, this.settled.k);
      this.garment.setCoverOverride(this.settled.cover);
    }
  }

  /** Called every frame after the garment refresh (before the pose). */
  update() {
    const g = this.garment, p = g.cur;
    this._vis();
    if (!g.on || !p?.fit || !g.lastBody) { if (this.live.active) this._pause(); return; }
    if (p.fit !== this.lastFit) { this.lastFit = p.fit; this.bodyKey++; }
    const key = `${this.bodyKey}|${g.data.id}|${g.size}|${this.hd ? 1 : 2}`;
    if (key === this.key) {
      // same drape (e.g. the shirt was taken off and put on again): simulate it again. While a clip
      // plays the shirt stays hidden until the simulation has dressed it onto the moving body.
      if (!this.live.active && this.settled && !this.job && !this.timer) {
        if (this.posed() && !this.showSewing) { this.holdFrom = performance.now(); this.liveReadyAt = null; }
        this._syncLive();
        this.onChange();
      }
      return;
    }
    this.key = key;
    clearTimeout(this.timer);
    const first = !this.settled && !this.job;
    this.live.stop(); // the cloth is hidden until the new drape is done (showSewing: it follows the body)
    this.garment.setFold(null);
    if (this.settled && !this.job) this.cloth.setPositions(this.settled.x, this.settled.k);
    this.holdFrom = 0;
    if (!this.showSewing) this.garment.setCoverOverride(null); // the old cloth is hidden: no holes in the skin
    this.timer = setTimeout(() => this._start(), first ? 0 : DEBOUNCE_MS);
    this._vis();
    this.status = { phase: 'waiting', progress: 0, text: 'Re-draping…' };
    this.onChange();
  }

  /** Called every displayed frame after the body is posed (WP21). */
  /** Time scale of the scene (1; less when the simulation cannot keep up with real time, see liveClient.js). */
  get rate() { return this.live.active && this.live.ready ? this.live.rate : 1; }

  /** Before the body gets its shown pose: the newest pose goes to the simulation. Returns the delay (s) to show the body with. */
  capture(dt) { return this.live.active ? this.live.capture(dt) : 0; }

  /** After the body has its shown pose (`lag` s late). */
  frame(dt, lag) { if (this.live.active) this.live.frame(dt, lag); }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => { if (!this.live.message(e.data)) this._message(e.data); };
    this.worker.onerror = (e) => { this.status = { phase: 'error', progress: 0, text: `Simulation failed: ${e.message}` }; this.job = null; this.onChange(); };
  }

  _start() {
    this.timer = null;
    // the drape is sewn at rest: while the body is still easing back to the rest pose (the page stops
    // the clip for a drape), wait for it instead of keeping the old cloth on a moving body
    if (this.posed() && !this.showSewing && (this.waitStill = (this.waitStill ?? 0) + 1) < 40) { this.timer = setTimeout(() => this._start(), 50); return; }
    this.waitStill = 0;
    const g = this.garment, p = g.cur, body = g.lastBody;
    if (!p?.fit || !body) return;
    this._ensureWorker();
    const inp = clothBodyInput(p.S, p.fit, { rest: body.rest, normals: body.normals, scale: body.scale, garment: g.data, size: g.size, heads: body.heads });
    const id = ++this.jobId, h = this.hd ? 1 : 2;
    // while the body is posed, the sewing (done at rest) is not shown: the old cloth stays on the body
    const keep = Boolean(this.settled) && this.posed() && this.cloth.body === p.mesh;
    this.job = { id, k: inp.B.k, tris: inp.tris, size: g.size, h, t0: performance.now(), live: !keep && this.showSewing, keep };
    if (!keep) this.garment.setCoverOverride(null);
    this.worker.postMessage({ type: 'drape', job: id, garment: g.data, size: g.size, h, live: this.job.live,
      body: { key: `${this.bodyKey}`, pos: inp.pos, nrm: inp.nrm, tris: inp.tris, triClass: inp.triClass, B: inp.B } });
    this.status = { phase: 'sewing', progress: 0, text: keep ? 'Re-draping at rest…' : 'Sewing…' };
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
      job.mesh = m.mesh;
      if (job.keep) return;
      this.cloth.setTopology(m.mesh, this.garment.cur.mesh);
      this.cloth.setPositions(m.x, job.k);
      this.settled = null;
      this.cloth.setFit(new Float32Array(m.mesh.n), new Float32Array(m.mesh.n));
      this._vis();
    } else if (m.type === 'progress') {
      this.status = { phase: m.phase, progress: m.progress, text: `${m.phase === 'sewing' ? 'Sewing' : 'Draping'}… ${Math.round(m.progress * 100)} %` };
      this.onChange();
    } else if (m.type === 'frame') {
      if (!job.live) return;
      this.cloth.setPositions(m.x, job.k);
      this.status = { phase: m.phase, progress: m.progress, text: `${m.phase === 'sewing' ? 'Sewing' : 'Draping'}… ${Math.round(m.progress * 100)} %` };
      this.onChange();
    } else if (m.type === 'done') {
      if (job.keep) this.cloth.setTopology(job.mesh, this.garment.cur.mesh);
      this.cloth.setPositions(m.x, job.k);
      this.cloth.bindTo(m.bind, job.tris);
      this.cloth.setFit(m.strain, m.clear);
      this.garment.setCoverOverride(m.cover);
      this.stats = { ...m.stats, wallMs: Math.round(performance.now() - job.t0) };
      this.settled = { id: job.id, k: job.k, x: m.x, cover: m.cover };
      this.job = null;
      this.liveReadyAt = null;
      this.holdFrom = this.posed() && !this.showSewing ? performance.now() : 0;
      this.liveStats = null;
      this.status = { phase: 'settled', progress: 1, text: `Draped in ${(this.stats.wallMs / 1000).toFixed(1)} s · ${m.stats.particles.toLocaleString('en')} particles` };
      this._vis();
      this._syncLive();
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

  _liveStats(st, fit) {
    const first = !this.liveStats;
    this.liveStats = st;
    if (fit) {
      this.cloth.setFit(fit.strain, fit.clear);
      this.garment.setCoverOverride(fit.cover);
      this.liveFit = { max: fit.maxStrain, mean: fit.meanStrain };
    }
    if (first || (this._statTick = (this._statTick ?? 0) + 1) % 15 === 0) this.onChange();
  }

  /** Resolves with the stats when the current / next drape has settled (QA). */
  whenSettled() {
    if (this.settled && !this.job && this.key && !this.timer) return Promise.resolve(this.stats);
    return new Promise((res) => this.waiters.push(res));
  }

  get busy() { return Boolean(this.job) || this.status.phase === 'waiting'; }

  /** Short live-simulation line for the panel ('' when not simulating). */
  get liveText() {
    const s = this.liveStats;
    if (!this.live.active) return '';
    if (!this.live.ready || !s) return 'Cloth motion: preparing the body colliders…';
    return `Cloth simulated live${s.simMsEma > 0 ? ` · ${s.simMsEma.toFixed(1)} ms/frame` : ''} · ${s.substeps} substeps${s.asleep ? ' · at rest' : ''}${this.live.rate < 0.97 ? ` · playing at ${Math.round(100 * this.live.rate)} % speed` : ''}`;
  }

  /** Per-region max / mean strain (%) for the readout. */
  regionStrain() {
    const r = this.stats?.strain?.regions;
    if (!r) return null;
    return Object.fromEntries(REGIONS.map((k) => [k, { max: 100 * r[k].max, mean: 100 * r[k].mean }]));
  }
}
