"""Measurement utilities for the MyCloset mannequin.

Pure numpy; `bpy` is only needed for `mesh_arrays()` on Blender objects and for the
standalone CLI. All functions work in Blender coordinates: Z up, metres, the mannequin
faces -Y, its left side is +X, the floor is z = min(z).

A "mesh" argument is either a Blender object / mesh, or a tuple (V, F) with
V: (N, 3) float vertex positions and F: (M, 3) int triangle indices.

Definitions (PLAN.md section 4):
  stature            floor to top of head (z extent).
  shoulder_width     bideltoid: x extent of all vertices in a thin band around the
                     shoulder-joint height ([joint - 2 cm, joint + 6 cm]).
  circumference_at   horizontal slice at height y, the closed loop of the requested
                     part, perimeter of its convex hull (= a tape measure).
                     region: "torso", "thigh_left", "thigh_right".
  upper_arm_circumference   slice perpendicular to the arm axis at mid-biceps.
  inseam             crotch (lowest point of the x = 0 slice) to floor.
  arm_length         shoulder joint centre to wrist centre. The wrist centre is the
                     centroid of the ring of vertices that sit on the wrist plane of the
                     *basis* mesh, so it follows any morph exactly.

Standalone QA (imports the exported GLB and measures Basis and every morph):
  Blender -b -P blender/measure.py -- --glb public/mannequin/mannequin.glb \
      --manifest public/mannequin/mannequin.json
"""
import json
import math
import sys

import numpy as np

# Landmark heights as fractions of stature (Basis). The build script writes the
# final numbers (plus absolute heights) into the manifest under "landmarks".
DEFAULT_FRACTIONS = {
    "chest": 0.722,      # nipple line
    "waist": 0.618,      # narrowest torso point of the Basis
    "hip": 0.522,        # widest point of the hips
}


# --------------------------------------------------------------------------- mesh io
def mesh_arrays(mesh, shape_key=None):
    """Return (V, F) numpy arrays for a (V, F) tuple or a Blender object/mesh.

    shape_key: name of a shape key whose coordinates are returned instead of the
    evaluated vertex positions (Blender only)."""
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
    order = np.lexsort((P[:, 1], P[:, 0]))
    P = P[order]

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

    lower = half(P)
    upper = half(P[::-1])
    hull = np.array(lower[:-1] + upper[:-1])
    return float(np.linalg.norm(hull - np.roll(hull, -1, axis=0), axis=1).sum())


def slice_plane(mesh, origin, normal):
    """Intersect the mesh with a plane. Returns a list of connected loop components,
    each a dict: points (K, 3), centroid (3,), perimeter (convex hull, metres),
    length (polyline length of the actual loop, metres)."""
    V, F = mesh_arrays(mesh)
    n, u, w = _plane_basis(normal)
    origin = np.asarray(origin, dtype=np.float64)
    d = (V - origin) @ n
    d = np.where(np.abs(d) < 1e-10, 1e-10, d)
    pos = d > 0
    pf = pos[F]
    c = pf.sum(axis=1)
    T = F[(c == 1) | (c == 2)]
    if len(T) == 0:
        return []
    P = pos[T]
    ea = T
    eb = T[:, [1, 2, 0]]
    cross = P != P[:, [1, 2, 0]]
    idx = np.argsort(~cross, axis=1, kind="stable")[:, :2]
    r = np.arange(len(T))[:, None]
    A = ea[r, idx]
    B = eb[r, idx]
    lo = np.minimum(A, B).astype(np.int64)
    hi = np.maximum(A, B).astype(np.int64)
    nv = len(V)
    keys = lo * nv + hi
    uk, inv = np.unique(keys.ravel(), return_inverse=True)
    inv = inv.reshape(-1, 2)
    lo_u, hi_u = uk // nv, uk % nv
    da, db = d[lo_u], d[hi_u]
    tpar = da / (da - db)
    pts = V[lo_u] + (V[hi_u] - V[lo_u]) * tpar[:, None]

    # union-find over segment endpoints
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
        sel = roots == rt
        cp = pts[sel]
        segsel = sel[inv[:, 0]]
        seg = inv[segsel]
        length = float(np.linalg.norm(pts[seg[:, 0]] - pts[seg[:, 1]], axis=1).sum())
        q = np.stack([(cp - origin) @ u, (cp - origin) @ w], axis=1)
        comps.append({
            "points": cp,
            "centroid": cp.mean(axis=0),
            "perimeter": hull_perimeter_2d(q),
            "length": length,
        })
    return comps


