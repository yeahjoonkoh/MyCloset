// Collision with the ANIMATED body (WP21). Pure typed arrays.
// The morphed rest mesh is split into overlapping parts by skin weight (torso incl. hips, neck and
// shoulders; each upper arm; each forearm with the hand; each upper leg). Each part has its own rest-space
// signed distance grid (partSdf.js), so a raised arm never leaves a phantom arm in the torso's
// field. A posed point x is mapped back into rest space by inverse linear blend skinning: start from
// the inverse of the nearest bone of the part, look up the skin cluster of the closest rest surface
// vertex there, map x with that cluster's inverse blended matrix, repeat until the cluster is stable
// (fixed point of LBS(r) = x). That gives the exact skinned body surface (as rendered, minus soft
// motion) in the part's grid, also across the blended joints. Discovery (which part / cluster each
// particle is near) runs a few times per frame; the per-substep projection only costs one inverse
// transform and one grid sample per (particle, part). Collider surface velocity = the cluster
// matrix change over the substep (friction carries the cloth with the body).

import { ClusterSet, boneRemap, xform } from './clusters.js';
import { buildPartGrid, fillHull, cidAt, vidAt, fieldAt, sample, NONE } from './partSdf.js';

export const COLLIDE = {
  cell: 0.5, band: 1.5, reach: 4, inner: 10, // grid (cm)
  partWeight: 0.3,  // a triangle belongs to a part if one of its vertices has >= this weight on it
  slots: 3,         // parts tracked per particle
  hops: 8,          // inverse-skinning iterations
  fingers: 'mitt',  // the hand: 'mitt' = palm + thumb one solid block on the hand bone, the four fingers one block bending at the knuckles and middle joints (their convex hulls); true = every finger bone as posed (17 bones per arm: slow to search, and still thinner than the cloth's triangles); false = the open rest hand carried rigidly by the wrist
  medial: true,     // opposing parts: cloth on the interface for any wedge angle (false: only self-locking wedges)
  oppose: -0.2,     // two parts whose normals' dot is below this face each other (a crease)
  ownSide: false,   // true: between an arm and the torso a layer collides with its own part only (tried: deep in the other part, 3 cm push-outs when the pair stops opposing)
  exactPush: false, // true: the push-outs of several non-opposing parts at one particle are not summed (project; a bottom: colliderOptions)
  facing: false,    // true: two opposed parts pinch the cloth only where their surfaces face each other (not on a convex corner: the front of a bent knee; a bottom)
  multi: false,     // true: every inverse-skinning preimage of a point found from the warm start and the part's nearest bone is tracked (discover; a bottom)
  pairSpan: 0,      // > 1: parts within pairSpan x thick of a particle take part in the pinch (project; a bottom)
  foldSplat: 0,     // > 0: the torso's self-contact corrective is also looked up from the displaced skin within foldSplat cm (project; a bottom)
  legs: 'joint',    // 'joint': thigh + shin one part per leg, feet carried by the shin (tops); 'split': LEG_PARTS (a bottom, colliderOptions)
};
export const PARTS = [ // index order matters: live.js prefers 0 (torso) for body pieces, 1 / 2 for the sleeves
  { name: 'torso', bones: ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftShoulder', 'RightShoulder'] },
  // arms: a loose (long) sleeve hangs up to ~10 cm from the skin; within that reach the arm part is
  // always tracked, or a fast arm (dance) crosses the sleeve between two discoveries (tunnelling)
  { name: 'armL', bones: ['LeftArm'], reach: 10 },
  { name: 'armR', bones: ['RightArm'], reach: 10 },
  { name: 'legL', bones: ['LeftUpLeg', 'LeftLeg'] },
  { name: 'legR', bones: ['RightUpLeg', 'RightLeg'] },
  // forearms + hands apart from the upper arms: a bent elbow is then a crease between two parts
  // (handled like the armpit), not a fold inside one field
  { name: 'foreL', bones: ['LeftForeArm', 'LeftHand'], reach: 10 },
  { name: 'foreR', bones: ['RightForeArm', 'RightHand'], reach: 10 },
];
// A bottom (trousers, shorts: COLLIDE.legs 'split', colliderOptions): each leg is two parts, the thigh
// (3 / 4) and the shin with the foot (7 / 8), and the foot and toe are bones of their own. A bent knee
// is then a crease between two parts (as the elbow), not a fold inside one field: with thigh and shin in
// one grid the cloth at the back of a bent knee had no side to go to and the knee came through it in the
// run. Trouser hems lie on the feet: with the foot carried rigidly by the shin (the tops' collider), a
// pointed or flexed foot went through the hem.
export const LEG_PARTS = [
  ...PARTS.slice(0, 3),
  { name: 'legL', bones: ['LeftUpLeg'] },
  { name: 'legR', bones: ['RightUpLeg'] },
  ...PARTS.slice(5),
  { name: 'shinL', bones: ['LeftLeg', 'LeftFoot', 'LeftToeBase'] },
  { name: 'shinR', bones: ['RightLeg', 'RightFoot', 'RightToeBase'] },
];
const ARMS = new Set([1, 2, 5, 6]); // upper arms, forearms (PARTS indices)
const SAME_LIMB = { 1: 5, 5: 1, 2: 6, 6: 2 }; // upper arm <-> forearm of the same arm (the elbow crease)
const SAME_LIMB_LEGS = { ...SAME_LIMB, 3: 7, 7: 3, 4: 8, 8: 4 }; // ... and thigh <-> shin (the knee crease)
/** Search order per preferred part: the own part, the other part of the same limb, then the rest in index order. */
const orders = (parts, same) => { const all = parts.map((_, k) => k); return { all, by: parts.map((_, p) => { const first = [p, ...(same[p] !== undefined ? [same[p]] : [])]; return [...first, ...all.filter((k) => !first.includes(k))]; }) }; };
const TOPS = orders(PARTS, SAME_LIMB);
// a bottom: a thigh particle looks at its thigh, the pelvis (torso) and the other thigh before its shin (the
// inseam between two thighs and the crotch need all three); a shin particle at its shin, its thigh, the
// other shin, the other thigh
const SPLIT = (() => { const o = orders(LEG_PARTS, SAME_LIMB_LEGS); o.by[3] = [3, 0, 4, 7, 8, 1, 2, 5, 6]; o.by[4] = [4, 0, 3, 8, 7, 1, 2, 5, 6]; o.by[7] = [7, 3, 8, 4, 0, 1, 2, 5, 6]; o.by[8] = [8, 4, 7, 3, 0, 1, 2, 5, 6]; o.by[0] = [0, 3, 4, 7, 8, 1, 2, 5, 6]; return o; })();
export const FAR = 1.35; // cm (rest distance; the part grids know distances up to their 1.5 cm band)
const NEXT = { Hips: 'Spine', Spine: 'Spine1', Spine1: 'Spine2', Spine2: 'Neck', Neck: 'Head', LeftShoulder: 'LeftArm', RightShoulder: 'RightArm',
  LeftArm: 'LeftForeArm', RightArm: 'RightForeArm', LeftForeArm: 'LeftHand', RightForeArm: 'RightHand', LeftUpLeg: 'LeftLeg', RightUpLeg: 'RightLeg' };
const NEXT_FEET = { ...NEXT, LeftLeg: 'LeftFoot', RightLeg: 'RightFoot', LeftFoot: 'LeftToeBase', RightFoot: 'RightToeBase' };

/** Collider options for a garment pattern (buildGarmentPattern): a bottom splits the legs at the knee, has feet and tracks 4 parts per particle. */
export function colliderOptions(G) {
  // (foldSplat off since 2026-12-10: it covered the sacrum / buttock skin the corrective pushed 2 - 5.6 cm across the
  // midline in the run (fold.js FOLD.midline); with that fixed the under-skin counts are the same without it, -0.5 ms)
  return G?.pattern?.family === 'bottom' ? { legs: 'split', slots: 6, exactPush: true, facing: true, multi: true, pairSpan: 2 } : {};
}

const _r = new Float64Array(3), _q = new Float64Array(3), _g = new Float64Array(3);
const _c = new Float64Array(8 * 8); // contacts of one particle (project)
const _j = new Float64Array(6), _f = new Float64Array(3);
const _pp = new Int8Array(8), _pc = new Int32Array(8); // a particle's slots at the last discovery
const _h = new Float64Array(3); // project (C.foldSplat)
const cellHash = (i, j, k) => (((Math.floor(i) * 92837111) ^ (Math.floor(j) * 689287499) ^ (Math.floor(k) * 283923481)) >>> 0) & 4095;

export class Collider {
  /**
   * @param {{ pos: Float32Array, nrm: Float32Array, tris: Uint32Array }} body  rest mesh (cm)
   * @param {{ index: ArrayLike<number>, weight: ArrayLike<number> }} skin  4 bones per body vertex
   * @param {string[]} names  bone names (skin index order)  @param {ArrayLike<number>} heads  rest joint heads (cm, 3 per bone)
   * @param {{ sdf?: object }} opt  sdf: the whole-body rest SDF of the drape (clamps the parts outside the body)
   */
  constructor(body, skin, names, heads, opt = {}) {
    const C = { ...COLLIDE, ...opt };
    this.C = C;
    this.heads = Float64Array.from(heads); // rest joint heads (live.js: the pose between two recorded poses far apart)
    const t0 = now();
    const nv = body.pos.length / 3, nb = names.length;
    this.restPos = body.pos;
    // The fingers are real bones (C.fingers): with all of them taken as the hand bone, the collider's
    // hand was the open hand of the rest pose carried rigidly by the wrist, while the drawn fingers and
    // thumb curl and swing by centimetres. A long sleeve's cuff lies over the hand, and the thumb and
    // knuckles came through it (2026-12-04, hoodie M: 780 hand vertices outside the sleeve per frame
    // in the run). They belong to the forearm part of their side.
    const split = C.legs === 'split', PL = split ? LEG_PARTS : PARTS, next = split ? NEXT_FEET : NEXT;
    this.order = split ? SPLIT : TOPS; this.same = split ? SAME_LIMB_LEGS : SAME_LIMB;
    const remap = boneRemap(names, {}, { fingers: C.fingers, feet: split }), toHand = boneRemap(names, {}, { feet: split });
    const at = new Map(names.map((n, i) => [n, i]));
    const partOf = new Int8Array(nb).fill(-1);
    PL.forEach((p, k) => p.bones.forEach((n) => { if (at.has(n)) partOf[at.get(n)] = k; }));
    for (let b = 0; b < nb; b++) partOf[b] = partOf[toHand[b]];
    this.partOf = partOf;
    const partBones = PL.map((p, k) => names.map((n, b) => b).filter((b) => p.bones.includes(names[b]) || (C.fingers && toHand[b] !== b && remap[b] === b && partOf[b] === k && /Hand./.test(names[b]))));
    const nextOf = (n) => { const f = /^(.*Hand[A-Za-z]+)([12])$/.exec(n); return f ? `${f[1]}${Number(f[2]) + 1}` : next[n]; };
    // clusters and part weights per vertex
    this.clusters = new ClusterSet();
    const vclu = new Uint16Array(nv), pw = new Float32Array(PL.length * nv), dom = new Int16Array(nv).fill(-1);
    for (let v = 0; v < nv; v++) {
      vclu[v] = this.clusters.add(skin.index, skin.weight, 4 * v, remap);
      let bw = 0;
      for (let k = 0; k < 4; k++) {
        const w = skin.weight[4 * v + k], b = skin.index[4 * v + k];
        if (!(w > 0) || partOf[b] < 0) continue;
        pw[partOf[b] * nv + v] += w;
        if (w > bw) { bw = w; dom[v] = remap[b]; }
      }
    }
    this.clusters.finalize();
    if (this.clusters.count >= NONE) throw new Error('too many skin clusters');
    // part triangles (overlapping at the joints) and grids
    this.parts = PL.map((p, k) => {
      const tris = [];
      for (let t = 0; t < body.tris.length; t += 3) {
        const a = body.tris[t], b = body.tris[t + 1], c = body.tris[t + 2], o = k * nv;
        if (Math.max(pw[o + a], pw[o + b], pw[o + c]) >= C.partWeight) tris.push(a, b, c);
      }
      const reach = p.reach ?? C.reach;
      const grid = tris.length ? buildPartGrid(body.pos, body.nrm, tris, vclu, { ...C, reach, body: opt.sdf }) : null;
      return { name: p.name, reach, grid, bones: partBones[k], tris: tris.length / 3 };
    });
    if (C.fingers === 'mitt') for (const side of ['Left', 'Right']) {
      const hand = at.get(`${side}Hand`), g = hand === undefined ? null : this.parts[partOf[hand]]?.grid;
      if (!g) continue;
      for (const n of [`${side}Hand`, `${side}HandMiddle1`, `${side}HandMiddle2`]) {
        const b = at.get(n), verts = [];
        if (b === undefined) continue;
        for (let v = 0; v < nv; v++) if (dom[v] === b) verts.push(v);
        fillHull(g, body.pos, verts);
      }
    }
    // rest capsules per part bone (segment head -> next head, radius over its dominant vertices)
    this.cap = new Float64Array(7 * nb); // ax ay az bx by bz r (rest)
    for (const p of this.parts) for (const b of p.bones) {
      const a = [heads[3 * b], heads[3 * b + 1], heads[3 * b + 2]];
      const nn = nextOf(names[b]) && at.get(nextOf(names[b]));
      let e = nn !== undefined ? [heads[3 * nn], heads[3 * nn + 1], heads[3 * nn + 2]] : null;
      let far = null, fd = 0;
      for (let v = 0; v < nv; v++) if (dom[v] === b) { const dd = (body.pos[3 * v] - a[0]) ** 2 + (body.pos[3 * v + 1] - a[1]) ** 2 + (body.pos[3 * v + 2] - a[2]) ** 2; if (dd > fd) { fd = dd; far = v; } }
      if (!e) e = far === null ? a.slice() : [0, 1, 2].map((q) => a[q] + 0.8 * (body.pos[3 * far + q] - a[q]));
      let rad = 0;
      const seg = [...a, ...e];
      for (let v = 0; v < nv; v++) if (dom[v] === b) rad = Math.max(rad, segDist(body.pos[3 * v], body.pos[3 * v + 1], body.pos[3 * v + 2], seg, 0));
      this.cap.set([...a, ...e, rad], 7 * b);
    }
    this.posed = new Float64Array(7 * nb);
    this.nb = nb;
    this.ms = now() - t0;
  }

  /**
   * Bind to a cloth of n particles (slot arrays). pref: preferred part per particle (sleeve -> its
   * arm, body pieces -> torso): projected first, and it wins where two parts pinch the cloth.
   */
  attach(n, pref = null, only = null, junction = null) {
    const S = this.C.slots;
    this.n = n;
    this.pref = pref;
    this.only = only; // per particle: -1 any part, else the only part it collides with (the hood: the torso)
    this.junction = junction; // per particle: 1 on the armhole seam (sleeve and body welded): squeezed out of a pinch, no own-part rule
    this.slotP = new Int8Array(S * n).fill(-1);
    this.slotC = new Int32Array(S * n);
    this.dmin = new Float32Array(n).fill(9);
    // far[i]: the last projection found every tracked part more than FAR cm away (rest distance); skipN[i]:
    // projections the particle may skip (set by the simulation from its speed, cleared by discover)
    this.far = new Uint8Array(n); this.skipN = new Uint8Array(n);
    // contact of the last projection (deepest part): normal, depth, surface velocity
    this.contact = new Uint8Array(n);
    this.cn = new Float64Array(3 * n);
    this.cpen = new Float64Array(n);
    this.cpart = new Int8Array(n); // part of the deepest contact (to tell an elbow crease from an armpit)
    this.cvs = new Float64Array(3 * n);
  }

  /** New pose B (cm 3x4 per bone). reset = no motion since the last pose (teleport). */
  setPose(B, reset = false) {
    this.B = B;
    this.clusters.update(B, reset);
  }

  /**
   * Soft-tissue motion of the body (jiggle.js): the skin is not where the bones put it but offset
   * by the region springs (belly, chest, buttocks, thighs, upper arms). weights: { w: 4 per body
   * vertex (belly, chest, buttocks, thigh), arm: 1 per vertex, x: rest x per vertex (cm) }.
   * J / Jp: the 9 slot offsets (cm, model space) now and one substep ago (belly; chest L, R;
   * buttocks L, R; thigh L, R; upper arm L, R), as in the body's vertex shader.
   * The cloth collides with the skin where it is drawn: before, the motion was only added to the
   * drawn skin (and to the drawn cloth by the weights it had at the rest drape), so a bouncing bust or
   * belly came through cloth that had moved since.
   */
  setSoft(weights) { this.soft = weights; }
  /**
   * The body's self-contact corrective (fold.js): rest-space displacement of the drawn skin, 3 per
   * body vertex (cm), or null. The lower belly / groin is pushed off a raised thigh by up to several
   * cm and was drawn there, while the cloth collided with the uncorrected torso: the hips came
   * through the shirt (2026-12-04: 12 body vertices per frame in the walk and the run, 0 - 2 without
   * the corrective). The contact is tested against the displaced skin.
   */
  setFold(d, box = null, verts = null) { this.fold = d; this.foldBox = box; this.foldVerts = verts; this.foldVer = (this.foldVer ?? 0) + 1; } // foldVer: bumped whenever d changes (live.js _foldAt), the splat hash is rebuilt only then // box: [x0, y0, z0, x1, y1, z1] rest-space bounds of the displaced skin (torso part)
  setJiggle(J, Jp) { this.J = J; this.Jp = Jp; }

  /** Soft-tissue offset (cm) of body vertex v for slot offsets J into out[o..o+2]. */
  _softAt(v, J, out, o) {
    const S = this.soft, w = S.w, x = S.x[v];
    const t = x <= -1.5 ? 0 : x >= 1.5 ? 1 : (x + 1.5) / 3, jl = t * t * (3 - 2 * t), jr = 1 - jl;
    const wb = w[4 * v], wc = w[4 * v + 1], wu = w[4 * v + 2], wt = w[4 * v + 3], wa = S.arm[v];
    for (let q = 0; q < 3; q++) {
      out[o + q] = J[q] * wb + (jl * J[3 + q] + jr * J[6 + q]) * wc + (jl * J[9 + q] + jr * J[12 + q]) * wu
        + (jl * J[15 + q] + jr * J[18 + q]) * wt + (jl * J[21 + q] + jr * J[24 + q]) * wa;
    }
  }

  /** Which part / cluster each free particle is near (call a few times per frame). */
  discover(x, w, list = null) {
    const { B, cap, posed, parts, C } = this, S = C.slots, reach = C.reach;
    for (const p of parts) for (const b of p.bones) {
      const o = 7 * b, m = 12 * b;
      xform(B, m, cap[o], cap[o + 1], cap[o + 2], posed, o);
      xform(B, m, cap[o + 3], cap[o + 4], cap[o + 5], posed, o + 3);
      posed[o + 6] = cap[o + 6];
    }
    // posed bounding box of every part (capsules + reach): a particle outside it has no bone of that part in reach
    const box = (this.box ??= new Float64Array(6 * parts.length));
    for (let k = 0; k < parts.length; k++) {
      const q = 6 * k, rr = parts[k].reach ?? reach;
      box[q] = box[q + 1] = box[q + 2] = Infinity; box[q + 3] = box[q + 4] = box[q + 5] = -Infinity;
      for (const b of parts[k].bones) { const o = 7 * b, r = posed[o + 6] + rr;
        for (let e = 0; e < 6; e += 3) for (let c = 0; c < 3; c++) { const v = posed[o + e + c]; if (v - r < box[q + c]) box[q + c] = v - r; if (v + r > box[q + 3 + c]) box[q + 3 + c] = v + r; } }
    }
    const Mi = this.clusters.Mi, multi = C.multi;
    if (!list) { this.paired = 0; this.skipN.fill(0); }
    const N = list ? list.n : this.n;
    for (let ii = 0; ii < N; ii++) {
      const i = list ? list.at[ii] : ii;
      if (list) this.skipN[i] = 0;
      const s0 = S * i;
      for (let s = 0; s < S; s++) { _pp[s] = this.slotP[s0 + s]; _pc[s] = this.slotC[s0 + s]; this.slotP[s0 + s] = -1; }
      if (w[i] === 0) continue;
      const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
      let used = 0;
      const only = this.only ? this.only[i] : -1;
      // search order: the particle's own part, the other part of the same arm (a sleeve's upper arm /
      // forearm), then the rest. In index order the slots could fill up with the torso, the upper arm
      // and a leg before the forearm inside a long sleeve was ever looked at (it then passed through)
      const order = this.pref ? this.order.by[this.pref[i]] : this.order.all;
      for (let q = 0; q < order.length && used < S; q++) {
        const k = order[q];
        const g = parts[k].grid;
        if (!g || (only >= 0 && k !== only)) continue;
        const q6 = 6 * k;
        if (px < box[q6] || py < box[q6 + 1] || pz < box[q6 + 2] || px > box[q6 + 3] || py > box[q6 + 4] || pz > box[q6 + 5]) continue;
        let bb = -1, bd = parts[k].reach ?? reach;
        for (const b of parts[k].bones) {
          const o = 7 * b, dd = segDist(px, py, pz, posed, o) - posed[o + 6];
          if (dd < bd) { bd = dd; bb = b; }
        }
        if (bb < 0) continue;
        // warm start: the cluster this part had at the last discovery, if it still maps the point into its own cells
        let warm = -1, warm2 = -1;
        for (let s = 0; s < S; s++) if (_pp[s] === k) {
          xform(Mi, 12 * _pc[s], px, py, pz, _q);
          if (cidAt(g, _q[0], _q[1], _q[2]) === _pc[s]) { if (warm < 0) warm = _pc[s]; else if (_pc[s] !== warm) warm2 = _pc[s]; }
          if (!multi) break;
        }
        // (C.multi only across a crease: a warm cluster skinned to the bones of one part has one preimage near it)
        if (warm >= 0 && (!multi || (warm2 < 0 && this._onePart(warm)))) { this.slotP[s0 + used] = k; this.slotC[s0 + used] = warm; used++; continue; }
        // rigid inverse of the start bone, then inverse-skinning hops
        // (C.multi: also when the warm cluster is still valid. Where the skin weights change fast (the hip crease, the
        // back of the knee) a bent joint folds the skinned surface: a point near it then has several rest-space
        // preimages, one per fold (fixed points of the inverse skinning, each with its own cluster), and it is inside
        // the drawn skin if ANY of them is inside. The warm start kept the first one found, often the outer fold, and
        // the cloth was pushed to the collider's thickness off a surface 1 cm under the drawn one: in the run 0.3 - 1.4
        // cm under the drawn skin at the front of the hip crease and behind / in front of the knee (2026-12-10, 163/68
        // M: 3 of 4 such particles had a second preimage within 0.1 cm of the drawn skin's exact distance). The search
        // from the part's own nearest bone finds the near-rigid preimage; both are kept (two slots of the same part,
        // the deeper contact counts in project).)
        // (a warm cluster skinned to bb alone is what the search from bb would return: the rigid inverse of bb maps
        // the point into its cells, so it is the fixed point. Not searched again; most of a trouser leg.)
        const cs = this.clusters, rigid = multi && warm >= 0 && warm < cs.base && cs.bi[3 * warm] === bb && cs.bw[3 * warm] === 1 && warm2 < 0;
        const ok = rigid ? warm : this._search(g, bb, px, py, pz, C.hops);
        if (!multi) { if (ok < 0) continue; }
        else {
          // warm first (continuity), then the searched one, then a second warm one, at most two per part
          let k2 = 0;
          for (const cl of [warm, ok, warm2]) {
            if (cl < 0 || k2 >= 2 || used >= S) continue;
            let dup = false;
            for (let s = s0 + used - k2; s < s0 + used; s++) if (this.slotC[s] === cl) dup = true;
            if (dup) continue;
            this.slotP[s0 + used] = k; this.slotC[s0 + used] = cl; used++; k2++;
          }
          continue;
        }
        this.slotP[s0 + used] = k; // the preferred part (searched first) is in slot 0 when found
        this.slotC[s0 + used] = ok;
        used++;
      }
    }
  }

  /** Cluster c (not a pair) is skinned to the bones of one part only. */
  _onePart(c) {
    const cs = this.clusters;
    if (c >= cs.base) return false;
    const bi = cs.bi, bw = cs.bw, po = this.partOf, p0 = po[bi[3 * c]];
    return !((bw[3 * c + 1] > 0 && po[bi[3 * c + 1]] !== p0) || (bw[3 * c + 2] > 0 && po[bi[3 * c + 2]] !== p0));
  }

  /** (C.foldSplat) Hash of the rest-space positions of the skin moved by the corrective (more than 0.3 cm). */
  _splatBuild() {
    const V = this.foldVerts, d = this.fold, P = this.restPos, h = this.C.foldSplat;
    const H = (this._sh ??= { head: new Int32Array(4096), next: new Int32Array(V.length), list: new Int32Array(V.length) });
    H.head.fill(-1); let n = 0;
    const bx = (this._sb ??= new Float64Array(6)); bx[0] = bx[1] = bx[2] = Infinity; bx[3] = bx[4] = bx[5] = -Infinity;
    for (let q = 0; q < V.length; q++) {
      const v = V[q], o = 3 * v, dx = d[o], dy = d[o + 1], dz = d[o + 2];
      if (dx * dx + dy * dy + dz * dz < 0.09) continue;
      const X = P[o] + dx, Y = P[o + 1] + dy, Z = P[o + 2] + dz, c = cellHash(X / h, Y / h, Z / h);
      H.list[n] = v; H.next[n] = H.head[c]; H.head[c] = n; n++;
      if (X - h < bx[0]) bx[0] = X - h; if (Y - h < bx[1]) bx[1] = Y - h; if (Z - h < bx[2]) bx[2] = Z - h;
      if (X + h > bx[3]) bx[3] = X + h; if (Y + h > bx[4]) bx[4] = Y + h; if (Z + h > bx[5]) bx[5] = Z + h;
    }
    // (the cells within one cell of a moved vertex, a dense grid over the box: most lookups are near no moved skin and
    // end at one test instead of 27 hash cells; the same vertices are summed in the same order otherwise)
    if (n > 0) {
      const g0 = (H.g0 ??= new Int32Array(3)), gn = (H.gn ??= new Int32Array(3));
      for (let q = 0; q < 3; q++) { g0[q] = Math.floor(bx[q] / h) - 1; gn[q] = Math.floor(bx[3 + q] / h) + 2 - g0[q]; }
      const N = gn[0] * gn[1] * gn[2];
      if (!H.near || H.near.length < N) H.near = new Uint8Array(N); else H.near.fill(0, 0, N);
      const near = H.near, sx = gn[0], sxy = gn[0] * gn[1];
      for (let k = 0; k < n; k++) {
        const o = 3 * H.list[k], ci = Math.floor((P[o] + d[o]) / h) - g0[0], cj = Math.floor((P[o + 1] + d[o + 1]) / h) - g0[1], ck = Math.floor((P[o + 2] + d[o + 2]) / h) - g0[2];
        for (let c = ck - 1; c <= ck + 1; c++) for (let b = cj - 1; b <= cj + 1; b++) { const r0 = c * sxy + b * sx; near[r0 + ci - 1] = 1; near[r0 + ci] = 1; near[r0 + ci + 1] = 1; }
      }
    }
    return n > 0;
  }

  /** (C.foldSplat) Weighted displacement of the moved skin within foldSplat cm of rest-space (x, y, z) into out; false if none. */
  _splat(x, y, z, out) {
    const H = this._sh, d = this.fold, P = this.restPos, h = this.C.foldSplat, bx = this._sb;
    if (x < bx[0] || y < bx[1] || z < bx[2] || x > bx[3] || y > bx[4] || z > bx[5]) return false;
    const ci = Math.floor(x / h), cj = Math.floor(y / h), ck = Math.floor(z / h);
    { const g0 = H.g0, gn = H.gn, a = ci - g0[0], b = cj - g0[1], e = ck - g0[2];
      if (a < 0 || b < 0 || e < 0 || a >= gn[0] || b >= gn[1] || e >= gn[2] || !H.near[a + gn[0] * (b + gn[1] * e)]) return false; }
    let sw = 0, ax = 0, ay = 0, az = 0;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) {
      for (let n = H.head[cellHash(ci + a, cj + b, ck + e)]; n >= 0; n = H.next[n]) {
        const o = 3 * H.list[n], dx = d[o], dy = d[o + 1], dz = d[o + 2];
        const r = Math.sqrt((P[o] + dx - x) ** 2 + (P[o + 1] + dy - y) ** 2 + (P[o + 2] + dz - z) ** 2);
        if (r >= h) continue;
        const wt = 1 - r / h; sw += wt; ax += wt * dx; ay += wt * dy; az += wt * dz;
      }
    }
    if (!(sw > 0)) return false;
    out[0] = ax / sw; out[1] = ay / sw; out[2] = az / sw;
    return true;
  }

  /** Inverse-skinning fixed point (cluster) of (px, py, pz) in part grid g from the rigid inverse of bone bb, or -1. */
  _search(g, bb, px, py, pz, hops) {
    const B = this.B, Mi = this.clusters.Mi;
    const m = 12 * bb, dx = px - B[m + 3], dy = py - B[m + 7], dz = pz - B[m + 11];
    _r[0] = B[m] * dx + B[m + 4] * dy + B[m + 8] * dz; _r[1] = B[m + 1] * dx + B[m + 5] * dy + B[m + 9] * dz; _r[2] = B[m + 2] * dx + B[m + 6] * dy + B[m + 10] * dz;
    let c = cidAt(g, _r[0], _r[1], _r[2]), prev = NONE;
    for (let hop = 0; hop < hops && c !== NONE; hop++) {
      xform(Mi, 12 * c, px, py, pz, _q);
      const c2 = cidAt(g, _q[0], _q[1], _q[2]);
      const moved = (_q[0] - _r[0]) ** 2 + (_q[1] - _r[1]) ** 2 + (_q[2] - _r[2]) ** 2;
      if (c2 === c || (c2 !== NONE && moved < 0.04)) return c2;
      // a 2-cycle: the point lies between two clusters (quantised weights; where two bones that
      // have turned far apart blend about half and half, e.g. the buttock in the run, the two
      // map it to rest positions ~3 cm apart, each into the other's cells). Their mean is the
      // skinning in between. Giving up here left the cloth with no collision at all: a row of
      // particles 0.5-1.4 cm under the buttock skin.
      if (c2 === prev) { const ok = this.clusters.pair(c, c2); if (ok >= 0) this.paired++; return ok; }
      _r[0] = _q[0]; _r[1] = _q[1]; _r[2] = _q[2];
      prev = c; c = c2;
    }
    // (otherwise not converged: no contact with this part. Accepting the hop that moved least was
    // tried: it pushed single particles the wrong way, 2,600-4,300 cm/s spikes in dance / arm raise)
    return -1;
  }

  /**
   * Push particles out of the body to `thick` (cm) and apply position friction relative to the
   * moving surface (mu x depth). p = positions at the start of the substep.
   * All parts in contact are evaluated at the same position first, then resolved together:
   * - one part, or parts whose normals do not oppose: each pushes out along its own normal;
   * - two parts facing each other (armpit, elbow, crotch) form a wedge with half-angle theta
   *   (normals 180 - 2 theta apart). Open wedge (tan theta > mu): both constraints are solved
   *   exactly, which moves the cloth out of the crease (by pen / sin theta). Narrow wedge
   *   (tan theta <= mu): Coulomb friction self-locks, the cloth cannot be expelled; it is gripped
   *   on the interface between the two surfaces (equal depth in both: where the soft tissue meets,
   *   also when the two skinned volumes overlap) and moves with them.
   * Alternating push-outs (each part in turn, or "the particle's own part wins") left sleeve and
   * body panel on opposite sides of an overlap and threw seam particles back and forth.
   */
  project(x, p, w, thick, mu, dt, list = null) {
    const { parts, slotP, slotC, contact, cn, cpen, cvs } = this, S = this.C.slots;
    const { M, Mi, Mp } = this.clusters;
    const soft = this.soft, J = this.J, fold = this.fold, fb = this.foldBox, far = this.far, skipN = this.skipN, multi = this.C.multi;
    // (the splat hash of the moved skin: built once per change of the corrective, not again for the list pass of the
    // same substep)
    if (this._splatAt !== this.foldVer || !this.foldVer) { this.splat = !!(fold && this.C.foldSplat && this.foldVerts) && this._splatBuild(); this._splatAt = this.foldVer; }
    const lock = -Math.cos(2 * Math.atan(mu)); // normals' dot below this: self-locking wedge
    // (C.pairSpan: a part within span x thick counts for the pinch too (its clearance as a negative depth): between two
    // thighs whose gap is narrower than two cloth offsets, a particle inside one thigh with the other 0.65 cm away had
    // one contact, was pushed out by the full depth into the other thigh and stayed 0.4 - 1 cm under its skin (2026-12-10,
    // 163/68 M walk: 125 of 290 under-skin counts over 100 frames). A pair counts when the two depths sum to > 0 (no
    // room for the cloth at its offset from both); otherwise the push out of one cannot reach the other's offset.)
    const span = this.C.pairSpan > 1 ? this.C.pairSpan : 0, dmax = span ? span * thick : thick, near = span ? Math.max(1.5 * thick + 0.3, 1.25 * dmax + 0.3) : 1.5 * thick + 0.3;
    if (!list) { this.pinched = 0; this.gripped = 0; } // (a list pass adds to the substep's counts)
    // (list: only those particles, { at, n }, tested whatever their skip count: a bottom's layers moved them, live.js)
    const N = list ? list.n : this.n;
    for (let ii = 0; ii < N; ii++) {
      const i = list ? list.at[ii] : ii;
      contact[i] = 0;
      if (w[i] === 0) { cpen[i] = 0; continue; }
      if (!list && skipN[i]) { skipN[i]--; cpen[i] = 0; continue; }
      far[i] = 1;
      const ix = 3 * i;
      // contacts at the current position: normal (3), depth, surface displacement over the substep (3), part
      let nc = 0;
      for (let s = 0; s < S; s++) {
        const k = slotP[S * i + s];
        if (k < 0) break;
        const o = 12 * slotC[S * i + s];
        xform(Mi, o, x[ix], x[ix + 1], x[ix + 2], _r);
        // soft-tissue motion: the skin near this point is offset by _j (cm); the test is made in the
        // frame of the moving skin (the point shifted back by the offset)
        let jx = 0, jy = 0, jz = 0, jdx = 0, jdy = 0, jdz = 0;
        if (soft && J) {
          const v = vidAt(parts[k].grid, _r[0], _r[1], _r[2]);
          if (v >= 0) {
            this._softAt(v, J, _j, 0); this._softAt(v, this.Jp ?? J, _j, 3);
            jx = _j[0]; jy = _j[1]; jz = _j[2]; jdx = jx - _j[3]; jdy = jy - _j[4]; jdz = jz - _j[5];
            if (jx || jy || jz) xform(Mi, o, x[ix] - jx, x[ix + 1] - jy, x[ix + 2] - jz, _r);
          }
        }
        // self-contact corrective: that skin is drawn at rest + fold, so the point is tested at rest - fold
        let splat = false;
        if (fold && k === 0 && (!fb || (_r[0] > fb[0] && _r[1] > fb[1] && _r[2] > fb[2] && _r[0] < fb[3] && _r[1] < fb[4] && _r[2] < fb[5]))) {
          // (C.foldSplat: the field above is the displacement of the skin near the point's rest position, but the
          // displaced skin is up to 3.5 cm from where it started: at the seat in the run the buttock is pushed off
          // the thigh swung back, and the cloth on that bulge mapped to rest skin that was not moved and was let
          // 0.4 - 0.6 cm into the drawn buttock (2026-12-10, 178/75 M: the seat hole). The point is also tested
          // against the displaced skin (displacement of the moved vertices that now lie near it); the deeper counts.)
          if (this.splat) splat = this._splat(_r[0], _r[1], _r[2], _h);
          fieldAt(parts[k].grid, fold, _r[0], _r[1], _r[2], _f); _r[0] -= _f[0]; _r[1] -= _f[1]; _r[2] -= _f[2];
        }
        let dr = sample(parts[k].grid, _r[0], _r[1], _r[2], _g);
        if (splat) {
          const r0 = _r[0] + _f[0] - _h[0], r1 = _r[1] + _f[1] - _h[1], r2 = _r[2] + _f[2] - _h[2];
          const d2 = sample(parts[k].grid, r0, r1, r2, _h);
          if (d2 < dr || !(dr === dr)) { dr = d2; _g[0] = _h[0]; _g[1] = _h[1]; _g[2] = _h[2]; _r[0] = r0; _r[1] = r1; _r[2] = r2; }
        }
        if (!(dr >= FAR)) far[i] = 0;
        if (!(dr < near)) continue;
        const gl = Math.sqrt(_g[0] * _g[0] + _g[1] * _g[1] + _g[2] * _g[2]);
        if (!(gl > 1e-6)) continue;
        const gx = _g[0] / gl, gy = _g[1] / gl, gz = _g[2] / gl;
        // posed gradient = (blended matrix)^-T x rest gradient; blend skinning stretches / squashes
        // space near a bent joint, so the posed distance is the rest distance / |posed gradient|
        let nx = Mi[o] * gx + Mi[o + 4] * gy + Mi[o + 8] * gz, ny = Mi[o + 1] * gx + Mi[o + 5] * gy + Mi[o + 9] * gz, nz = Mi[o + 2] * gx + Mi[o + 6] * gy + Mi[o + 10] * gz;
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        const d = dr / nl;
        if (!(d < dmax)) continue;
        const pen = thick - d; // (< 0: a clearance, C.pairSpan)
        // surface displacement over this substep at the contact point (rest point r + pen * n_rest)
        const rx = _r[0] + pen * nl * gx, ry = _r[1] + pen * nl * gy, rz = _r[2] + pen * nl * gz;
        xform(M, o, rx, ry, rz, _q);
        const sx = _q[0], sy = _q[1], sz = _q[2];
        xform(Mp, o, rx, ry, rz, _q);
        // (C.multi: two preimages of the same part (discover): one skin, the deeper contact counts)
        let at = nc;
        if (multi) for (let q = 0; q < nc; q++) if (_c[8 * q + 7] === k) at = q;
        if (at < nc && !(pen > _c[8 * at + 3])) continue;
        const c = 8 * at;
        _c[c] = nx; _c[c + 1] = ny; _c[c + 2] = nz; _c[c + 3] = pen;
        _c[c + 4] = sx - _q[0] + jdx; _c[c + 5] = sy - _q[1] + jdy; _c[c + 6] = sz - _q[2] + jdz; _c[c + 7] = k; // (+ the soft-tissue motion of the skin over the substep)
        if (at === nc) nc++;
      }
      if (!nc) { cpen[i] = 0; continue; }
      if (span) { let any = false; for (let q = 0; q < nc; q++) if (_c[8 * q + 3] > 0) any = true; if (!any) { cpen[i] = 0; continue; } }
      // the most opposed pair
      let a = 0, b = -1, dot = 1;
      for (let q = 0; q < nc; q++) for (let r = q + 1; r < nc; r++) {
        const dd = _c[8 * q] * _c[8 * r] + _c[8 * q + 1] * _c[8 * r + 1] + _c[8 * q + 2] * _c[8 * r + 2];
        if (dd < dot && (!span || _c[8 * q + 3] + _c[8 * r + 3] > 0)) { dot = dd; a = q; b = r; }
      }
      // (a bottom, C.facing: the two surfaces must also face each other, each in front of the other's
      // tangent plane (surface points x - d n). At the FRONT of a knee bent past ~110 degrees the thigh's and the
      // shin's normals are opposed too, but the corner is convex: taken as a crease, the cloth there was
      // pulled onto the "interface" inside the knee and its inside showed as a lip across the kneecap.)
      // Only between two parts of one limb (thigh and shin, upper arm and forearm): two limbs, or a limb and the
      // torso, never form a convex corner, and where they press into each other (the thighs of the walk, 0.5 cm into
      // each other) their surfaces have crossed and are each behind the other's tangent plane, as at a convex corner:
      // the pinch was refused and the inseam was pushed out of one thigh into the other (2026-12-10, 163/68 M walk).
      let facing = true;
      if (b >= 0 && this.C.facing && this.same[_c[8 * a + 7]] === _c[8 * b + 7]) {
        const A = 8 * a, Bq = 8 * b, da = thick - _c[A + 3], db = thick - _c[Bq + 3];
        const ex = _c[A] * da - _c[Bq] * db, ey = _c[A + 1] * da - _c[Bq + 1] * db, ez = _c[A + 2] * da - _c[Bq + 2] * db; // s_b - s_a
        // (inside both: the two skinned volumes overlap, a closed crease, as behind the bent knee or in the groin)
        facing = (da < 0 && db < 0) || (ex * _c[A] + ey * _c[A + 1] + ez * _c[A + 2] > -0.1 && -(ex * _c[Bq] + ey * _c[Bq + 1] + ez * _c[Bq + 2]) > -0.1);
      }
      if (b >= 0 && dot < this.C.oppose && facing) {
        this.pinched++;
        const A = 8 * a, Bq = 8 * b, pa = _c[A + 3], pb = _c[Bq + 3];
        // between an arm and the torso each layer stays on its own skin: the sleeve on the arm, the
        // body panel on the torso (where the two skinned volumes overlap, the layer is tucked inside
        // the other part, as cloth is tucked into a closed armpit); only the armhole seam, which
        // belongs to both, takes the interface. Pushing a layer off both parts made the rim of the
        // overlap a barrier: cloth could leave the armpit but never slide back in.
        const ownL = this.pref && !this.junction?.[i] ? this.pref[i] : -1;
        const ka0 = _c[A + 7], kb0 = _c[Bq + 7];
        const SL = this.same, oa = ownL >= 0 && (ka0 === ownL || SL[ka0] === ownL), ob = ownL >= 0 && (kb0 === ownL || SL[kb0] === ownL);
        if (this.C.ownSide && oa !== ob && (ARMS.has(ka0) || ARMS.has(kb0))) _c[(oa ? Bq : A) + 3] = 0;
        else if (dot < lock || this.C.medial) {
          // gripped: onto the interface (equal depth in both), carried by the mean surface motion
          this.gripped++;
          let mx = _c[A] - _c[Bq], my = _c[A + 1] - _c[Bq + 1], mz = _c[A + 2] - _c[Bq + 2];
          const ml = Math.sqrt(mx * mx + my * my + mz * mz);
          mx /= ml; my /= ml; mz /= ml;
          const dl = (pa - pb) / ml; // n_a . m = -n_b . m = ml / 2
          x[ix] += dl * mx; x[ix + 1] += dl * my; x[ix + 2] += dl * mz;
          // carried by its own side: a sleeve lies on the arm, a body panel on the torso, and the two
          // layers slide on each other in the armpit (carried by the mean of both skins, the layers were
          // dragged apart from their own cloth outside the pinch). The armhole seam belongs to both.
          const own = this.pref && !this.junction?.[i] ? this.pref[i] : -1;
          const isOwn = (k) => own >= 0 && (k === own || SL[k] === own);
          const wa = isOwn(_c[A + 7]) && !isOwn(_c[Bq + 7]) ? 1 : isOwn(_c[Bq + 7]) && !isOwn(_c[A + 7]) ? 0 : 0.5, wb = 1 - wa;
          const ux = wa * _c[A + 4] + wb * _c[Bq + 4], uy = wa * _c[A + 5] + wb * _c[Bq + 5], uz = wa * _c[A + 6] + wb * _c[Bq + 6];
          // friction: the depth that counts is the skin offset on each side, not how far the two
          // skinned volumes overlap (an artefact of the rig, not pressure: with it the cloth was welded in
          // the armpit and edges across it stayed stretched x3)
          const grip = Math.max(0, Math.min(pa, thick) + Math.min(pb, thick));
          if (mu > 0) {
            const ex = x[ix] - p[ix] - ux, ey = x[ix + 1] - p[ix + 1] - uy, ez = x[ix + 2] - p[ix + 2] - uz;
            const en = ex * mx + ey * my + ez * mz;
            const tx = ex - en * mx, ty = ey - en * my, tz = ez - en * mz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
            if (tl > 1e-12) { const f = Math.min(1, (mu * grip) / tl); x[ix] -= f * tx; x[ix + 1] -= f * ty; x[ix + 2] -= f * tz; }
          }
          contact[i] = 2; cpen[i] = grip; this.cpart[i] = _c[A + 7];
          cn[ix] = mx; cn[ix + 1] = my; cn[ix + 2] = mz;
          cvs[ix] = ux / dt; cvs[ix + 1] = uy / dt; cvs[ix + 2] = uz / dt;
          continue;
        }
        else {
          // open wedge: both constraints exactly (c = ka n_a + kb n_b with n_a . c = pa, n_b . c = pb)
          const det = 1 - dot * dot;
          let ka = (pa - dot * pb) / det, kb = (pb - dot * pa) / det;
          if (ka < 0) { ka = 0; kb = pb; } else if (kb < 0) { kb = 0; ka = pa; }
          _c[A + 3] = ka; _c[Bq + 3] = kb; // applied below as two pushes
        }
      }
      // (exact: every depth was measured at the same point; overlapping parts share the skin where they
      // overlap (the seat is in the torso and the thigh part), so a second push along the same normal
      // counts only what the first did not already do. Without it a tight cloth on the seat was pushed
      // out by twice its depth every other substep and pulled back by its tension in between: a
      // period-2 shake (70 cm/s at 0.1 mm) that never let a bottom come to rest and walked the
      // waistband down the hips (2.5 cm in 10 s of walking). colliderOptions; tops keep the summed push.)
      const exact = this.C.exactPush;
      let ux0 = 0, uy0 = 0, uz0 = 0;
      for (let q = 0; q < nc; q++) {
        const c = 8 * q, nx = _c[c], ny = _c[c + 1], nz = _c[c + 2];
        let pen = _c[c + 3];
        if (exact && pen > 0) { pen -= ux0 * nx + uy0 * ny + uz0 * nz; if (!(pen > 0)) continue; ux0 += pen * nx; uy0 += pen * ny; uz0 += pen * nz; }
        if (!(pen > 0)) continue;
        x[ix] += pen * nx; x[ix + 1] += pen * ny; x[ix + 2] += pen * nz;
        const ux = _c[c + 4], uy = _c[c + 5], uz = _c[c + 6];
        if (mu > 0) {
          const ex = x[ix] - p[ix] - ux, ey = x[ix + 1] - p[ix + 1] - uy, ez = x[ix + 2] - p[ix + 2] - uz;
          const en = ex * nx + ey * ny + ez * nz;
          const tx = ex - en * nx, ty = ey - en * ny, tz = ez - en * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
          if (tl > 1e-12) { const f = Math.min(1, (mu * pen) / tl); x[ix] -= f * tx; x[ix + 1] -= f * ty; x[ix + 2] -= f * tz; }
        }
        if (pen > cpen[i] || !contact[i]) {
          contact[i] = 1; cpen[i] = pen; this.cpart[i] = _c[c + 7];
          cn[ix] = nx; cn[ix + 1] = ny; cn[ix + 2] = nz;
          cvs[ix] = ux / dt; cvs[ix + 1] = uy / dt; cvs[ix + 2] = uz / dt;
        }
      }
      if (!contact[i]) cpen[i] = 0;
    }
  }

  /** Contact velocities (after the velocity update): no restitution, Coulomb friction relative to the surface. */
  friction(v, dt, mu) {
    const { contact, cn, cpen, cvs } = this, n = Math.min(this.n, v.length / 3); // (edge-midpoint samples beyond the particles have no velocity of their own)
    for (let i = 0; i < n; i++) {
      if (!contact[i]) continue;
      const ix = 3 * i, nx = cn[ix], ny = cn[ix + 1], nz = cn[ix + 2];
      let rx = v[ix] - cvs[ix], ry = v[ix + 1] - cvs[ix + 1], rz = v[ix + 2] - cvs[ix + 2];
      const rn = rx * nx + ry * ny + rz * nz;
      if (rn > 0 || contact[i] === 2) { // no restitution: the push-out moves the cloth with the surface, it does not throw it off (gripped: held from both sides)
        v[ix] -= rn * nx; v[ix + 1] -= rn * ny; v[ix + 2] -= rn * nz;
        rx -= rn * nx; ry -= rn * ny; rz -= rn * nz;
      }
      const hold = contact[i] === 2 ? 0 : Math.min(rn, 0);
      const tx = rx - hold * nx, ty = ry - hold * ny, tz = rz - hold * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl < 1e-12) continue;
      const f = Math.min(1, (mu * cpen[i]) / dt / tl);
      v[ix] -= f * tx; v[ix + 1] -= f * ty; v[ix + 2] -= f * tz;
    }
  }

  /**
   * Signed distance (cm, posed) of particle i at x[3i..] to the part in its first slot and that part's
   * outward normal there (posed, unit) into out[0..2]. Returns 9 when no part is tracked / the field
   * is not valid there.
   */
  probe(i, x, out) {
    const S = this.C.slots, k = this.slotP[S * i];
    if (k < 0) return 9;
    const Mi = this.clusters.Mi, o = 12 * this.slotC[S * i];
    xform(Mi, o, x[3 * i], x[3 * i + 1], x[3 * i + 2], _r);
    const dr = sample(this.parts[k].grid, _r[0], _r[1], _r[2], _g);
    const gl = Math.sqrt(_g[0] * _g[0] + _g[1] * _g[1] + _g[2] * _g[2]);
    if (!(dr < this.parts[k].grid.band) || !(gl > 1e-6)) return 9;
    let nx = Mi[o] * _g[0] + Mi[o + 4] * _g[1] + Mi[o + 8] * _g[2], ny = Mi[o + 1] * _g[0] + Mi[o + 5] * _g[1] + Mi[o + 9] * _g[2], nz = Mi[o + 2] * _g[0] + Mi[o + 6] * _g[1] + Mi[o + 10] * _g[2];
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    out[0] = nx / nl; out[1] = ny / nl; out[2] = nz / nl;
    return (dr * gl) / nl; // rest distance x |rest gradient| / |posed gradient| (as in measure)
  }

  /** Signed distance of every particle to the skin (min over its parts; 9 = nothing near) -> dmin. */
  measure(x, w, n = this.n) {
    const { parts, slotP, slotC, dmin } = this, S = this.C.slots, Mi = this.clusters.Mi;
    let worst = 9, inside = 0;
    for (let i = 0; i < n; i++) {
      let dm = 9;
      if (w[i] !== 0) for (let s = 0; s < S; s++) {
        const k = slotP[S * i + s];
        if (k < 0) break;
        xform(Mi, 12 * slotC[S * i + s], x[3 * i], x[3 * i + 1], x[3 * i + 2], _r);
        const o = 12 * slotC[S * i + s];
        let d = sample(parts[k].grid, _r[0], _r[1], _r[2], _g);
        const gl = Math.sqrt(_g[0] * _g[0] + _g[1] * _g[1] + _g[2] * _g[2]);
        if (gl > 1e-6 && d < 3) {
          const nx = Mi[o] * _g[0] + Mi[o + 4] * _g[1] + Mi[o + 8] * _g[2], ny = Mi[o + 1] * _g[0] + Mi[o + 5] * _g[1] + Mi[o + 9] * _g[2], nz = Mi[o + 2] * _g[0] + Mi[o + 6] * _g[1] + Mi[o + 10] * _g[2];
          d *= gl / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
        }
        if (d < dm) dm = d;
      }
      dmin[i] = dm;
      if (dm < worst) worst = dm;
      if (dm < -0.1) inside++;
    }
    return { minD: worst, inside };
  }
}

/** Distance from p to the segment S[o..o+2] -> S[o+3..o+5]. */
function segDist(px, py, pz, S, o) {
  const ax = S[o], ay = S[o + 1], az = S[o + 2], abx = S[o + 3] - ax, aby = S[o + 4] - ay, abz = S[o + 5] - az;
  const l2 = abx * abx + aby * aby + abz * abz;
  let t = l2 > 0 ? ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - ax - t * abx, ey = py - ay - t * aby, ez = pz - az - t * abz;
  return Math.sqrt(ex * ex + ey * ey + ez * ez);
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
