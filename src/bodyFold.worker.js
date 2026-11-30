// Worker for the body's self-contact corrective (bodyFold.js): builds the part fields of the current
// body once per body change (~1.3 s) and answers every pose with the skin displacements (cloth/fold.js).
//   main -> worker  { type: 'body', id, pos, nrm, tris, skin: { index, weight }, names, heads }
//                   { type: 'pose', id, B }          at most one in flight
//   worker -> main  { type: 'ready', id, idx }       body vertices that can be displaced
//                   { type: 'fold', id, d, B }       rest-space displacement (cm, 3 per idx entry), B returned
//                   { type: 'error', id, message }

import { buildSdf } from './cloth/sdf.js';
import { Collider } from './cloth/collider.js';
import { SkinFold } from './cloth/fold.js';

let cur = null;

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'body') {
      cur = null;
      const body = { pos: m.pos, nrm: m.nrm, tris: m.tris };
      const sdf = buildSdf(m.pos, m.nrm, m.tris, { cell: 0.5, band: 1.5 });
      const coll = new Collider(body, m.skin, m.names, m.heads, { sdf });
      const fold = new SkinFold(coll, m.pos, m.skin, m.names, m.heads);
      cur = { id: m.id, coll, fold };
      self.postMessage({ type: 'ready', id: m.id, idx: fold.idx });
    } else if (m.type === 'pose') {
      let d = null;
      if (cur && cur.id === m.id) {
        cur.coll.setPose(m.B, true);
        d = cur.fold.compute(m.B, new Float32Array(3 * cur.fold.idx.length));
      }
      self.postMessage({ type: 'fold', id: m.id, d, B: m.B }, d ? [d.buffer, m.B.buffer] : [m.B.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: err.message ?? String(err) });
  }
};