# --------------------------------------------------------------------------- metrics
def floor_z(mesh):
    V, _ = mesh_arrays(mesh)
    return float(V[:, 2].min())


def stature(mesh):
    """Floor to top of head, metres."""
    V, _ = mesh_arrays(mesh)
    return float(V[:, 2].max() - V[:, 2].min())


def crotch_height(mesh):
    """Height of the crotch above the floor: lowest point of the x = 0 slice."""
    V, F = mesh_arrays(mesh)
    z0 = V[:, 2].min()
    comps = slice_plane((V, F), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0))
    zs = np.concatenate([c["points"][:, 2] for c in comps])
    zs = zs[zs > z0 + 0.25 * (V[:, 2].max() - z0)]
    return float(zs.min() - z0)


def inseam(mesh):
    """Crotch to floor, metres."""
    return crotch_height(mesh)


def circumference_at(mesh, y, region="torso"):
    """Circumference (convex hull perimeter, metres) of the horizontal slice at height
    `y` above the floor (Blender z), for region "torso", "thigh_left" or "thigh_right".
    The torso loop is the one closest to x = 0; a thigh loop is the one closest to the
    midline on that side (hands lie further out)."""
    V, F = mesh_arrays(mesh)
    z = V[:, 2].min() + y
    comps = slice_plane((V, F), (0.0, 0.0, z), (0.0, 0.0, 1.0))
    if not comps:
        raise ValueError("empty slice at %.3f" % y)
    if region == "torso":
        best = min(comps, key=lambda c: abs(c["centroid"][0]))
    elif region in ("thigh_left", "thigh_right"):
        s = 1.0 if region == "thigh_left" else -1.0
        side = [c for c in comps if c["centroid"][0] * s > 0.02]
        if not side:
            raise ValueError("no %s loop at %.3f" % (region, y))
        best = min(side, key=lambda c: abs(c["centroid"][0]))
    else:
        raise ValueError("unknown region %r" % region)
    return best["perimeter"]


def circumference_on_plane(mesh, origin, normal):
    """Convex hull perimeter of the slice loop closest to `origin` on the given plane."""
    comps = slice_plane(mesh, origin, normal)
    origin = np.asarray(origin, dtype=np.float64)
    best = min(comps, key=lambda c: np.linalg.norm(c["centroid"] - origin))
    return best["perimeter"]


def upper_arm_circumference(mesh, landmarks, side="left"):
    """Circumference of one upper arm at mid-biceps, perpendicular to the arm axis."""
    S = np.asarray(landmarks["shoulderJoint"][side], dtype=np.float64)
    d = np.asarray(landmarks["armDir"][side], dtype=np.float64)
    o = S + d * landmarks["midBicepsT"]
    return circumference_on_plane(mesh, o, d)


def shoulder_width(mesh, landmarks=None):
    """Bideltoid width (metres): x extent of the vertices within [joint - 2 cm,
    joint + 6 cm] of the shoulder-joint height. Without landmarks the joint height is
    taken as 0.807 x stature."""
    V, _ = mesh_arrays(mesh)
    z0 = V[:, 2].min()
    if landmarks is not None:
        zj = landmarks["shoulderJoint"]["left"][2] - z0
    else:
        zj = 0.807 * (V[:, 2].max() - z0)
    sel = (V[:, 2] >= z0 + zj - 0.02) & (V[:, 2] <= z0 + zj + 0.06)
    xs = V[sel, 0]
    return float(xs.max() - xs.min())


