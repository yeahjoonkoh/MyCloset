// Contact sheets of the LIVE cloth in clip poses (WP26a review aid; renderer: tools/drape_render.mjs).
// Plays clips with the live simulation exactly as test/lib/bench.mjs does (optionally behind real time,
// --rt <ms per simulated frame>) and renders the body at the pose the cloth was simulated with, plus the
// cloth, at `frames` moments spread over one cycle of each clip. One sheet per clip: a row per moment,
// columns front | left side | crotch from below (front) | seat (back) | left knee (side, close) | left
// hem / foot (close). Cloth outside in the garment colour, its inside (a back face) in a warm tint.
//
//   node tools/live_render.mjs <garment> <size> <sex> <height> <weight> <out-prefix> [--rt 50] [--clips walk,run,dance] [--frames 6] [--pw 220]
// writes <out-prefix>-<clip>.png
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { render, sheet, png, outsideFlags } from './drape_render.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const [gname, size, sex, hh, ww, out] = process.argv.slice(2);
const RT = Number(arg('--rt', 0)) / 1000, clips = arg('--clips', 'walk,run,dance').split(','), nF = Number(arg('--frames', 6)), pw = Number(arg('--pw', 220)), ph = Math.round(pw * 1.4);
const pick = arg('--views', '0,1,2,3,4,5').split(',').map(Number), zoom = Number(arg('--zoom', 1));
const garment = JSON.parse(readFileSync(`${root}/public/garments/${gname}.json`));
const { liveRig } = await import(pathToFileURL(`${root}/test/lib/clip.mjs`).href);
const { skinPositions } = await import(pathToFileURL(`${root}/test/lib/pose.mjs`).href);
const { clipName } = await import(pathToFileURL(`${root}/src/animation.js`).href);
const rig = await liveRig({ root, garment, size, sex, h: Number(hh), kg: Number(ww), opt: JSON.parse(process.env.LIVE ?? '{}'), coll: JSON.parse(process.env.COLL ?? '{}') }); // LIVE / COLL: LiveSim / Collider options (diagnosis)
const { b, inp, J, sim, P, B } = rig;
const flip = await outsideFlags(J.D.G, rig.x0, J.D.sdf);
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const clothCol = hex(garment.color ?? '#3355aa').map((v) => 0.3 + 0.7 * v);
const nm = b.boneNames, bi = (n) => nm.indexOf(n);
const at = (Bm, bone, p) => { const o = 12 * bone; return [0, 1, 2].map((r) => Bm[o + 4 * r] * p[0] + Bm[o + 4 * r + 1] * p[1] + Bm[o + 4 * r + 2] * p[2] + Bm[o + 4 * r + 3]); };
const head = (n) => [0, 1, 2].map((q) => rig.heads[3 * bi(n) + q]);
const posed = new Float64Array(inp.pos.length), drawn = Float32Array.from(inp.pos); let foldD = null;
const Bd = inp.B, H = Bd.H, yC = Bd.crotch;
let T = 0;
for (const clip of clips) {
  P.select(clip);
  const dur = P.animator.clips[clipName(clip, sex)]?.duration ?? 1.2;
  const period = Math.min(dur, clip === 'dance' ? 2.4 : dur);
  const total = 60 + Math.round(60 * (1.5 + period)), shots = new Set(Array.from({ length: nF }, (_, q) => total - 1 - Math.round((60 * period * (nF - 1 - q)) / nF)));
  const rows = [];
  let fr = 0, busyUntil = 0, tl = 0, rate = 1;
  for (let f = 0; f < total; f++) {
    if (RT) { // as bench.mjs RT: one pose in flight, a simulated frame costs RT, the page slows the scene while behind
      const back = fr + Math.max(0, busyUntil - tl) + Math.max(0, T - sim.T);
      if (back > 0.15) rate = Math.max(0.25, rate - 1 / 60); else if (back < 0.08) rate = Math.min(1, rate + 0.3 / 60);
      tl += 1 / 60; fr += rate / 60;
      if (tl >= busyUntil) { T += fr; P.step(fr, B); fr = 0; const fb = sim.frames; sim.pose(T, B); busyUntil = tl + (sim.frames - fb) * RT; }
    } else { T += 1 / 60; P.step(1 / 60, B); sim.pose(T, B); }
    if (!shots.has(f)) continue;
    const Bp = sim.Pc; // the pose the cloth was simulated with (the page draws the body that late too)
    // the body as the page draws it: rest + the self-contact corrective (fold.js), skinned
    foldD = rig.fold.compute(Bp, foldD ?? new Float32Array(3 * rig.fold.idx.length)); drawn.set(inp.pos);
    for (let q = 0; q < rig.fold.idx.length; q++) { const o = 3 * rig.fold.idx[q]; drawn[o] += foldD[3 * q]; drawn[o + 1] += foldD[3 * q + 1]; drawn[o + 2] += foldD[3 * q + 2]; }
    skinPositions(drawn, b.skinIndex, b.skinWeight, Bp, posed);
    const M = [{ P: posed, T: b.index, color: [0.93, 0.8, 0.7] }, { P: sim.c.x, T: J.D.G.mesh.triangles, color: clothCol, inside: [0.85, 0.45, 0.3], flip }];
    const hips = at(Bp, bi('Hips'), head('Hips')), crotch = at(Bp, bi('Hips'), [0, yC, Bd.zc]);
    const knee = at(Bp, bi('LeftLeg'), head('LeftLeg')), ankle = at(Bp, bi('LeftFoot'), head('LeftFoot'));
    const hemC = garment.type === 'shorts' ? at(Bp, bi('LeftUpLeg'), [head('LeftUpLeg')[0], yC - 12, head('LeftUpLeg')[2]]) : [ankle[0], ankle[1] + 4, ankle[2] + 4];
    const full = { centre: [hips[0], 0.5 * (H + 0) + hips[1] - Bd.hipsY, hips[2]], scale: ph / (H + 25) };
    const views = [
      { ...full, yaw: 0, pitch: 0 }, { ...full, yaw: 90, pitch: 0 },
      { yaw: 0, pitch: -25, centre: [crotch[0], crotch[1] + 2, crotch[2]], scale: ph / 45 },
      { yaw: 180, pitch: 0, centre: [crotch[0], crotch[1] + 9, crotch[2]], scale: ph / 50 },
      { yaw: 90, pitch: 0, centre: knee, scale: ph / 40 },
      { yaw: 30, pitch: 12, centre: hemC, scale: ph / 40 },
    ];
    if (arg('--slice')) { rows.push(section(posed, b.index, sim.c.x, J.D.G.mesh.triangles, flip, Number(arg('--slice')), crotch, pw, ph)); }
    else for (const v of pick.map((q) => views[q])) rows.push({ w: pw, h: ph, rgb: render(M, { ...v, scale: v.scale * (v === views[0] || v === views[1] ? 1 : zoom), w: pw, h: ph }) });
    const s = sim.stats();
    console.log(`${clip} f${f} t ${T.toFixed(2)} sim behind ${((T - sim.T) * 60).toFixed(1)} frames, edge x${(1 + s.maxEdgeStretch).toFixed(2)}, deep ${s.maxPenetrationCm.toFixed(2)} cm, trips ${s.trips}`);
  }
  const sh = sheet(rows, arg('--slice') ? 2 : pick.length);
  const file = `${out}-${clip}.png`;
  writeFileSync(file, png(sh.w, sh.h, sh.rgb));
  let inside = 0; for (let o = 0; o < sh.rgb.length; o += 3) if (sh.rgb[o] > 170 && sh.rgb[o + 1] < 120 && sh.rgb[o + 2] < 90) inside++; // the cloth's inside face (orange)
  console.log(`wrote ${file} (${sh.w} x ${sh.h}), inside-face pixels ${inside}`);
}

