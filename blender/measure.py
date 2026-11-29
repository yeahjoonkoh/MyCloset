"""Tape-measure utilities for the MyCloset MakeHuman bodies (round 2, PLAN.md section 4).

Pure numpy; `bpy` is only needed for `mesh_arrays()` on Blender objects and for the standalone
CLI. All functions work in Blender coordinates: Z up, metres, the body faces -Y, its left side
is +X, the floor is z = min(z) of the body.

A "mesh" is a tuple (V, F): V (N, 3) float vertex positions, F (M, 3) int triangles, or a
Blender object / mesh.

Measurement definitions (ANSUR II style, measured on the body surface):
  height         floor to top of head (z extent).
  shoulderWidth  bideltoid breadth: x extent of the vertices in the deltoid band
                 [shoulder joint z - 1 cm, shoulder joint z + 6 cm], arms included (the band
                 starts just below the joint so the A-pose upper arm does not inflate it).
  chest          horizontal torso slice at nipple height (Basis), convex-hull perimeter.
  waist          horizontal torso slice at navel height (omphalion, Basis).
  hips           horizontal torso slice at the height of maximum buttock protrusion (Basis).
  thigh          horizontal slice of the left thigh just below the gluteal furrow
                 (Basis crotch height - 2.5 cm).
  upperArm       slice of the left upper arm perpendicular to the shoulder->elbow axis at its
                 midpoint (mid-biceps).
  armLength      acromion (top of the shoulder) -> elbow centre -> wrist centre (centroids
                 of the elbow / wrist vertex rings), i.e. acromion-radiale + radiale-stylion
                 measured along the slightly bent A-pose arm.
  legLength      crotch height: lowest point of the x = 0 slice (inseam) above the floor.
  headWidth      (round 3 / WP8, ANSUR head breadth) maximum left-right breadth of the head above
                 the ears: x extent of horizontal slices (every 1 mm) of the head between
                 `headBand` = [d0, d1] metres below the top of the head, d1 = where the ear bump
                 starts on the Basis, so the ears are excluded. Measured from the current top of the
                 head, so a body that grows taller (leg keys) is measured at the same place on the head.
                 Round 6 / WP13: the band scales with the head (head-size keys scale the whole head):
                 both depths are multiplied by r = current / Basis depth of a reference vertex on the
                 skull side (`headRef`, the top of the left ear), so the band stays on the same part of
                 the skull at every head size.
  breast         (round 5 / WP12, female only) cup difference = bust - underbust: torso loop at the
                 nipple vertex's current height minus the underbust tape. The underbust height is
                 found once on the Basis, 1.5 cm below the inframammary fold (first recess of the
                 front profile at the nipple's x going down, `breast_fold`); the tape then lies on
                 that Basis skin line (`underbustStrip`: mesh edges + crossing parameters) wherever
                 the body moves it, so a full, low breast hangs in front of it instead of being cut.
Heights and planes are fixed on the Basis and stored in `landmarks`, so a morph is measured at
the same place as the Basis. Circumferences are convex-hull perimeters (what a tape reads).

Standalone QA (imports an exported GLB and measures Basis and every morph):
  Blender -b -P blender/measure.py -- --glb public/mannequin/female.glb \
      --bodies public/mannequin/bodies.json --sex female
"""
import json
import sys

import numpy as np

UNDERBUST_BELOW_FOLD = 0.015   # m: WP12 underbust tape height below the breast fold (Basis)