def wrist_ring(basis_V, landmarks, side="left", half_width=0.004):
    """Indices of basis vertices on the wrist plane (within +-half_width) near the axis."""
    S = np.asarray(landmarks["shoulderJoint"][side], dtype=np.float64)
    d = np.asarray(landmarks["armDir"][side], dtype=np.float64)
    q = basis_V - S
    t = q @ d
    rho = np.linalg.norm(q - t[:, None] * d, axis=1)
    sel = np.nonzero((np.abs(t - landmarks["wristT"]) < half_width) & (rho < 0.05))[0]
    return sel


def arm_length(mesh, landmarks, side="left", basis=None):
    """Shoulder joint to wrist (metres). `basis` is the (V, F) of the Basis shape that
    defines the wrist ring; defaults to the mesh itself."""
    V, F = mesh_arrays(mesh)
    B = V if basis is None else mesh_arrays(basis)[0]
    ring = wrist_ring(B, landmarks, side)
    S = np.asarray(landmarks["shoulderJoint"][side], dtype=np.float64)
    return float(np.linalg.norm(V[ring].mean(axis=0) - S))


def measure_all(mesh, landmarks, basis=None):
    """All PLAN.md section 4 measurements in centimetres (circumferences at the fixed
    Basis landmark heights)."""
    V, F = mesh_arrays(mesh)
    m = (V, F)
    L = landmarks
    return {
        "height": 100 * stature(m),
        "shoulderWidth": 100 * shoulder_width(m, L),
        "chest": 100 * circumference_at(m, L["heights"]["chest"], "torso"),
        "waist": 100 * circumference_at(m, L["heights"]["waist"], "torso"),
        "hips": 100 * circumference_at(m, L["heights"]["hip"], "torso"),
        "thigh": 100 * circumference_at(m, L["heights"]["thigh"], "thigh_left"),
        "upperArm": 100 * upper_arm_circumference(m, L, "left"),
        "armLength": 100 * arm_length(m, L, "left", basis),
        "legLength": 100 * inseam(m),
    }


# --------------------------------------------------------------------------- CLI
def _landmarks_from_manifest(man):
    """Convert manifest landmarks (glTF Y-up) back to Blender Z-up metres."""
    lm = man["landmarks"]

    def to_blender(p):  # glTF (x, y, z) -> Blender (x, -z, y)
        return [p[0], -p[2], p[1]]

    return {
        "heights": {k: v / 100.0 for k, v in lm["heightsCm"].items()},
        "shoulderJoint": {s: to_blender(p) for s, p in lm["shoulderJoint"].items()},
        "armDir": {s: to_blender(p) for s, p in lm["armDir"].items()},
        "midBicepsT": lm["midBicepsT"],
        "wristT": lm["wristT"],
    }


def _cli():
    import bpy
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--glb", required=True)
    ap.add_argument("--manifest", required=True)
    a = ap.parse_args(argv)
    with open(a.manifest) as f:
        man = json.load(f)
    L = _landmarks_from_manifest(man)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=a.glb)
    obj = next(o for o in bpy.data.objects if o.type == "MESH")
    basis = mesh_arrays(obj, "Basis") if obj.data.shape_keys else mesh_arrays(obj)
    sliders = {s["id"]: s for s in man["sliders"]}
    base = measure_all(basis, L, basis)
    print("%-16s %s" % ("Basis", " ".join("%s=%.1f" % kv for kv in base.items())))
    bad = 0
    for kb in obj.data.shape_keys.key_blocks[1:]:
        sid, ext = kb.name.rsplit("_", 1)
        V = mesh_arrays(obj, kb.name)[0]
        val = measure_all((V, basis[1]), L, basis)[sid]
        tgt = sliders[sid][ext]
        ok = abs(val - tgt) <= 1.5
        bad += not ok
        print("%-16s target %6.1f measured %6.1f %s" % (kb.name, tgt, val, "ok" if ok else "FAIL"))
    print("RESULT", "PASS" if bad == 0 else "FAIL (%d)" % bad)


if __name__ == "__main__":
    _cli()
