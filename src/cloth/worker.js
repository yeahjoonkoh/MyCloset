// Web Worker for the cloth (WP20 sew-and-drape, WP21 live simulation). Positions in cm.
//   main -> worker  { type: 'drape', job, garment, size, h, body: { key, pos, nrm, tris, triClass, B }, live }
//                   { type: 'skip', job }      stop sending frames, finish as fast as possible
//                   { type: 'cancel' }         drop the running job (and the live simulation)
//                   { type: 'live-start', job, SI, SW, skin: { index, weight }, names, heads, opt }
//                   { type: 'pose', job, T, B, teleport, recycle }   one per displayed frame (at most one in flight)
//                   { type: 'live-config', opt }   QA: { adapt, substeps, inject }
//                   { type: 'live-stop' }
//   worker -> main  { type: 'start', job, mesh: { n, triangles, rep, fields, vertexPiece } }
//                   { type: 'frame', job, phase, progress, x }        (live sewing only, ~25 per second)
//                   { type: 'progress', job, phase, progress }       (not live: progress only, ~8 per second)
//                   { type: 'done', job, x, bind, strain, clear, cover, stats }
//                   { type: 'live-ready', job, info } / { type: 'live-error', job, message }
//                   { type: 'live', job, T, u (rest-space cloth, null if no new frame), B (returned), stats, fit? }
//                   { type: 'error', job, message }
// The drape runs in chunks of ~30 ms (MessageChannel yields). The live simulation steps when a
// pose arrives (fixed frames, see live.js) and answers every pose message, so the page always has
// one message in flight and the poses never queue up.

import { DrapeJob } from './job.js';
import { Collider } from './collider.js';
import { LiveSim } from './live.js';
import { LiveFit } from './liveFit.js';
import { SkinFold } from './fold.js';
import { freeEdgeDist } from './fields.js';
import { loadClothWasm, homeCloth } from './wasm.js';
import clothWasmUrl from '../../wasm/cloth.wasm?url';

// WebAssembly solver kernels (wasm/cloth.c): compiled once; every drape's cloth is homed in its own
// instance (wasm.js). Until it is ready, or without WebAssembly, the JS kernels run.
let wasmOn = true;
loadClothWasm(clothWasmUrl).then((ok) => { wasmOn = ok; });

let cur = null;      // { id, job, live }
let last = null;     // finished drape: { id, job, x0, coverIdx }
let live = null;     // { id, sim, fit, frames, pool }
let timer = null;
const colliders = new Map(); // body key -> Collider (two bodies at most)
const chan = new MessageChannel(); // yields without the 4 ms setTimeout clamp
const later = () => { timer = true; chan.port2.postMessage(0); };
const FIT_EVERY = 6; // frames between live fit-map / cover updates

const tick = () => {
  timer = null;
  if (!cur) return;
  const { id, job } = cur;
  try {
    const t0 = performance.now();
    while (!job.done && performance.now() - t0 < 30) job.advance(1);
    if (job.done) {
      const r = job.finish();
      const coverIdx = [];
      for (let i = 0; i < r.cover.length; i++) if (r.cover[i] > -100) coverIdx.push(i);
      last = { id, job, x0: Float32Array.from(r.x), coverIdx: Int32Array.from(coverIdx) };
      self.postMessage({ type: 'done', job: id, ...r }, [r.x.buffer, r.bind.tri.buffer, r.bind.bary.buffer, r.strain.buffer, r.clear.buffer, r.cover.buffer]);
      cur = null;
      return;
    }
    if (cur.live && performance.now() - (cur.sent ?? 0) > 38) {
      const x = job.positions();
      cur.sent = performance.now();
      self.postMessage({ type: 'frame', job: id, phase: job.phase, progress: job.progress, x }, [x.buffer]);
    } else if (!cur.live && performance.now() - (cur.sent ?? 0) > 120) {
      cur.sent = performance.now(); // progress only: the page shows the settled result, never the sewing
      self.postMessage({ type: 'progress', job: id, phase: job.phase, progress: job.progress });
    }
  } catch (err) {
    self.postMessage({ type: 'error', job: id, message: err.message ?? String(err) });
    cur = null;
    return;
  }
  later();
};
chan.port1.onmessage = tick;

