// Software render of a sewn + draped garment on the still body (WP25 review aid). Plain node, no
// GPU: orthographic z-buffer rasteriser, Lambert shading, 2x supersampling, PNG written directly.
// The cloth's outside is drawn in the garment colour, its inside (a back face seen) in a warm tint,
// so a panel turned inside out or twisted round the leg shows at once.
//
//   node tools/drape_render.mjs <garment> <size> <sex> <height> <weight> <out.png> [--h 2]
//
// One contact sheet, 4 x 2 panels: front, back, left side, 3/4 front | crotch (front, from below),
// crotch from underneath (looking up, everything cut 10 cm below the crotch), seat (back, close),
// hems on the feet (3/4, left foot).
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);

/** PNG (RGB, 8 bit) from a Uint8Array w*h*3. */
export function png(w, h, rgb) {
  const raw = Buffer.alloc((3 * w + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (3 * w + 1)] = 0; Buffer.from(rgb.buffer, rgb.byteOffset + 3 * w * y, 3 * w).copy(raw, y * (3 * w + 1) + 1); }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Vertex normals (area weighted) of a triangle mesh. */
function vertexNormals(P, T, flip = null) {
  const N = new Float64Array(P.length);
  for (let t = 0, f = 0; t < T.length; t += 3, f++) {
    const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (flip && flip[f]) { nx = -nx; ny = -ny; nz = -nz; }
    for (const q of [a, b, c]) { N[q] += nx; N[q + 1] += ny; N[q + 2] += nz; }
  }
  for (let i = 0; i < N.length; i += 3) { const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1; N[i] /= l; N[i + 1] /= l; N[i + 2] /= l; }
  return N;
}

/**
 * Render meshes [{ P (xyz cm), T, color [r,g,b] 0..1, inside?: [r,g,b], flip?: Uint8Array per triangle }]
 * in view { yaw (deg, 0 = from the front, 90 = from the wearer's left), pitch (deg, + = from above),
 * centre [x,y,z], scale (px per cm), w, h }. Returns Uint8Array w*h*3.
 */
export function render(meshes, view, ss = 2) {
  const W = view.w * ss, H = view.h * ss, s = view.scale * ss;
  const zb = new Float32Array(W * H).fill(-Infinity), col = new Float32Array(3 * W * H);
  for (let i = 0; i < W * H; i++) { const g = 0.93 - 0.12 * (i / W / H); col[3 * i] = g; col[3 * i + 1] = g; col[3 * i + 2] = g + 0.02; }
  const ya = (view.yaw * Math.PI) / 180, pa = (view.pitch * Math.PI) / 180;
  const cy = Math.cos(ya), sy = Math.sin(ya), cp = Math.cos(pa), sp = Math.sin(pa);
  const [ox, oy, oz] = view.centre;
  // camera on +z after the yaw: x' = x cos - z sin ... (yaw 90: camera on +x)
  const tf = (x, y, z) => {
    x -= ox; y -= oy; z -= oz;
    const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
    const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    return [x1, y2, z2];
  };
  const Lx = -0.35, Ly = 0.55, Lz = 0.76; // light in view space (upper left, towards the viewer)
  for (const M of meshes) {
    const P = M.P, T = M.T, N = vertexNormals(P, T, M.flip), nv = P.length / 3;
    const S = new Float32Array(3 * nv), NN = new Float32Array(3 * nv);
    for (let i = 0; i < nv; i++) {
      const v = tf(P[3 * i], P[3 * i + 1], P[3 * i + 2]);
      S[3 * i] = W / 2 + v[0] * s; S[3 * i + 1] = H / 2 - v[1] * s; S[3 * i + 2] = v[2];
      const n = tf(N[3 * i] + ox, N[3 * i + 1] + oy, N[3 * i + 2] + oz);
      NN[3 * i] = n[0]; NN[3 * i + 1] = n[1]; NN[3 * i + 2] = n[2];
    }
    for (let t = 0, f = 0; t < T.length; t += 3, f++) {
      const a = T[t], b = T[t + 1], c = T[t + 2];
      if (view.clipY !== undefined && Math.min(P[3 * a + 1], P[3 * b + 1], P[3 * c + 1]) < view.clipY) continue; // section plane
      const ax = S[3 * a], ay = S[3 * a + 1], bx = S[3 * b], by = S[3 * b + 1], cx = S[3 * c], cy2 = S[3 * c + 1];
      let area = (bx - ax) * (cy2 - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-9) continue;
      // facing: screen winding (y down) vs the triangle's own orientation (flip per triangle)
      const front = (area < 0) !== Boolean(M.flip?.[f]);
      const base = front || !M.inside ? M.color : M.inside;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy2))), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy2)));
      const ia = 1 / area;
      for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
        const X = px + 0.5, Y = py + 0.5;
        const w0 = ((bx - X) * (cy2 - Y) - (by - Y) * (cx - X)) * ia, w1 = ((cx - X) * (ay - Y) - (cy2 - Y) * (ax - X)) * ia, w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * S[3 * a + 2] + w1 * S[3 * b + 2] + w2 * S[3 * c + 2];
        const k = py * W + px;
        if (z <= zb[k]) continue;
        zb[k] = z;
        let nx = w0 * NN[3 * a] + w1 * NN[3 * b] + w2 * NN[3 * c], ny = w0 * NN[3 * a + 1] + w1 * NN[3 * b + 1] + w2 * NN[3 * c + 1], nz = w0 * NN[3 * a + 2] + w1 * NN[3 * b + 2] + w2 * NN[3 * c + 2];
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l; ny /= l; nz /= l;
        if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; } // two-sided
        const sh = 0.28 + 0.72 * Math.max(0, nx * Lx + ny * Ly + nz * Lz);
        col[3 * k] = base[0] * sh; col[3 * k + 1] = base[1] * sh; col[3 * k + 2] = base[2] * sh;
      }
    }
  }
  const out = new Uint8Array(view.w * view.h * 3);
  for (let y = 0; y < view.h; y++) for (let x = 0; x < view.w; x++) for (let q = 0; q < 3; q++) {
    let v = 0;
    for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) v += col[3 * ((y * ss + j) * W + x * ss + i) + q];
    out[3 * (y * view.w + x) + q] = Math.max(0, Math.min(255, Math.round((255 * v) / (ss * ss))));
  }
  return out;
}

