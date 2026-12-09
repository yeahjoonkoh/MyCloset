// Per-vertex distance fields on the flat pattern (WP20), cm: to the neckline (hood opening), the limb
// hems (sleeve / leg hems), the body hem or the waist edge of a bottom (waistband) and the nearest seam
// of the vertex's own piece. Slots come from edge kinds and piece.kind (WP24). Used for the rendering (rib band, hem
// stitching, seam lines) and to decide which skin is covered (distance to the nearest free edge).

const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-12;
  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};

/** Float32Array(4 n): [neckline, limb hem, body hem / waist, seam] distances per vertex (1e3 = none on that piece). */
export function edgeFields(G) {
  const m = G.mesh, V = m.vertices, out = new Float32Array(4 * m.vertexCount).fill(1e3);
  const seamEdges = new Set(m.seams.flatMap((s) => [`${s.a.piece}.${s.a.edge}`, `${s.b.piece}.${s.b.edge}`]));
  for (const id of m.pieceOrder) {
    const pc = G.pattern.pieces[id], o = m.offsets[id], cnt = m.pieces[id].vertices.length / 2;
    const lists = [[], [], [], []];
    for (const e of pc.edges) {
      // slot 0 neckline / hood opening; 1 limb hem (sleeve, leg); 2 body hem or waist (waistband); 3 seams
      const limb = pc.kind === 1 || pc.kind === 3;
      const slot = e.kind === 'neckline' || e.kind === 'opening' ? 0 : e.kind === 'hem' ? (limb ? 1 : 2) : e.kind === 'waist' ? 2 : seamEdges.has(`${id}.${e.id}`) ? 3 : -1;
      if (slot >= 0) lists[slot].push(e.points);
    }
    for (let k = 0; k < cnt; k++) {
      const g = o + k, px = V[2 * g], py = V[2 * g + 1];
      for (let s = 0; s < 4; s++) {
        let best = 1e3;
        for (const pts of lists[s]) for (let q = 1; q < pts.length; q += 2) {
          const a = pts[Math.max(0, q - 2)], b = pts[Math.min(pts.length - 1, q + 1)];
          best = Math.min(best, segDist(px, py, a[0], a[1], b[0], b[1]));
        }
        out[4 * g + s] = best;
      }
    }
  }
  return out;
}

/** Distance (cm) to the nearest free edge (neckline or a hem). */
export function freeEdgeDist(E, n) {
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = Math.min(E[4 * i], E[4 * i + 1], E[4 * i + 2]);
  return d;
}