# --------------------------------------------------------------------------- mesh io
def mesh_arrays(mesh, shape_key=None):
    """(V, F) numpy arrays for a (V, F) tuple or a Blender object / mesh."""
    if isinstance(mesh, (tuple, list)):
        return np.asarray(mesh[0], dtype=np.float64), np.asarray(mesh[1], dtype=np.int64)
    me = mesh.data if hasattr(mesh, "data") and mesh.data is not None else mesh
    n = len(me.vertices)
    co = np.empty(n * 3, dtype=np.float64)
    if shape_key is not None:
        me.shape_keys.key_blocks[shape_key].data.foreach_get("co", co)
    else:
        me.vertices.foreach_get("co", co)
    me.calc_loop_triangles()
    tri = np.empty(len(me.loop_triangles) * 3, dtype=np.int64)
    me.loop_triangles.foreach_get("vertices", tri)
    return co.reshape(-1, 3), tri.reshape(-1, 3)


# --------------------------------------------------------------------------- slicing
def _plane_basis(normal):
    n = np.asarray(normal, dtype=np.float64)
    n = n / np.linalg.norm(n)
    a = np.array([1.0, 0.0, 0.0]) if abs(n[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    u = np.cross(n, a)
    u /= np.linalg.norm(u)
    w = np.cross(n, u)
    return n, u, w


def hull_perimeter_2d(P):
    """Perimeter of the 2D convex hull of points P (K, 2) (Andrew's monotone chain)."""
    P = np.unique(np.round(np.asarray(P, dtype=np.float64), 9), axis=0)
    if len(P) < 3:
        return 0.0
    P = P[np.lexsort((P[:, 1], P[:, 0]))]

    def half(points):
        h = []
        for p in points:
            while len(h) >= 2:
                o, a = h[-2], h[-1]
                if (a[0] - o[0]) * (p[1] - o[1]) - (a[1] - o[1]) * (p[0] - o[0]) <= 0:
                    h.pop()
                else:
                    break
            h.append(p)
        return h

    hull = np.array(half(P)[:-1] + half(P[::-1])[:-1])
    return float(np.linalg.norm(hull - np.roll(hull, -1, axis=0), axis=1).sum())


def slice_plane(mesh, origin, normal):
    """Intersect the mesh with a plane. Returns connected loop components, each a dict with
    points (K, 3), centroid (3,), uv (K, 2) in-plane coordinates, perimeter (convex hull, m)."""
    V, F = mesh_arrays(mesh)
    n, u, w = _plane_basis(normal)
    origin = np.asarray(origin, dtype=np.float64)
    d = (V - origin) @ n
    d = np.where(np.abs(d) < 1e-10, 1e-10, d)
    pos = d > 0
    c = pos[F].sum(axis=1)
    T = F[(c == 1) | (c == 2)]
    if len(T) == 0:
        return []
    P = pos[T]
    ea, eb = T, T[:, [1, 2, 0]]
    cross = P != P[:, [1, 2, 0]]
    idx = np.argsort(~cross, axis=1, kind="stable")[:, :2]
    r = np.arange(len(T))[:, None]
    A, B = ea[r, idx], eb[r, idx]
    lo, hi = np.minimum(A, B).astype(np.int64), np.maximum(A, B).astype(np.int64)
    nv = len(V)
    uk, inv = np.unique((lo * nv + hi).ravel(), return_inverse=True)
    inv = inv.reshape(-1, 2)
    lo_u, hi_u = uk // nv, uk % nv
    da, db = d[lo_u], d[hi_u]
    pts = V[lo_u] + (V[hi_u] - V[lo_u]) * (da / (da - db))[:, None]

    parent = np.arange(len(uk))

    def find(x):
        root = x
        while parent[root] != root:
            root = parent[root]
        while parent[x] != root:
            parent[x], x = root, parent[x]
        return root

    for a, b in inv.tolist():
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb
    roots = np.array([find(i) for i in range(len(uk))])
    comps = []
    for rt in np.unique(roots):
        cp = pts[roots == rt]
        q = np.stack([(cp - origin) @ u, (cp - origin) @ w], axis=1)
        sel = roots == rt
        comps.append({"points": cp, "centroid": cp.mean(axis=0), "uv": q,
                      "perimeter": hull_perimeter_2d(q),
                      "edges": np.stack([lo_u[sel], hi_u[sel]], 1), "t": (da / (da - db))[sel]})
    return comps


# --------------------------------------------------------------------------- metrics
def stature(V):
    return float(V[:, 2].max() - V[:, 2].min())


def crotch_height(mesh):
    """Lowest point of the x = 0 slice above 25 % of stature, measured from the floor."""
    V, F = mesh_arrays(mesh)
    z0 = V[:, 2].min()
    comps = slice_plane((V, F), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0))
    zs = np.concatenate([c["points"][:, 2] for c in comps])
    zs = zs[zs > z0 + 0.25 * (V[:, 2].max() - z0)]
    return float(zs.min() - z0)


def torso_circumference(mesh, h):
    """Convex-hull perimeter of the torso loop (the slice component that contains x = 0)
    at height h above the floor."""
    V, F = mesh_arrays(mesh)
    z = V[:, 2].min() + h
    comps = slice_plane((V, F), (0.0, 0.0, z), (0.0, 0.0, 1.0))
    if not comps:
        raise ValueError("empty slice at %.3f" % h)
    spanning = [c for c in comps if c["points"][:, 0].min() < 0 < c["points"][:, 0].max()]
    best = min(spanning or comps, key=lambda c: abs(c["centroid"][0]))
    return best["perimeter"]


def thigh_circumference(mesh, h):
    """Left thigh loop at height h. If the thighs touch (one loop spanning x = 0), the loop is
    clipped at the midline, which is where a tape between touching thighs would sit."""
    V, F = mesh_arrays(mesh)
    z = V[:, 2].min() + h
    comps = slice_plane((V, F), (0.0, 0.0, z), (0.0, 0.0, 1.0))
    spanning = [c for c in comps if c["points"][:, 0].min() < 0 < c["points"][:, 0].max()]
    if spanning:
        c = min(spanning, key=lambda c: abs(c["centroid"][0]))
        p = c["points"]
        p = p[p[:, 0] >= 0]
        p = np.vstack([p, [[0.0, p[:, 1].min(), z], [0.0, p[:, 1].max(), z]]])
        return hull_perimeter_2d(p[:, :2])
    side = [c for c in comps if c["centroid"][0] > 0.0]
    if not side:
        raise ValueError("no left thigh loop at %.3f" % h)
    return min(side, key=lambda c: c["centroid"][0])["perimeter"]


def plane_circumference(mesh, origin, normal):
    comps = slice_plane(mesh, origin, normal)
    origin = np.asarray(origin, dtype=np.float64)
    best = min(comps, key=lambda c: np.linalg.norm(c["centroid"] - origin))
    return best["perimeter"]


def shoulder_width(V, L):
    z0 = V[:, 2].min()
    zj = L["shoulderZ"]
    sel = (V[:, 2] >= z0 + zj - 0.01) & (V[:, 2] <= z0 + zj + 0.06)
    xs = V[sel, 0]
    return float(xs.max() - xs.min())


def arm_length(V, L):
    """Acromion -> elbow ring centre -> wrist ring centre (two segments, like ANSUR's
    acromion-radiale + radiale-stylion; the A-pose elbow is slightly bent)."""
    a = V[L["acromionIdx"]]
    e = V[np.asarray(L["elbowIdx"])].mean(axis=0)
    w = V[np.asarray(L["wristIdx"])].mean(axis=0)
    return float(np.linalg.norm(e - a) + np.linalg.norm(w - e))


def head_breadth(V, F, band, step=0.001, ref=None):
    """Max x extent of horizontal slices of the head between band = (d0, d1) metres below the
    top of the head (slice points are interpolated along mesh edges, so the value is continuous).
    ref = (vertex index, its depth below the top on the Basis): the band is scaled by the vertex's
    current depth / Basis depth (round 6: head-size keys scale the head)."""
    top = V[:, 2].max()
    d0, d1 = band
    if ref is not None:
        r = (top - V[ref[0], 2]) / ref[1]
        d0, d1 = d0 * r, d1 * r
    zs = np.arange(top - d1, top - d0 + 1e-9, step)
    tri = F[(V[F, 2] > zs[0] - 0.01).any(axis=1)]
    E = np.unique(np.sort(np.concatenate([tri[:, [0, 1]], tri[:, [1, 2]], tri[:, [2, 0]]]), axis=1), axis=0)
    za, zb = V[E[:, 0], 2], V[E[:, 1], 2]
    xa, xb = V[E[:, 0], 0], V[E[:, 1], 0]
    lo, hi = np.minimum(za, zb), np.maximum(za, zb)
    best = 0.0
    for z in zs:
        m = (lo <= z) & (hi > z)
        if not m.any():
            continue
        t = (z - za[m]) / (zb[m] - za[m])
        x = xa[m] + t * (xb[m] - xa[m])
        best = max(best, float(x.max() - x.min()))
    return best


def breast_fold(V, F, nipple, step=0.0025):
    """Round 5 / WP12 (female): height of the inframammary fold below `nipple` (index). The mesh is
    sliced with the vertical plane x = nipple x; the front surface profile y(z) (min y per 2.5 mm
    band, lightly smoothed) is followed down from the nipple: the breast underside recedes (y grows)
    until the fold, below it the ribcage comes forward again. Fold = the first local maximum of y
    at least 2 cm and at most 14 cm below the nipple. Returns the fold z (absolute, metres)."""
    xn, yn, zn = (float(c) for c in V[nipple])
    comps = slice_plane((V, F), (xn, 0.0, 0.0), (1.0, 0.0, 0.0))
    P = np.concatenate([c["points"] for c in comps])
    P = P[(P[:, 2] < zn + 0.005) & (P[:, 2] > zn - 0.16) & (P[:, 1] < yn + 0.08)]
    zs = np.arange(zn, zn - 0.16, -step)
    y = np.full(len(zs), np.nan)
    for i, z in enumerate(zs):
        sel = np.abs(P[:, 2] - z) < 0.5 * step
        if sel.any():
            y[i] = P[sel, 1].min()
    ok = ~np.isnan(y)
    y = np.interp(np.arange(len(zs)), np.nonzero(ok)[0], y[ok])
    ys = np.convolve(np.pad(y, 2, mode="edge"), np.array([1, 2, 3, 2, 1]) / 9.0, mode="valid")
    lo, hi = int(0.02 / step), int(0.14 / step)
    for i in range(lo, hi):
        if ys[i] >= ys[i - 1] and ys[i] >= ys[i + 1]:
            return float(zs[i])
    # no recess (e.g. MakeHuman's un-calibrated macro body during the Basis solve): the most
    # recessed point 2..10 cm below the nipple
    return float(zs[lo + int(np.argmax(ys[lo:int(0.10 / step)]))])


def torso_strip(mesh, h):
    """WP12: the torso loop at height h above the floor as mesh edges (a, b) and the parameter t of
    the crossing on each (the skin line a tape at that height touches on this mesh)."""
    V, F = mesh_arrays(mesh)
    z = V[:, 2].min() + h
    comps = slice_plane((V, F), (0.0, 0.0, z), (0.0, 0.0, 1.0))
    spanning = [c for c in comps if c["points"][:, 0].min() < 0 < c["points"][:, 0].max()]
    best = min(spanning or comps, key=lambda c: abs(c["centroid"][0]))
    return {"edges": best["edges"], "t": best["t"]}


def underbust_circumference(V, strip):
    """WP12: tape around the ribcage just below the breasts. The tape lies on the skin line of the
    Basis underbust loop (`strip`, found once on the Basis) wherever the body moves it; convex-hull
    perimeter in the horizontal plane. A large, low breast hangs in front of that skin line; like a
    real underbust tape the measurement goes under it (a fixed horizontal slice would cut through it)."""
    e, t = strip["edges"], strip["t"][:, None]
    P = V[e[:, 0]] + (V[e[:, 1]] - V[e[:, 0]]) * t
    return hull_perimeter_2d(P[:, :2])


def measure_all(mesh, L):
    """All PLAN.md section 4 measurements of a (V, F) mesh in centimetres. Round 5 / WP12: if the
    landmarks have an `underbust` height (female body), also `breast` = chest (bust at the nipple
    height) - underbust circumference, both horizontal tape (convex hull) loops of the torso."""
    V, F = mesh_arrays(mesh)
    m = (V, F)
    H = L["heights"]
    if "underbust" in H:
        out = measure_all(mesh, {**L, "heights": {k: v for k, v in H.items() if k != "underbust"}})
        z0 = V[:, 2].min()
        out["breast"] = 100 * (torso_circumference(m, V[L["nippleIdx"], 2] - z0) - underbust_circumference(V, L["underbustStrip"]))
        return out
    return {
        "height": 100 * stature(V),
        "shoulderWidth": 100 * shoulder_width(V, L),
        "chest": 100 * torso_circumference(m, H["chest"]),
        "waist": 100 * torso_circumference(m, H["waist"]),
        "hips": 100 * torso_circumference(m, H["hips"]),
        "thigh": 100 * thigh_circumference(m, H["thigh"]),
        "upperArm": 100 * plane_circumference(m, L["upperArmOrigin"], L["upperArmNormal"]),
        "armLength": 100 * arm_length(V, L),
        "legLength": 100 * crotch_height(m),
        "headWidth": 100 * head_breadth(V, F, L["headBand"], ref=L.get("headRef")),
    }


# --------------------------------------------------------------------------- landmarks
def _ring(V, centre, normal, radius, half=0.008):
    """Indices of vertices within `half` of the plane through `centre` and within `radius`
    of `centre` (a ring of the limb around a joint)."""
    d = np.asarray(normal, dtype=np.float64)
    d = d / np.linalg.norm(d)
    q = V - np.asarray(centre)
    t = q @ d
    rho = np.linalg.norm(q - t[:, None] * d, axis=1)
    return np.nonzero((np.abs(t) < half) & (rho < radius))[0]


def find_landmarks(V, F, joints, fixed=None):
    """Landmarks on the Basis body (V, F). `joints` holds Blender-space centres of the
    MakeHuman joint helpers of the left side: shoulder, elbow, wrist.
    `fixed` may give vertex indices {"nipple": i, "navel": j} found once on a reference mesh
    with the same topology (HM08), which keeps the landmarks stable while the shape changes.
    Returns a dict usable by measure_all (heights are above the floor)."""
    z0 = V[:, 2].min()
    S = stature(V)
    sh, el, wr = (np.asarray(joints[k], dtype=np.float64) for k in ("shoulder", "elbow", "wrist"))
    crotch = crotch_height((V, F))

    # nipple: most anterior (min y) point of the left breast/pectoral region
    sel = np.nonzero((V[:, 0] > 0.04) & (V[:, 0] < 0.16) & (V[:, 2] > z0 + 0.66 * S)
                     & (V[:, 2] < z0 + 0.78 * S))[0]
    nipple = sel[np.argmin(V[sel, 1])]
    if fixed and "nipple" in fixed:
        nipple = fixed["nipple"]

    # navel: deepest (max y) point of the anterior midline between 0.54 and 0.66 x stature
    sel = np.nonzero((np.abs(V[:, 0]) < 0.004) & (V[:, 2] > z0 + 0.54 * S)
                     & (V[:, 2] < z0 + 0.66 * S) & (V[:, 1] < -0.03))[0]
    sel = sel[np.argsort(V[sel, 2])]
    y = V[sel, 1]
    # local maximum of depth: point whose y exceeds the front profile interpolated across it
    best, navel = -1.0, sel[len(sel) // 2]
    for i in range(len(sel)):
        lo = sel[(V[sel, 2] < V[sel[i], 2] - 0.025) & (V[sel, 2] > V[sel[i], 2] - 0.045)]
        hi = sel[(V[sel, 2] > V[sel[i], 2] + 0.025) & (V[sel, 2] < V[sel[i], 2] + 0.045)]
        if len(lo) == 0 or len(hi) == 0:
            continue
        dent = y[i] - 0.5 * (V[lo, 1].mean() + V[hi, 1].mean())
        if dent > best:
            best, navel = dent, sel[i]

    if fixed and "navel" in fixed:
        navel = fixed["navel"]

    # buttock: most posterior (max y) point between crotch and navel
    zn = V[navel, 2]
    sel = np.nonzero((np.abs(V[:, 0]) < 0.14) & (V[:, 2] > z0 + crotch) & (V[:, 2] < zn))[0]
    butt = sel[np.argmax(V[sel, 1])]

    # acromion: highest point of the shoulder above the joint (within 3.5 cm of its x, y)
    sel = np.nonzero((np.hypot(V[:, 0] - sh[0], V[:, 1] - sh[1]) < 0.035) & (V[:, 2] > sh[2]))[0]
    acromion = sel[np.argmax(V[sel, 2])]

    wrist = _ring(V, wr, wr - el, 0.06)
    elbow = _ring(V, el, (el - sh) / np.linalg.norm(el - sh) + (wr - el) / np.linalg.norm(wr - el), 0.07)

    ua = el - sh
    # head breadth band (m below the top of the head); the build passes the ear-bump start found
    # on the Basis (FaceOp ear region); the default is only used before that is known
    band = [0.02, 0.09]
    if fixed and "headBand" in fixed:
        band = [float(x) for x in fixed["headBand"]]
    if fixed and "headRef" in fixed:
        hr = int(fixed["headRef"])
        extra_ref = {"headRef": (hr, float(V[:, 2].max() - V[hr, 2])), "headRefPoint": [float(x) for x in V[hr]]}
    else:
        extra_ref = {}
    heights = {
        "chest": float(V[nipple, 2] - z0),
        "waist": float(V[navel, 2] - z0),
        "hips": float(V[butt, 2] - z0),
        "thigh": float(crotch - 0.025),
    }
    extra = {}
    if fixed and fixed.get("underbust"):
        # WP12 (female): underbust tape just below the inframammary fold
        fold = breast_fold(V, F, nipple)
        heights["underbust"] = float(fold - z0 - UNDERBUST_BELOW_FOLD)
        extra["breastFoldZ"] = float(fold - z0)
        extra["underbustStrip"] = torso_strip((V, F), heights["underbust"])
        extra["nippleIdx"] = int(nipple)
    return {
        **extra, **extra_ref,
        "heights": heights,
        "shoulderZ": float(sh[2] - z0),
        "headBand": band,
        "upperArmOrigin": [float(x) for x in 0.5 * (sh + el)],
        "upperArmNormal": [float(x) for x in ua / np.linalg.norm(ua)],
        "acromionIdx": int(acromion),
        "wristIdx": [int(i) for i in wrist],
        "elbowIdx": [int(i) for i in elbow],
        "points": {
            "nipple": V[nipple].tolist(), "navel": V[navel].tolist(),
            "buttock": V[butt].tolist(), "acromion": V[acromion].tolist(),
            "wrist": V[wrist].mean(axis=0).tolist(),
            "shoulderJoint": sh.tolist(), "elbowJoint": el.tolist(), "wristJoint": wr.tolist(),
        },
    }


def rebind_landmarks(L, V, F=None):
    """Map stored landmark points back to vertex indices of a (re-imported) mesh V."""
    L = dict(L)

    def nearest(p):
        return int(np.argmin(np.linalg.norm(V - np.asarray(p), axis=1)))

    P = {k: np.asarray(v) for k, v in L["points"].items()}
    sh, el, wr = P["shoulderJoint"], P["elbowJoint"], P["wristJoint"]
    L["acromionIdx"] = nearest(P["acromion"])
    if "underbust" in L["heights"]:
        L["underbustStrip"] = torso_strip((V, F), L["heights"]["underbust"])
        L["nippleIdx"] = nearest(P["nipple"])
    if "headRefPoint" in L:
        hr = nearest(L["headRefPoint"])
        L["headRef"] = (hr, float(V[:, 2].max() - V[hr, 2]))
    L["wristIdx"] = _ring(V, wr, wr - el, 0.06).tolist()
    L["elbowIdx"] = _ring(V, el, (el - sh) / np.linalg.norm(el - sh)
                          + (wr - el) / np.linalg.norm(wr - el), 0.07).tolist()
    return L


# --------------------------------------------------------------------------- CLI
def gltf_to_blender(p):  # glTF (x, y, z) -> Blender (x, -z, y)
    return [p[0], -p[2], p[1]]


def landmarks_from_bodies(body):
    """bodies.json landmarks (glTF Y-up, cm heights) -> measure_all landmarks (Blender, m)."""
    lm = body["landmarks"]
    pts = {k: gltf_to_blender(v) for k, v in lm["points"].items()}
    L = {
        "heights": {k: v / 100.0 for k, v in lm["heightsCm"].items()},
        "shoulderZ": lm["shoulderJointHeightCm"] / 100.0,
        "headBand": [x / 100.0 for x in lm["headBandFromTopCm"]],
        **({"headRefPoint": gltf_to_blender(lm["headBandRef"]["point"])} if "headBandRef" in lm else {}),
        "upperArmOrigin": gltf_to_blender(lm["upperArmPlane"]["origin"]),
        "upperArmNormal": gltf_to_blender(lm["upperArmPlane"]["normal"]),
        "points": pts,
    }
    return L


def _cli():
    import argparse
    import bpy
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--glb", required=True)
    ap.add_argument("--bodies", required=True)
    ap.add_argument("--sex", required=True, choices=["female", "male"])
    a = ap.parse_args(argv)
    with open(a.bodies) as f:
        body = json.load(f)["bodies"][a.sex]
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=a.glb)
    # skinned GLBs also import bone-display meshes: take the one with shape keys
    obj = next(o for o in bpy.data.objects if o.type == "MESH" and o.data.shape_keys is not None)
    V0, F = mesh_arrays(obj, "Basis")
    L = rebind_landmarks(landmarks_from_bodies(body), V0, F)
    sliders = {s["id"]: s for s in body["sliders"]}
    base = measure_all((V0, F), L)
    bad = 0
    print("%-18s %s" % ("Basis", " ".join("%s=%.1f" % kv for kv in base.items())))
    tol = {"headWidth": (0.1, 0.2)}     # WP8: tighter calibration for the head width
    for sid, v in base.items():
        ok = abs(v - sliders[sid]["default"]) <= tol.get(sid, (1.0, 1.5))[0]
        bad += not ok
        if not ok:
            print("  Basis %s %.2f != %s FAIL" % (sid, v, sliders[sid]["default"]))
    for kb in obj.data.shape_keys.key_blocks[1:]:
        sid, ext = kb.name.rsplit("_", 1)
        V = mesh_arrays(obj, kb.name)[0]
        val = measure_all((V, F), L)[sid]
        tgt = sliders[sid][ext]
        ok = abs(val - tgt) <= tol.get(sid, (1.0, 1.5))[1]
        bad += not ok
        print("%-18s target %6.1f measured %6.2f %s" % (kb.name, tgt, val, "ok" if ok else "FAIL"))
    print("RESULT", "PASS" if bad == 0 else "FAIL (%d)" % bad)


if __name__ == "__main__":
    _cli()
