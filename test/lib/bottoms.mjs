// Helpers for the lower-body cloth tests (WP25): size pick, waistband tension and height, hem height,
// thigh gap of the body, left / right symmetry of the drape. Pure functions over the job / body data.

/**
 * Size for a body (the test's rule, not the product recommendation): the smallest size whose chart
 * hip >= body hip + 2 cm and whose relaxed waist stretched by 35 % >= the body waist; the largest
 * size if none qualifies. girth = clothBodyInput(...).B.girth (tape girths, cm).
 */
export function pickSize(garment, girth, hipEase = 2, waistStretch = 0.35) {
  const ok = garment.sizes.find((s) => s.hip >= girth.hip + hipEase && s.waist * (1 + waistStretch) >= girth.waist);
  return (ok ?? garment.sizes.at(-1)).id;
}

/** Whether a size meets the pickSize rule for the body (false: the body is outside the chart). */
export function sizeFits(garment, girth, id, hipEase = 2, waistStretch = 0.35) {
  const s = garment.sizes.find((q) => q.id === id);
  return s.hip >= girth.hip + hipEase && s.waist * (1 + waistStretch) >= girth.waist;
}

/** Neighbouring size ids (null at the ends of the range). */
export function sizeStep(garment, id, step) {
  const i = garment.sizes.findIndex((s) => s.id === id) + step;
  return i >= 0 && i < garment.sizes.length ? garment.sizes[i].id : null;
}

/** Waistband vertices: band of the waist edge (fields slot 2 < width), and the top edge itself (< 0.3 cm). */
export function waistbandVertices(J) {
  const m = J.D.G.mesh, F = J.mesh.fields, wb = J.D.G.pattern.params.waistband.width, band = [], top = [];
  for (let g = 0; g < m.vertexCount; g++) {
    if (m.vertexKind[g] !== 3) continue;
    if (F[4 * g + 2] < wb) band.push(g);
    if (F[4 * g + 2] < 0.3) top.push(g);
  }
  return { band, top };
}

/**
 * Tension (N) carried round the body by the waistband: on every panel, the cut at the middle of its
 * waist edge (pattern x = mid); every band edge crossing it carries f = (L - L0) / compliance (dyn),
 * of which the share along the band (|dx| / L0 in the pattern) crosses the cut. Mean of the 4 cuts.
 * Also the band's mean strain (3D length / rest - 1) of the edges in the band.
 */
export function bandTension(J) {
  const c = J.D.cloth, G = J.D.G, m = G.mesh, V = m.vertices, F = J.mesh.fields, wb = G.pattern.params.waistband.width;
  const E = c.edges, R = c.edgeRest, C = c.edgeComp;
  const cuts = [];
  let sSum = 0, sN = 0;
  // c.edges are re-indexed to the weld representatives: use the mesh vertex of the original numbering for the pattern
  // positions (rebuild them from the triangles: edge k joins the k-th unique triangle edge, as buildCloth made it)
  const orig = edgeEnds(G);
  for (const id of m.pieceOrder) {
    const pc = G.pattern.pieces[id];
    if (pc.wrap?.around !== 'leg') continue;
    const w = pc.edges.find((e) => e.kind === 'waist').points;
    const xs = w.map((p) => p[0]), xc = 0.5 * (Math.min(...xs) + Math.max(...xs));
    const pi = m.pieceOrder.indexOf(id);
    let T = 0;
    for (let k = 0; k < R.length; k++) {
      const a = orig[2 * k], b = orig[2 * k + 1];
      if (m.vertexPiece[a] !== pi || F[4 * a + 2] >= wb || F[4 * b + 2] >= wb) continue;
      const ia = E[2 * k], ib = E[2 * k + 1];
      const L = Math.hypot(c.x[3 * ia] - c.x[3 * ib], c.x[3 * ia + 1] - c.x[3 * ib + 1], c.x[3 * ia + 2] - c.x[3 * ib + 2]);
      sSum += L / R[k] - 1; sN++;
      if ((V[2 * a] - xc) * (V[2 * b] - xc) >= 0) continue;
      const comp = C ? C[k] : c.P.stretch;
      T += ((L - R[k]) / comp) * (Math.abs(V[2 * a] - V[2 * b]) / R[k]);
    }
    cuts.push(T / 1e5);
  }
  return { N: cuts.reduce((a, b) => a + b, 0) / cuts.length, cuts, strain: sN ? sSum / sN : 0 };
}

/** Mesh vertex pairs of the cloth's edges in buildCloth order (before the weld re-indexing). */
function edgeEnds(G) {
  const T = G.mesh.triangles, seen = new Map(), out = [];
  const key = (a, b) => (a < b ? a * 1048576 + b : b * 1048576 + a);
  for (let t = 0; t < T.length; t += 3) for (const [i, j] of [[T[t], T[t + 1]], [T[t + 1], T[t + 2]], [T[t + 2], T[t]]]) {
    const k = key(i, j);
    if (!seen.has(k)) { seen.set(k, out.length / 2); out.push(i, j); }
  }
  return out;
}

