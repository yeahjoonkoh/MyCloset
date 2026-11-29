// Web Worker for the sew-and-drape simulation (WP20). Protocol (all positions in cm):
//   main -> worker  { type: 'drape', job, garment, size, h, body: { key, pos, nrm, tris, B }, live }
//                   { type: 'skip', job }      stop sending frames, finish as fast as possible
//                   { type: 'cancel' }         drop the running job
//   worker -> main  { type: 'start', job, mesh: { n, triangles, rep, fields, vertexPiece } }
//                   { type: 'frame', job, phase, progress, x }        (live only, ~25 per second)
//                   { type: 'done', job, x, bind, strain, clear, cover, stats }
//                   { type: 'error', job, message }
// The simulation runs in chunks of ~30 ms so new messages (skip / a newer job) are seen between
// chunks (MessageChannel yields); the result does not depend on the chunking (fixed schedule of fixed steps).

import { DrapeJob } from './job.js';

let cur = null;      // { id, job, live }
let timer = null;
const chan = new MessageChannel(); // yields without the 4 ms setTimeout clamp
const later = () => { timer = true; chan.port2.postMessage(0); };

const tick = () => {
  timer = null;
  if (!cur) return;
  const { id, job } = cur;
  try {
    const t0 = performance.now();
    while (!job.done && performance.now() - t0 < 30) job.advance(1);
    if (job.done) {
      const r = job.finish();
      self.postMessage({ type: 'done', job: id, ...r }, [r.x.buffer, r.bind.tri.buffer, r.bind.bary.buffer, r.strain.buffer, r.clear.buffer, r.cover.buffer]);
      cur = null;
      return;
    }
    if (cur.live && performance.now() - (cur.sent ?? 0) > 38) {
      const x = job.positions();
      cur.sent = performance.now();
      self.postMessage({ type: 'frame', job: id, phase: job.phase, progress: job.progress, x }, [x.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', job: id, message: err.message ?? String(err) });
    cur = null;
    return;
  }
  later();
};
chan.port1.onmessage = tick;

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'drape') {
    try {
      const job = new DrapeJob(msg);
      cur = { id: msg.job, job, live: msg.live !== false };
      const mesh = job.mesh;
      self.postMessage({ type: 'start', job: msg.job, mesh, phase: job.phase, x: job.positions() });
    } catch (err) {
      self.postMessage({ type: 'error', job: msg.job, message: err.message ?? String(err) });
      cur = null;
      return;
    }
    if (!timer) later();
  } else if (msg.type === 'skip') {
    if (cur && cur.id === msg.job) cur.live = false;
  } else if (msg.type === 'cancel') {
    cur = null;
  }
};
