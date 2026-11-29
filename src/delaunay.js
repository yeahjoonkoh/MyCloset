// Incremental Delaunay triangulation (Bowyer-Watson with triangle adjacency and walking point
// location). Deterministic: the result depends only on the input order. Used by patternMesh.js.
// Input: flat coordinate arrays; output: CCW triangles as a flat Int32Array of point indices.

const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
// point location tolerance (cm^2): a point exactly on a shared edge (collinear boundary samples of a
// straight pattern edge) can test as just outside both triangles after rounding
const EPS = 1e-9;

function inCircle(ax, ay, bx, by, cx, cy, dx, dy) {
  const adx = ax - dx, ady = ay - dy, bdx = bx - dx, bdy = by - dy, cdx = cx - dx, cdy = cy - dy;
  const a2 = adx * adx + ady * ady, b2 = bdx * bdx + bdy * bdy, c2 = cdx * cdx + cdy * cdy;
  return adx * (bdy * c2 - b2 * cdy) - ady * (bdx * c2 - b2 * cdx) + a2 * (bdx * cdy - bdy * cdx) > 0;
}

/**
 * @param {ArrayLike<number>} xs
 * @param {ArrayLike<number>} ys
 * @returns {Int32Array} triangles (3 indices each, CCW), none touching the helper super-triangle
 */
export function delaunay(xs, ys) {
  const n = xs.length;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) { x0 = Math.min(x0, xs[i]); x1 = Math.max(x1, xs[i]); y0 = Math.min(y0, ys[i]); y1 = Math.max(y1, ys[i]); }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, d = Math.max(x1 - x0, y1 - y0, 1) * 30;
  const X = Float64Array.from([...xs, cx - d, cx + d, cx]);
  const Y = Float64Array.from([...ys, cy - d, cy - d, cy + d]);
  const V = [], N = [], alive = [];
  const addTri = (a, b, c) => { V.push(a, b, c); N.push(-1, -1, -1); alive.push(1); return alive.length - 1; };
  addTri(n, n + 1, n + 2);
  let last = 0;
  const mark = [];
  let stamp = 0;

  const contains = (t, px, py) => {
    for (let j = 0; j < 3; j++) {
      const a = V[3 * t + (j + 1) % 3], b = V[3 * t + (j + 2) % 3];
      if (orient(X[a], Y[a], X[b], Y[b], px, py) < -EPS) return j; // outside across edge j (a point on an edge is inside both triangles)
    }
    return -1;
  };
  const locate = (px, py) => {
    let t = last;
    for (let steps = 0; steps < 4 * alive.length + 10; steps++) {
      const j = contains(t, px, py);
      if (j < 0) return t;
      const nb = N[3 * t + j];
      if (nb < 0) break;
      t = nb;
    }
    for (let t2 = 0; t2 < alive.length; t2++) if (alive[t2] && contains(t2, px, py) < 0) return t2; // fallback
    throw new Error('delaunay: point outside the triangulation');
  };

  for (let p = 0; p < n; p++) {
    const px = X[p], py = Y[p];
    const t0 = locate(px, py);
    stamp++;
    const cavity = [t0];
    mark[t0] = stamp;
    for (let k = 0; k < cavity.length; k++) {
      const t = cavity[k];
      for (let j = 0; j < 3; j++) {
        const nb = N[3 * t + j];
        if (nb < 0 || mark[nb] === stamp) continue;
        const a = V[3 * nb], b = V[3 * nb + 1], c = V[3 * nb + 2];
        if (inCircle(X[a], Y[a], X[b], Y[b], X[c], Y[c], px, py)) { mark[nb] = stamp; cavity.push(nb); }
      }
    }
    // cavity repair: every new triangle (u, w, p) must have positive area. A point on the line of a
    // cavity boundary edge (collinear boundary points of straight pattern edges) would make a
    // degenerate one that breaks the adjacency; the triangle across such an edge joins the cavity.
    for (let grew = true; grew;) {
      grew = false;
      for (let k = 0; k < cavity.length; k++) {
        const t = cavity[k];
        for (let j = 0; j < 3; j++) {
          const nb = N[3 * t + j];
          if (nb < 0 || mark[nb] === stamp) continue;
          const u = V[3 * t + (j + 1) % 3], w = V[3 * t + (j + 2) % 3];
          if (orient(X[u], Y[u], X[w], Y[w], px, py) <= 1e-9) { mark[nb] = stamp; cavity.push(nb); grew = true; }
        }
      }
    }
    const byStart = new Map(), created = [];
    for (const t of cavity) {
      alive[t] = 0;
      for (let j = 0; j < 3; j++) {
        const nb = N[3 * t + j];
        if (nb >= 0 && mark[nb] === stamp) continue;
        const u = V[3 * t + (j + 1) % 3], w = V[3 * t + (j + 2) % 3];
        const T = addTri(u, w, p);
        N[3 * T + 2] = nb;
        if (nb >= 0) for (let i = 0; i < 3; i++) if (N[3 * nb + i] === t) N[3 * nb + i] = T;
        byStart.set(u, T);
        created.push(T);
      }
    }
    for (const T of created) {
      const w = V[3 * T + 1], T2 = byStart.get(w);
      N[3 * T] = T2;       // across (w, p)
      N[3 * T2 + 1] = T;   // across (p, w)
    }
    last = created[0];
  }
  const out = [];
  for (let t = 0; t < alive.length; t++) {
    if (!alive[t]) continue;
    const a = V[3 * t], b = V[3 * t + 1], c = V[3 * t + 2];
    if (a >= n || b >= n || c >= n) continue;
    out.push(a, b, c);
  }
  return Int32Array.from(out);
}