/**
 * --slice <x cm>: sagittal section (plane x = const, posed space; y up, the wearer's front to the right)
 * around the crotch: skin outline (black), cloth (blue) with a tick along each triangle's outward normal
 * (orange), so a fold turned over shows its ticks pointing into the body.
 */
function section(P, T, X, TC, flipT, x0, centre, w, h) {
  const rgb = new Uint8Array(w * h * 3).fill(235), sc = h / 30, cy = centre[1] + 8, cz = centre[2] + 9;
  const put = (y, z, r, g, bl) => { const i = Math.round(w / 2 + (z - cz) * sc), j = Math.round(h / 2 - (y - cy) * sc); if (i < 0 || j < 0 || i >= w || j >= h) return; const o = 3 * (j * w + i); rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = bl; };
  const line = (a, b2, col) => { const n2 = Math.ceil(Math.hypot(a[0] - b2[0], a[1] - b2[1]) * sc * 2) + 1; for (let k = 0; k <= n2; k++) put(a[0] + (b2[0] - a[0]) * k / n2, a[1] + (b2[1] - a[1]) * k / n2, ...col); };
  const cut = (Q, tri, f, col, tick) => {
    for (let t = 0; t < tri.length; t += 3) {
      const v = [tri[t], tri[t + 1], tri[t + 2]], pts = [];
      for (let e = 0; e < 3; e++) { const a = 3 * v[e], c2 = 3 * v[(e + 1) % 3], xa = Q[a] - x0, xc = Q[c2] - x0; if (xa * xc > 0 || xa === xc) continue; const u = xa / (xa - xc); pts.push([Q[a + 1] + u * (Q[c2 + 1] - Q[a + 1]), Q[a + 2] + u * (Q[c2 + 2] - Q[a + 2])]); }
      if (pts.length < 2) continue;
      line(pts[0], pts[1], col);
      if (tick) { const a = 3 * v[0], b2 = 3 * v[1], c2 = 3 * v[2], ux = Q[b2] - Q[a], uy = Q[b2 + 1] - Q[a + 1], uz = Q[b2 + 2] - Q[a + 2], vx = Q[c2] - Q[a], vy = Q[c2 + 1] - Q[a + 1], vz = Q[c2 + 2] - Q[a + 2];
        let ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(uy * vz - uz * vy, ny, nz) || 1, sgn = f[t / 3] ? 1 : -1; ny *= sgn / l; nz *= sgn / l;
        const m = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2]; line(m, [m[0] + 0.5 * ny, m[1] + 0.5 * nz], [230, 110, 40]); }
    }
  };
  cut(P, T, null, [20, 20, 20], false);
  cut(X, TC, flipT, [40, 70, 200], true);
  return { w, h, rgb };
}