function liveStart(m) {
  if (!last || last.id !== m.job) { self.postMessage({ type: 'live-error', job: m.job, message: 'no settled drape' }); return; }
  const t0 = performance.now();
  const job = last.job, body = job.req.body;
  let coll = colliders.get(body.key);
  if (!coll) {
    coll = new Collider(body, m.skin, m.names, m.heads, { sdf: job.D.sdf });
    colliders.set(body.key, coll);
    while (colliders.size > 2) colliders.delete(colliders.keys().next().value);
  }
  const F = job.mesh.fields, hem = [];
  for (let i = 0; i < job.D.cloth.n; i++) if (F[4 * i + 2] < 1 && job.D.cloth.rep[i] === i) hem.push(i);
  const sim = new LiveSim(job, coll, { SI: m.SI, SW: m.SW }, m.names, { ...m.opt, u0: last.x0, G: job.D.G, hem: Int32Array.from(hem), arms: body.B.arm });
  const fit = new LiveFit(job.D.cloth, freeEdgeDist(job.mesh.fields, job.D.cloth.n), body.pos, last.coverIdx, m.skin);
  if (m.opt?.adapt !== undefined) sim.adapt = Boolean(m.opt.adapt);
  const fold = new SkinFold(coll, body.pos, m.skin, m.names, m.heads);
  live = { id: m.job, sim, fit, fold, frames: 0, nb: body.pos.length / 3, pool: [] };
  self.postMessage({ type: 'live-ready', job: m.job, info: { ms: performance.now() - t0, colliderMs: coll.ms, clusters: coll.clusters.count,
    parts: coll.parts.map((p) => ({ name: p.name, triangles: p.tris, cells: p.grid?.cells ?? 0 })), foldIdx: fold.idx } });
}

function pose(m) {
  if (m.recycle && live) live.pool.push(m.recycle);
  if (!live || live.id !== m.job || cur) { self.postMessage({ type: 'live', job: m.job, T: m.T, u: null, B: m.B, stats: null }, [m.B.buffer]); return; }
  const L = live, sim = L.sim;
  const before = sim.frames, resets = sim.resets;
  sim.pose(m.T, m.B, m.teleport);
  const stepped = sim.frames - before, placed = sim.resets !== resets;
  let u = null;
  const tr = [m.B.buffer];
  if (stepped || placed) {
    u = L.pool.pop();
    if (!u || u.length !== 3 * sim.n) u = new Float32Array(3 * sim.n);
    sim.localize(u);
    tr.push(u.buffer);
  }
  let fit = null;
  if (stepped && (L.frames += stepped) >= FIT_EVERY) {
    L.frames = 0;
    const strain = new Float32Array(sim.n), clear = Float32Array.from(sim.coll.dmin), cover = new Float32Array(L.nb);
    const maxStrain = L.fit.strain(strain);
    L.fit.cover(sim.c.x, sim.Pc, cover);
    let mean = 0;
    for (let i = 0; i < sim.n; i++) mean += strain[i];
    fit = { strain, clear, cover, maxStrain, meanStrain: mean / sim.n };
    tr.push(strain.buffer, clear.buffer, cover.buffer);
  }
  // armpit corrective: skin flattened where arm and flank overlap (rest-space displacement per candidate vertex)
  let fold = null;
  if (stepped || placed) { fold = L.fold.compute(sim.Pc, new Float32Array(3 * L.fold.idx.length)); tr.push(fold.buffer); }
  self.postMessage({ type: 'live', job: m.job, T: sim.T, u, B: m.B, stats: sim.stats(), fit, fold }, tr);
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'pose') pose(msg);
    else if (msg.type === 'drape') {
      live = null;
      try {
        const job = new DrapeJob(msg);
        if (wasmOn && msg.wasm !== false) homeCloth(job.D.cloth, { bendCompLive: job.D.cloth.bendComp.length });
        cur = { id: msg.job, job, live: msg.live !== false };
        self.postMessage({ type: 'start', job: msg.job, mesh: job.mesh, phase: job.phase, x: job.positions() });
      } catch (err) {
        self.postMessage({ type: 'error', job: msg.job, message: err.message ?? String(err) });
        cur = null;
        return;
      }
      if (!timer) later();
    } else if (msg.type === 'skip') {
      if (cur && cur.id === msg.job) cur.live = false;
    } else if (msg.type === 'cancel') {
      cur = null; live = null;
    } else if (msg.type === 'live-start') {
      liveStart(msg);
    } else if (msg.type === 'live-stop') {
      live = null;
    } else if (msg.type === 'live-config' && live) {
      const o = msg.opt ?? {};
      if (o.adapt !== undefined) live.sim.adapt = Boolean(o.adapt);
      if (o.substeps) live.sim.substeps = o.substeps;
      if (o.inject) live.sim.inject = o.inject;
      if (o.thickness) live.sim.P.thickness = o.thickness;
      if (o.bendScale) { live.sim.P.bendScale = o.bendScale; live.sim.bendComp = Float64Array.from(live.sim.c.bendComp, (v) => v * o.bendScale); }
    }
  } catch (err) {
    self.postMessage({ type: msg.type === 'pose' || msg.type === 'live-start' ? 'live-error' : 'error', job: msg.job ?? live?.id, message: err.message ?? String(err) });
    if (msg.type === 'pose' || msg.type === 'live-start') live = null;
  }
};