/**
 * Waistband top edge height (cm): mean, front (z > body centre, |x| < 6), back (z < centre, |x| < 6), min, max.
 */
export function waistHeights(J, B) {
  const { top } = waistbandVertices(J), x = J.D.cloth.x;
  let sum = 0, mn = Infinity, mx = -Infinity, fS = 0, fN = 0, bS = 0, bN = 0;
  for (const g of top) {
    const X = x[3 * g], y = x[3 * g + 1], z = x[3 * g + 2];
    sum += y; mn = Math.min(mn, y); mx = Math.max(mx, y);
    if (Math.abs(X) < 6) { if (z > B.zc) { fS += y; fN++; } else { bS += y; bN++; } }
  }
  return { mean: sum / top.length, front: fS / fN, back: bS / bN, min: mn, max: mx };
}

/** Hem heights (cm) per leg: { L, R } each { min, mean, max, front, back } over the hem edge vertices. */
export function hemHeights(J, B) {
  const G = J.D.G, m = G.mesh, x = J.D.cloth.x, out = {};
  for (const S of ['L', 'R']) {
    const ys = [];
    let fS = 0, fN = 0, bS = 0, bN = 0;
    for (const id of m.pieceOrder) {
      const pc = G.pattern.pieces[id];
      if (pc.wrap?.side !== S) continue;
      const o = m.offsets[id], hem = pc.edges.find((e) => e.kind === 'hem').id;
      for (const k of m.pieces[id].edges[hem]) {
        const g = o + k, y = x[3 * g + 1];
        ys.push(y);
        if (pc.wrap.face === 'front') { fS += y; fN++; } else { bS += y; bN++; }
      }
    }
    out[S] = { min: Math.min(...ys), mean: ys.reduce((a, b) => a + b, 0) / ys.length, max: Math.max(...ys), front: fS / fN, back: bS / bN };
  }
  return out;
}

/**
 * Gap (cm) between the inner thighs `below` cm under the crotch: innermost point of the left leg's
 * cross-section outline minus that of the right (B.lower hulls; slightly dilated, so a lower bound).
 */
export function thighGap(B, below) {
  const Lw = B.lower, y = B.crotch - below, kb = Math.round((y - Lw.y0) / Lw.dh), m = Lw.m;
  const inner = (s) => {
    const S = Lw.side[s];
    let v = s ? -Infinity : Infinity;
    for (let j = 0; j < m; j++) {
      const th = (2 * Math.PI * j) / m, x = S.c[2 * kb] + S.r[kb * m + j] * Math.sin(th);
      v = s ? Math.max(v, x) : Math.min(v, x);
    }
    return v;
  };
  return inner(0) - inner(1);
}

/**
 * Left / right symmetry of the drape: each vertex of a left panel against the mirror (x -> -x) of the
 * same material point on the right panel (the right panels are the mirrored drafts but meshed on
 * their own grid: the point is found in the right panel's triangle containing the mirrored pattern
 * position and interpolated). Max / mean / 95th percentile distance (cm) and where the max is.
 */
export function symmetry(J) {
  const G = J.D.G, m = G.mesh, V = m.vertices, x = J.D.cloth.x, T = m.triangles, d = [];
  let worst = null, max = 0;
  for (const face of ['front', 'back']) {
    const idL = `${face}L`, idR = `${face}R`, pR = m.pieceOrder.indexOf(idR);
    const tris = [];
    for (let t = 0; t < T.length; t += 3) if (m.vertexPiece[T[t]] === pR) tris.push(t);
    const oL = m.offsets[idL], nL = m.pieces[idL].vertices.length / 2;
    for (let k = 0; k < nL; k++) {
      const a = oL + k, qx = -V[2 * a], qy = V[2 * a + 1];
      let hit = null;
      for (const t of tris) {
        const i0 = T[t], i1 = T[t + 1], i2 = T[t + 2];
        const x0 = V[2 * i0], y0 = V[2 * i0 + 1], x1 = V[2 * i1], y1 = V[2 * i1 + 1], x2 = V[2 * i2], y2 = V[2 * i2 + 1];
        const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
        const w0 = ((y1 - y2) * (qx - x2) + (x2 - x1) * (qy - y2)) / den, w1 = ((y2 - y0) * (qx - x2) + (x0 - x2) * (qy - y2)) / den, w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        hit = [0, 1, 2].map((q) => w0 * x[3 * i0 + q] + w1 * x[3 * i1 + q] + w2 * x[3 * i2 + q]);
        break;
      }
      if (!hit) continue;
      const e = Math.hypot(x[3 * a] + hit[0], x[3 * a + 1] - hit[1], x[3 * a + 2] - hit[2]);
      d.push(e);
      if (e > max) { max = e; worst = [x[3 * a], x[3 * a + 1], x[3 * a + 2]]; }
    }
  }
  d.sort((p, q) => p - q);
  return { max, mean: d.reduce((p, q) => p + q, 0) / d.length, p95: d[Math.floor(0.95 * (d.length - 1))], pairs: d.length, worst };
}