/** Paste panels (each { w, h, rgb }) into a grid sheet with 4 px gutters. */
export function sheet(panels, cols) {
  const w = panels[0].w, h = panels[0].h, g = 4, rows = Math.ceil(panels.length / cols);
  const Wt = cols * w + (cols + 1) * g, Ht = rows * h + (rows + 1) * g, out = new Uint8Array(Wt * Ht * 3).fill(40);
  panels.forEach((p, i) => {
    const ox = g + (i % cols) * (w + g), oy = g + Math.floor(i / cols) * (h + g);
    for (let y = 0; y < h; y++) out.set(p.rgb.subarray(3 * y * w, 3 * (y + 1) * w), 3 * ((oy + y) * Wt + ox));
  });
  return { w: Wt, h: Ht, rgb: out };
}

/**
 * Per-triangle orientation flags of the cloth so that a set flag means "this triangle's normal points
 * into the body": by piece majority of the triangle normal against the body SDF gradient.
 */
export async function outsideFlags(G, x, sdf) {
  const { sdfAt, sdfNormal } = await mod('cloth/sdf.js');
  const T = G.mesh.triangles, vp = G.mesh.vertexPiece, vote = new Float64Array(G.mesh.pieceOrder.length), n = [0, 0, 0];
  for (let t = 0; t < T.length; t += 3) {
    const a = 3 * T[t], b = 3 * T[t + 1], c = 3 * T[t + 2];
    const mx = (x[a] + x[b] + x[c]) / 3, my = (x[a + 1] + x[b + 1] + x[c + 1]) / 3, mz = (x[a + 2] + x[b + 2] + x[c + 2]) / 3;
    if (sdfAt(sdf, mx, my, mz) > 3) continue;
    sdfNormal(sdf, mx, my, mz, n);
    const ux = x[b] - x[a], uy = x[b + 1] - x[a + 1], uz = x[b + 2] - x[a + 2], vx = x[c] - x[a], vy = x[c + 1] - x[a + 1], vz = x[c + 2] - x[a + 2];
    vote[vp[T[t]]] += Math.sign((uy * vz - uz * vy) * n[0] + (uz * vx - ux * vz) * n[1] + (ux * vy - uy * vx) * n[2]);
  }
  const flip = new Uint8Array(T.length / 3);
  for (let t = 0; t < T.length; t += 3) flip[t / 3] = vote[vp[T[t]]] < 0 ? 1 : 0;
  return flip;
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

/** Contact sheet of a draped garment: { w, h, rgb }. body: test/lib body; x: cloth positions (cm). */
export async function drapeSheet({ body, garment, G, x, sdf, B, pw = 360, ph = 600 }) {
  const k = 100 * body.scale, nb = body.rest.length / 3;
  const P = new Float32Array(3 * nb);
  for (let i = 0; i < 3 * nb; i++) P[i] = body.rest[i] * k;
  const flip = await outsideFlags(G, x, sdf);
  const cloth = { P: x, T: G.mesh.triangles, color: hex(garment.color ?? '#3355aa').map((v) => 0.25 + 0.75 * v), inside: [0.85, 0.45, 0.3], flip };
  const skin = { P, T: body.index, color: [0.93, 0.8, 0.7] };
  const M = [skin, cloth];
  const yC = B.crotch, Hh = B.H ?? yC + 70;
  const full = { centre: [0, 0.5 * (Hh + 0), 0], scale: ph / (Hh + 25) };
  const legs = B.leg;
  const footY = 6, footZ = legs ? 0.5 * (legs[0].ankle[2] + legs[0].toe[2]) : 5;
  const views = [
    { ...full, yaw: 0, pitch: 0 }, { ...full, yaw: 180, pitch: 0 }, { ...full, yaw: 90, pitch: 0 }, { ...full, yaw: 35, pitch: 8 },
    { yaw: 0, pitch: -25, centre: [0, yC + 4, 0], scale: ph / 50 }, // crotch, front, from below
    { yaw: 0, pitch: -80, centre: [0, yC, 0], scale: ph / 45, clipY: yC - 10 }, // looking up at the crotch, legs cut 10 cm below it
    { yaw: 180, pitch: 0, centre: [0, yC + 10, 0], scale: ph / 55 }, // seat
    { yaw: 30, pitch: 12, centre: [legs ? legs[0].ankle[0] : 12, footY + 12, footZ], scale: ph / 45 }, // hems on the feet (left foot, from above front)
  ];
  return sheet(views.map((v) => ({ w: pw, h: ph, rgb: render(M, { ...v, w: pw, h: ph }) })), 4);
}

// CLI
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [gname, size, sex, hh, ww, out] = process.argv.slice(2);
  const hArg = process.argv.indexOf('--h');
  const h = hArg > 0 ? Number(process.argv[hArg + 1]) : 2;
  const garment = JSON.parse(readFileSync(`${root}/public/garments/${gname}.json`));
  const { bodyLoader } = await import(pathToFileURL(`${root}/test/lib/body.mjs`).href);
  const { prepareShape, prepareBodyFit } = await mod('garmentMesh.js');
  const { clothBodyInput } = await mod('cloth/bodyInput.js');
  const { DrapeJob } = await mod('cloth/job.js');
  const L = await bodyLoader(root);
  const body = await L.body(sex, Number(hh), Number(ww));
  const S = prepareShape(body), F = prepareBodyFit(S, body);
  const input = clothBodyInput(S, F, { ...body, garment, size });
  const J = new DrapeJob({ garment, size, h, body: { ...input, key: `${sex}${hh}${ww}` } });
  // --at <s>: stop at that simulated time (0 = the placement after its relaxation), to look at a stage
  const atArg = process.argv.indexOf('--at'), at = atArg > 0 ? Number(process.argv[atArg + 1]) : Infinity;
  while (!J.done && J.D.t < at - 1e-9) J.advance(1);
  if (J.D.cloth.welded) { const { syncWelded } = await mod('cloth/solver.js'); syncWelded(J.D.cloth); }
  const r = J.finish();
  const st = r.stats;
  console.log(`${gname} ${size} on ${sex} ${hh}/${ww}: ${st.particles} particles, t ${st.simTime.toFixed(2)} s${J.done ? '' : ' (stopped)'}, inside ${st.insideCount}, seam ${st.maxSeamGapCm.toFixed(3)} cm, ms ${JSON.stringify(st.ms)}`);
  console.log('placement', JSON.stringify(st.placement));
  console.log('measures', JSON.stringify(Object.fromEntries(Object.entries(st.measures.cm).map(([k2, v]) => [k2, +v.toFixed(1)]))));
  const sh = await drapeSheet({ body, garment, G: J.D.G, x: J.D.cloth.x, sdf: J.D.sdf, B: input.B });
  writeFileSync(out, png(sh.w, sh.h, sh.rgb));
  console.log(`wrote ${out} (${sh.w} x ${sh.h})`);
}
