"""Build the MyCloset parametric mannequin (PLAN.md sections 4, 5, 7).

Run headless from the project root:
  /Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_mannequin.py -- \
      --out public/mannequin/mannequin.glb --manifest public/mannequin/mannequin.json

Pipeline (all procedural, no manual steps):
  1. Signed distance field of the body (lofted superellipse torso + round cones and
     ellipsoids for head, neck, arms, mitten hands, legs, feet, joined with smooth-min),
     sampled on a 5 mm grid in numpy, polygonised with OpenVDB (bundled with Blender).
  2. Blender voxel remesh (voxel size chosen for ~24k vertices), Taubin smoothing,
     triangulation.
  3. Basis calibration: the Basis is nudged with the same regional deformations the
     morphs use until it measures the PLAN.md "default" column.
  4. Soft region weights (stored as vertex groups) and 16 shape keys, each calibrated
     with blender/measure.py by a secant search on its deformation amount.
  5. GLB export (morph targets + morph normals, Y-up, no compression), manifest JSON,
     Workbench review renders.
Blender coordinates: Z up, metres, mannequin faces -Y (glTF +Z), its left side is +X.
"""
import argparse
import json
import math
import os
import sys
import time

import bpy
import bmesh
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import measure as M  # noqa: E402

T0 = time.time()


def log(*a):
    print("[%6.1fs]" % (time.time() - T0), *a, flush=True)


# =========================================================================== contract
SLIDERS = [  # id, label, min, default, max (cm) -- PLAN.md section 4
    ("height", "Height", 150, 170, 195),
    ("shoulderWidth", "Shoulder width", 36, 44, 56),
    ("chest", "Chest", 75, 92, 125),
    ("waist", "Waist", 60, 76, 120),
    ("hips", "Hips", 80, 96, 130),
    ("thigh", "Thigh", 42, 55, 75),
    ("upperArm", "Upper arm", 22, 29, 42),
    ("armLength", "Arm length", 38, 46, 60),
    ("legLength", "Leg length", 65, 78, 95),
]
MORPH_IDS = [s[0] for s in SLIDERS if s[0] != "height"]
TOL_CM = 1.5        # contract tolerance
AIM_CM = 0.15       # what the solver aims for
MAT_SRGB = (0xD9, 0xD9, 0xD6)

# =========================================================================== design
H_GRID = 0.005                  # SDF sample spacing (m)
TARGET_VERTS = (17000, 20500)   # accepted vertex range after remesh (keeps GLB < 6 MB)
THETA = math.radians(20.0)      # A-pose abduction
UA_LEN, FA_LEN, HAND_LEN = 0.255, 0.205, 0.175
WRIST_T = UA_LEN + FA_LEN       # 0.46 = armLength default
MID_BICEPS_T = 0.5 * UA_LEN

# torso loft keyframes: z, half-width a (x), half-depth b (y), centre y, exponent n
TORSO_KEYS = np.array([
    [0.795, 0.060, 0.050, 0.020, 2.0],
    [0.825, 0.118, 0.092, 0.020, 2.2],
    [0.860, 0.150, 0.118, 0.020, 2.4],
    [0.895, 0.155, 0.119, 0.016, 2.4],
    [0.960, 0.150, 0.110, 0.008, 2.3],
    [1.050, 0.133, 0.098, 0.002, 2.2],
    [1.140, 0.143, 0.115, -0.004, 2.2],
    [1.230, 0.153, 0.137, -0.008, 2.3],
    [1.300, 0.154, 0.124, 0.000, 2.4],
    [1.355, 0.150, 0.100, 0.008, 2.6],
    [1.405, 0.128, 0.080, 0.012, 2.6],
    [1.440, 0.085, 0.064, 0.014, 2.2],
    [1.470, 0.052, 0.052, 0.015, 2.0],
])
TORSO_Z0, TORSO_Z1 = 0.795, 1.470


def v3(*a):
    return np.array(a, dtype=np.float64)


def unit(a):
    return a / np.linalg.norm(a)


def design_landmarks():
    """Skeleton points of the design (both sides). 'left' = +X."""
    L = {"shoulderJoint": {}, "armDir": {}, "armOut": {}, "hip": {}, "knee": {}, "ankle": {}}
    for side, s in (("left", 1.0), ("right", -1.0)):
        L["shoulderJoint"][side] = v3(0.172 * s, 0.010, 1.372)
        L["armDir"][side] = v3(s * math.sin(THETA), 0.0, -math.cos(THETA))
        L["armOut"][side] = v3(s * math.cos(THETA), 0.0, math.sin(THETA))
        L["hip"][side] = v3(0.098 * s, 0.012, 0.905)
        L["knee"][side] = v3(0.105 * s, -0.002, 0.500)
        L["ankle"][side] = v3(0.114 * s, 0.022, 0.088)
    L["midBicepsT"] = MID_BICEPS_T
    L["wristT"] = WRIST_T
    return L


# =========================================================================== SDF
def smin(a, b, k):
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b * (1.0 - h) + a * h - k * h * (1.0 - h)


def smax(a, b, k):
    return -smin(-a, -b, k)


class TorsoProfile:
    """Smoothed tabulated torso cross-section parameters as functions of z."""

    def __init__(self, keys=TORSO_KEYS, scale=None):
        z = np.arange(0.70, 1.55, 0.001)
        self.z = z
        cols = []
        for c in range(1, 5):
            y = np.interp(z, keys[:, 0], keys[:, c])
            sig = 18  # mm
            ker = np.exp(-0.5 * (np.arange(-3 * sig, 3 * sig + 1) / sig) ** 2)
            ker /= ker.sum()
            yp = np.pad(y, 3 * sig, mode="edge")
            cols.append(np.convolve(yp, ker, mode="valid"))
        self.a, self.b, self.yc, self.n = cols

    def at(self, z):
        return (np.interp(z, self.z, self.a), np.interp(z, self.z, self.b),
                np.interp(z, self.z, self.yc), np.interp(z, self.z, self.n))


PROFILE = TorsoProfile()


def sd_torso(px, py, pz):
    a, b, yc, n = PROFILE.at(pz)
    ax = np.abs(px)
    ay = np.abs(py - yc)
    r = ((ax / a) ** n + (ay / b) ** n) ** (1.0 / n)
    ln = np.sqrt(ax * ax + ay * ay) + 1e-9
    scale = a * b / np.sqrt((b * ax / ln) ** 2 + (a * ay / ln) ** 2)
    d = (r - 1.0) * scale
    dz = np.maximum(TORSO_Z0 - pz, pz - TORSO_Z1)
    return smax(d, dz, 0.02)


def sd_round_cone(a, b, r1, r2):
    a = np.asarray(a, float)
    b = np.asarray(b, float)
    ba = b - a
    l2 = ba @ ba
    rr = r1 - r2
    a2 = l2 - rr * rr
    il2 = 1.0 / l2

    def f(px, py, pz):
        pax, pay, paz = px - a[0], py - a[1], pz - a[2]
        y = pax * ba[0] + pay * ba[1] + paz * ba[2]
        z = y - l2
        qx, qy, qz = pax * l2 - ba[0] * y, pay * l2 - ba[1] * y, paz * l2 - ba[2] * y
        x2 = qx * qx + qy * qy + qz * qz
        y2 = y * y * l2
        z2 = z * z * l2
        k = np.sign(rr) * rr * rr * x2
        d_end = np.sqrt(x2 + z2) * il2 - r2
        d_start = np.sqrt(x2 + y2) * il2 - r1
        d_mid = (np.sqrt(np.maximum(x2 * a2 * il2, 0.0)) + y * rr) * il2 - r1
        return np.where(np.sign(z) * a2 * z2 > k, d_end,
                        np.where(np.sign(y) * a2 * y2 < k, d_start, d_mid))

    lo = np.minimum(a, b) - max(r1, r2)
    hi = np.maximum(a, b) + max(r1, r2)
    return f, lo, hi


def sd_ellipsoid(c, axes, radii):
    """axes: 3 orthonormal vectors (rows), radii along them."""
    c = np.asarray(c, float)
    R = np.asarray(axes, float)
    rad = np.asarray(radii, float)

    def f(px, py, pz):
        qx, qy, qz = px - c[0], py - c[1], pz - c[2]
        l = [(qx * R[i, 0] + qy * R[i, 1] + qz * R[i, 2]) for i in range(3)]
        k0 = np.sqrt(sum((l[i] / rad[i]) ** 2 for i in range(3)))
        k1 = np.sqrt(sum((l[i] / rad[i] ** 2) ** 2 for i in range(3))) + 1e-12
        return k0 * (k0 - 1.0) / k1

    m = rad.max()
    return f, c - m, c + m


def body_primitives(L):
    """Two lists of (sdf_fn, aabb_lo, aabb_hi, blend_k): upper body and legs. The legs
    are unioned among themselves first so the two thighs do not web together."""
    P = []
    G = []
    P.append((sd_torso, v3(-0.25, -0.20, TORSO_Z0 - 0.03), v3(0.25, 0.20, TORSO_Z1 + 0.03), 0.0))
    P.append(sd_round_cone(v3(0, 0.012, 1.420), v3(0, 0.020, 1.535), 0.057, 0.049) + (0.025,))
    P.append(sd_ellipsoid(v3(0, 0.006, 1.588), np.eye(3), (0.077, 0.093, 0.110)) + (0.030,))
    for side, s in (("left", 1.0), ("right", -1.0)):
        S, d, n = L["shoulderJoint"][side], L["armDir"][side], L["armOut"][side]
        E = S + UA_LEN * d
        W = S + WRIST_T * d
        # trapezius / clavicle slope and deltoid
        P.append(sd_round_cone(v3(0.030 * s, 0.020, 1.448), S + v3(-0.025 * s, 0, 0.022), 0.040, 0.042) + (0.035,))
        P.append(sd_round_cone(S - 0.010 * d, S + 0.075 * d, 0.051, 0.047) + (0.022,))
        P.append(sd_round_cone(S + 0.06 * d, E, 0.050, 0.038) + (0.015,))
        P.append(sd_round_cone(E, W, 0.038, 0.0265) + (0.012,))
        y = v3(0, 1, 0)
        P.append(sd_ellipsoid(W + 0.083 * d, (d, n, y), (0.092, 0.021, 0.043)) + (0.014,))
        # legs
        Hh, K, A = L["hip"][side], L["knee"][side], L["ankle"][side]
        Mt = Hh + 0.40 * (K - Hh)
        G.append(sd_round_cone(Hh, Mt, 0.094, 0.087) + (0.0 if side == "left" else -1.0,))
        G.append(sd_round_cone(Mt, K, 0.087, 0.054) + (0.020,))
        G.append(sd_round_cone(K, A, 0.053, 0.034) + (0.030,))
        C = K + 0.32 * (A - K) + v3(0, 0.012, 0)
        G.append(sd_ellipsoid(C, np.eye(3), (0.046, 0.048, 0.110)) + (0.040,))
        # feet (toes point -Y, slightly outward)
        heel = A + v3(0.002 * s, 0.028, -0.052)
        toe = A + v3(0.022 * s, -0.175, -0.066)
        G.append(sd_round_cone(heel, toe, 0.036, 0.022) + (0.030,))
        fc = A + v3(0.010 * s, -0.060, -0.055)
        fd = unit(toe - heel)
        fx = unit(np.cross(fd, v3(0, 0, 1)))
        G.append(sd_ellipsoid(fc, (fd, fx, np.cross(fd, fx)), (0.115, 0.043, 0.032)) + (0.020,))
    return P, G


def build_sdf(L):
    h = H_GRID
    lo = v3(-0.52, -0.30, -0.02)
    hi = v3(0.52, 0.22, 1.74)
    nx, ny, nz = (np.ceil((hi - lo) / h).astype(int) + 1)
    xs = (lo[0] + h * np.arange(nx)).astype(np.float32)
    ys = (lo[1] + h * np.arange(ny)).astype(np.float32)
    zs = (lo[2] + h * np.arange(nz)).astype(np.float32)
    body, legs = body_primitives(L)
    F = add_prims(body, xs, ys, zs)
    FL = add_prims(legs, xs, ys, zs)
    F = smin(F, FL, LEG_BLEND).astype(np.float32)
    F = np.maximum(F, -zs[None, None, :])     # flat soles at z = 0
    band = 3 * h
    F = np.clip(F, -band, band).astype(np.float32)
    return F, lo, h, band


LEG_BLEND = 0.035


def add_prims(prims, xs, ys, zs):
    """Sequential smooth union; k == 0 means plain min, k < 0 starts a new plain-min
    group member (used for the second leg)."""
    h = xs[1] - xs[0]
    nx, ny, nz = len(xs), len(ys), len(zs)
    F = np.full((nx, ny, nz), 1.0, dtype=np.float32)
    for fn, plo, phi, k in prims:
        m = max(k, 0.0) + 3 * h
        i0 = np.clip(np.searchsorted(xs, plo[0] - m), 0, nx); i1 = np.clip(np.searchsorted(xs, phi[0] + m), 0, nx)
        j0 = np.clip(np.searchsorted(ys, plo[1] - m), 0, ny); j1 = np.clip(np.searchsorted(ys, phi[1] + m), 0, ny)
        k0 = np.clip(np.searchsorted(zs, plo[2] - m), 0, nz); k1 = np.clip(np.searchsorted(zs, phi[2] + m), 0, nz)
        px = xs[i0:i1, None, None]
        py = ys[None, j0:j1, None]
        pz = zs[None, None, k0:k1]
        d = fn(px, py, pz).astype(np.float32)
        blk = F[i0:i1, j0:j1, k0:k1]
        F[i0:i1, j0:j1, k0:k1] = np.minimum(blk, d) if k <= 0 else smin(blk, d, k)
    return F


def polygonize(F, lo, h, band):
    import openvdb
    g = openvdb.FloatGrid(band)
    g.copyFromArray(F)
    pts, quads = g.convertToQuads(0.0)
    V = lo + np.asarray(pts, dtype=np.float64) * h
    Q = np.asarray(quads, dtype=np.int64)
    return V, Q


# =========================================================================== mesh ops
def new_mesh_object(name, V, faces):
    me = bpy.data.meshes.new(name)
    me.from_pydata(V.tolist(), [], faces.tolist())
    me.update()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def get_co(me):
    co = np.empty(len(me.vertices) * 3)
    me.vertices.foreach_get("co", co)
    return co.reshape(-1, 3)


def set_co(me, V):
    me.vertices.foreach_set("co", np.asarray(V, dtype=np.float64).ravel())
    me.update()


def signed_volume(V, faces):
    tri = []
    f = np.asarray(faces)
    for i in range(1, f.shape[1] - 1):
        tri.append(f[:, [0, i, i + 1]])
    T = np.concatenate(tri)
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6.0)


def mesh_area(V, faces):
    f = np.asarray(faces)
    tri = np.concatenate([f[:, [0, i, i + 1]] for i in range(1, f.shape[1] - 1)])
    a, b, c = V[tri[:, 0]], V[tri[:, 1]], V[tri[:, 2]]
    return float(0.5 * np.linalg.norm(np.cross(b - a, c - a), axis=1).sum())


def taubin(V, E, iters=12, lam=0.5, mu=-0.53):
    n = len(V)
    i, j = E[:, 0], E[:, 1]
    deg = np.bincount(i, minlength=n) + np.bincount(j, minlength=n)
    deg = np.maximum(deg, 1)[:, None]
    for _ in range(iters):
        for f in (lam, mu):
            acc = np.stack([np.bincount(i, V[j, c], n) + np.bincount(j, V[i, c], n) for c in range(3)], 1)
            V = V + f * (acc / deg - V)
    return V


def build_base_mesh(L):
    log("sampling SDF")
    F, lo, h, band = build_sdf(L)
    log("grid", F.shape, "polygonizing")
    V, Q = polygonize(F, lo, h, band)
    if signed_volume(V, Q) < 0:
        Q = Q[:, ::-1]
    area = mesh_area(V, Q)
    log("vdb mesh: %d verts, area %.3f m2" % (len(V), area))
    ob = new_mesh_object("Mannequin", V, Q)
    bpy.context.view_layer.objects.active = ob
    ob.select_set(True)
    goal = 0.5 * (TARGET_VERTS[0] + TARGET_VERTS[1])
    voxel = math.sqrt(1.45 * area / goal)   # voxel remesh yields ~1.45 * area / voxel^2 verts
    for attempt in range(5):
        me = ob.data
        me.remesh_voxel_size = voxel
        me.remesh_voxel_adaptivity = 0.0
        bpy.ops.object.voxel_remesh()
        nv = len(ob.data.vertices)
        log("voxel remesh %.4f m -> %d verts" % (voxel, nv))
        if TARGET_VERTS[0] <= nv <= TARGET_VERTS[1]:
            break
        # outside the budget: rebuild from the VDB mesh with a corrected voxel size
        voxel *= math.sqrt(nv / goal)
        old = ob.data
        ob.data = bpy.data.meshes.new("Mannequin")
        ob.data.from_pydata(V.tolist(), [], Q.tolist())
        bpy.data.meshes.remove(old)
    me = ob.data
    E = np.empty(len(me.edges) * 2, dtype=np.int64)
    me.edges.foreach_get("vertices", E)
    Vm = taubin(get_co(me), E.reshape(-1, 2), iters=25)
    set_co(me, Vm)
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bm.to_mesh(me)
    bm.free()
    me.update()
    me.name = "Mannequin"
    return ob


# =========================================================================== weights
def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def band(x, c, plateau, fall_lo, fall_hi=None):
    """1 within c +- plateau, smooth falloff to 0 over fall_lo below / fall_hi above."""
    fall_hi = fall_lo if fall_hi is None else fall_hi
    lo = smoothstep(c - plateau - fall_lo, c - plateau, x)
    hi = 1.0 - smoothstep(c + plateau, c + plateau + fall_hi, x)
    return lo * hi


def ramp_c1(x, x0, x1, a=0.25):
    """0 below x0, 1 above x1, C1 quadratic ease at both ends (fraction a of span)."""
    t = np.clip((x - x0) / (x1 - x0), 0.0, 1.0)
    # trapezoidal velocity profile integrated
    v = 1.0 / (1.0 - a)
    out = np.where(t < a, 0.5 * v * t * t / a,
                   np.where(t > 1 - a, 1.0 - 0.5 * v * (1 - t) ** 2 / a, v * (t - 0.5 * a)))
    return out


ARM_R_T = np.array([-0.05, 0.0, 0.03, 0.255, 0.44, 0.46, 0.50, 0.56, 0.62, 0.66])
ARM_R_R = np.array([0.052, 0.052, 0.048, 0.037, 0.028, 0.030, 0.044, 0.046, 0.040, 0.020])


def arm_frame(P, L, side):
    S, d = L["shoulderJoint"][side], L["armDir"][side]
    q = P - S
    t = q @ d
    perp = q - t[:, None] * d
    return t, perp, np.linalg.norm(perp, axis=1)


def arm_mask(P, L, side):
    """1 on the arm (incl. deltoid and hand), 0 on the torso; soft at the axilla.
    A point is 'arm' when it is closer to the arm surface than to the torso surface."""
    s = 1.0 if side == "left" else -1.0
    t, _, rho = arm_frame(P, L, side)
    d_arm = rho - np.interp(t, ARM_R_T, ARM_R_R)
    d_arm = np.where(t < -0.05, d_arm + (-0.05 - t), d_arm)
    d_arm = np.where(t > 0.66, d_arm + (t - 0.66), d_arm)
    d_tor = sd_torso(P[:, 0], P[:, 1], P[:, 2])
    m = smoothstep(-0.015, 0.015, d_tor - d_arm) * (1.0 - smoothstep(0.03, 0.06, d_arm))
    # above the joint the shoulder cap belongs to the clavicle weight, not the arm
    # (otherwise the trapezius ridge, which lies outside the torso loft, reads as arm)
    m = m * smoothstep(-0.08, -0.03, t)
    return m * (P[:, 0] * s > 0)


def compute_weights(V, L):
    """Per-vertex region weights for every morph (dict of arrays)."""
    W = {}
    am = {sd: arm_mask(V, L, sd) for sd in ("left", "right")}
    arm_any = np.clip(am["left"] + am["right"], 0, 1)
    torso = 1.0 - arm_any
    z = V[:, 2]
    hz = L["heights"]
    W["arm_any"] = arm_any
    for side in ("left", "right"):
        W["arm_" + side] = am[side]
        t, _, _ = arm_frame(V, L, side)
        W["armT_" + side] = t
    # torso circumference bands
    # torso circumference bands: a partition of unity between the landmark heights, so
    # each key is exactly 0 at the other keys' measurement heights and combined
    # extremes interpolate smoothly instead of forming rings
    zc, zw, zh = hz["chest"], hz["waist"], hz["hip"]
    Sz0 = L["shoulderJoint"]["left"][2]
    W["chest"] = torso * smoothstep(zw, zc, z) * (1.0 - smoothstep(zc + 0.04, Sz0 + 0.05, z))
    W["waist"] = torso * smoothstep(zh, zw, z) * (1.0 - smoothstep(zw, zc, z))
    W["hips"] = torso * smoothstep(hz["crotch"] - 0.16, zh, z) * (1.0 - smoothstep(zh, zw, z))
    # thighs (side by sign of x), radial around each thigh axis
    crotch = hz["crotch"]
    knee_z = L["knee"]["left"][2]
    th = torso * band(z, 0.5 * (knee_z + 0.14 + crotch - 0.02), 0.5 * (crotch - 0.02 - knee_z - 0.14), 0.11, 0.15)
    W["thigh"] = th * smoothstep(0.0, 0.025, np.abs(V[:, 0]))
    # upper arms, radial around the arm axis
    ua = np.zeros(len(V))
    for side in ("left", "right"):
        ua += am[side] * band(W["armT_" + side], MID_BICEPS_T, 0.03, 0.09, 0.09)
    W["upperArm"] = ua
    # arm length: ramp from shoulder joint to wrist, hand rigid
    al = np.zeros(len(V))
    for side in ("left", "right"):
        al += am[side] * ramp_c1(W["armT_" + side], 0.0, WRIST_T, 0.3)
    W["armLength"] = al
    # leg length: everything above the crotch (and the arms) moves fully, the legs
    # stretch between ankle and crotch, feet stay
    ankle_z = L["ankle"]["left"][2] + 0.02
    W["legLength"] = arm_any + (1.0 - arm_any) * ramp_c1(z, ankle_z, crotch, 0.3)
    # shoulder width: arms translate laterally, clavicle area ramps in
    Sz = L["shoulderJoint"]["left"][2]
    Sx = abs(L["shoulderJoint"]["left"][0])
    clav = (smoothstep(0.05, Sx + 0.02, np.abs(V[:, 0])) * smoothstep(Sz - 0.10, Sz - 0.01, z)
            * (1.0 - smoothstep(1.445, 1.475, z)))
    # upper torso flanks next to the armpit travel with the arm so a narrowed arm does
    # not cut into the chest side
    ta, _, _, _ = PROFILE.at(z)
    flank = (smoothstep(0.55, 0.95, np.abs(V[:, 0]) / ta) * smoothstep(Sz - 0.20, Sz - 0.08, z)
             * (1.0 - smoothstep(Sz - 0.03, Sz + 0.03, z)))
    clav = np.maximum(clav, flank)
    W["shoulder_clav"] = clav
    prof = np.zeros(len(V))
    for side in ("left", "right"):
        t = W["armT_" + side]
        p = np.interp(t, [0.02, UA_LEN, 1.0], [1.0, 0.35, 0.35])
        prof += am[side] * p
    # Above the armpit every vertex (arm or torso) uses one monotone lateral ramp in |x|:
    # x' = x + s*d*g(|x|) cannot fold while d*g' < 1, so the deltoid never shears
    # against the chest. Below, arms (and the flanks) translate as a block.
    upper = smoothstep(0.04, Sx + 0.03, np.abs(V[:, 0])) * (1.0 - smoothstep(1.445, 1.475, z))
    zf = smoothstep(Sz - 0.10, Sz - 0.02, z)
    W["shoulder_max"] = zf * upper + (1.0 - zf) * np.maximum(arm_any, clav)
    W["shoulder_min"] = zf * upper + (1.0 - zf) * np.maximum(prof, clav)
    return W


# =========================================================================== deformations
def deform(key, p, V, W, L):
    """Return V deformed by region `key` with signed amount p (p = 0 -> V)."""
    X = V.copy()
    z = V[:, 2]
    if key in ("chest", "waist", "hips"):
        w = W[key]
        _, _, yc, _ = PROFILE.at(z)
        if p > 0:
            ax, ay = {"chest": (0.55, 1.15), "waist": (0.75, 1.10), "hips": (0.85, 1.05)}[key]
        else:
            ax, ay = 1.0, 1.0
        X[:, 0] = V[:, 0] * (1.0 + w * ax * p)
        X[:, 1] = yc + (V[:, 1] - yc) * (1.0 + w * ay * p)
    elif key == "thigh":
        w = W["thigh"]
        for side, s in (("left", 1.0), ("right", -1.0)):
            sel = (V[:, 0] * s) > 0
            Hh, K = L["hip"][side], L["knee"][side]
            ax = unit(K - Hh)
            q = V[sel] - Hh
            t = q @ ax
            u = q - t[:, None] * ax
            inner = (u[:, 0] * s) < 0
            disp = (w[sel] * p)[:, None] * u
            # the inner side grows less (continuous: u_x -> 0 at the switch)
            disp[:, 0] *= np.where(inner & (p > 0), 0.45, 1.0)
            Xs = V[sel] + disp
            # never let the inner thigh cross towards the other leg
            lim = np.minimum(V[sel, 0] * s, 0.004)
            Xs[:, 0] = s * np.maximum(Xs[:, 0] * s, lim)
            X[sel] = Xs
    elif key == "upperArm":
        w = W["upperArm"]
        for side in ("left", "right"):
            sel = W["arm_" + side] > 0
            S, d, n = L["shoulderJoint"][side], L["armDir"][side], L["armOut"][side]
            q = V[sel] - S
            t = q @ d
            u = q - t[:, None] * d
            un = u @ n
            f_n = np.where((un < 0) & (p > 0), 0.35 * p, p)
            ws = w[sel]
            X[sel] = V[sel] + (ws * f_n * un)[:, None] * n + (ws * p * (u - un[:, None] * n).T).T
    elif key == "armLength":
        w = W["armLength"]
        for side in ("left", "right"):
            sel = W["arm_" + side] > 0
            X[sel] += (w[sel] * p)[:, None] * L["armDir"][side]
    elif key == "legLength":
        X[:, 2] += W["legLength"] * p
    elif key == "shoulderWidth":
        w = W["shoulder_max"] if p >= 0 else W["shoulder_min"]
        X[:, 0] += np.sign(V[:, 0]) * w * p
    elif key == "neck":   # basis-only: stature correction through neck length
        X[:, 2] += smoothstep(1.40, 1.48, z) * p
    else:
        raise KeyError(key)
    return X


def metric(key, V, F, L, basis_V):
    m = (V, F)
    hz = L["heights"]
    if key == "height":
        return M.stature(m)
    if key == "shoulderWidth":
        return M.shoulder_width(m, L)
    if key == "chest":
        return M.circumference_at(m, hz["chest"], "torso")
    if key == "waist":
        return M.circumference_at(m, hz["waist"], "torso")
    if key == "hips":
        return M.circumference_at(m, hz["hip"], "torso")
    if key == "thigh":
        return 0.5 * (M.circumference_at(m, hz["thigh"], "thigh_left")
                      + M.circumference_at(m, hz["thigh"], "thigh_right"))
    if key == "upperArm":
        return 0.5 * (M.upper_arm_circumference(m, L, "left") + M.upper_arm_circumference(m, L, "right"))
    if key == "armLength":
        return 0.5 * (M.arm_length(m, L, "left", (basis_V, F)) + M.arm_length(m, L, "right", (basis_V, F)))
    if key == "legLength":
        return M.inseam(m)
    raise KeyError(key)


def first_guess(key, cur, target):
    if key in ("chest", "waist", "hips", "thigh", "upperArm"):
        return target / cur - 1.0
    if key == "shoulderWidth":
        return 0.5 * (target - cur)
    return target - cur


def solve(key, target, V, F, W, L, basis_V, metric_key=None, tol=AIM_CM / 100):
    """Secant search for the deformation amount p so that metric == target."""
    mk = metric_key or key
    f0 = metric(mk, V, F, L, basis_V) - target
    if abs(f0) < tol:
        return 0.0, V, f0 + target, 0
    p0, p1 = 0.0, first_guess(key, f0 + target, target)
    X = deform(key, p1, V, W, L)
    f1 = metric(mk, X, F, L, basis_V) - target
    it = 1
    while abs(f1) > tol and it < 14:
        if f1 == f0:
            break
        p2 = p1 - f1 * (p1 - p0) / (f1 - f0)
        p0, f0, p1 = p1, f1, p2
        X = deform(key, p1, V, W, L)
        f1 = metric(mk, X, F, L, basis_V) - target
        it += 1
    return p1, X, f1 + target, it


# =========================================================================== landmarks
def finalize_landmarks(V, F, L):
    """Fix the measurement heights on the current mesh (Basis)."""
    m = (V, F)
    st = M.stature(m)
    cr = M.crotch_height(m)
    hz = {
        "chest": M.DEFAULT_FRACTIONS["chest"] * st,
        "hip": M.DEFAULT_FRACTIONS["hip"] * st,
        "crotch": cr,
        "thigh": cr - 0.04,
    }
    # waist: narrowest torso point between 0.58 and 0.66 x stature
    zs = np.linspace(0.585 * st, 0.655 * st, 15)
    cs = [M.circumference_at(m, zz, "torso") for zz in zs]
    hz["waist"] = float(zs[int(np.argmin(cs))])
    L["heights"] = hz
    return L


def landmark_shift(L, key, p, W_fn):
    """Move skeleton landmarks along with a Basis correction."""
    pts, names = [], []
    for grp in ("shoulderJoint", "hip", "knee", "ankle"):
        for side in ("left", "right"):
            pts.append(L[grp][side])
            names.append((grp, side))
    P = np.array(pts)
    Wp = W_fn(P)
    X = deform(key, p, P, Wp, L)
    for (grp, side), x in zip(names, X):
        L[grp][side] = x


# =========================================================================== calibration
def rigid_shoulder(W):
    W = dict(W)
    W["shoulder_min"] = W["shoulder_max"]
    return W


def calibrate_basis(V, F, L):
    tgt = {sid: dflt / 100.0 for sid, _, _, dflt, _ in SLIDERS}
    order = ["legLength", "neck", "shoulderWidth", "chest", "waist", "hips", "thigh", "upperArm"]
    for rnd in range(4):
        L = finalize_landmarks(V, F, L)
        W = compute_weights(V, L)
        worst = 0.0
        for key in order:
            mk = "height" if key == "neck" else key
            target = tgt[mk]
            # basis correction moves the whole arm rigidly
            W_use = rigid_shoulder(W)
            p, V2, val, it = solve(key, target, V, F, W_use, L, V, metric_key=mk)
            worst = max(worst, abs(metric(mk, V, F, L, V) - target))
            if p != 0.0:
                landmark_shift(L, key, p, lambda P: rigid_shoulder(compute_weights(P, L)))
                V = V2
            log("  basis r%d %-13s p=%+.4f -> %.2f cm (target %.1f)" % (rnd, mk, p, 100 * val, 100 * target))
        V[:, 2] -= V[:, 2].min()
        if worst < AIM_CM / 100:
            break
    L = finalize_landmarks(V, F, L)
    return V, L


def measure_basis(V, F, L):
    return {sid: 100 * metric(sid, V, F, L, V) for sid, *_ in SLIDERS}


# =========================================================================== blender scene
def srgb_to_linear(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def make_material():
    mat = bpy.data.materials.new("MannequinMat")
    if mat.node_tree is None:   # Blender 5.x creates the node tree by default
        mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    lin = [srgb_to_linear(c) for c in MAT_SRGB]
    bsdf.inputs["Base Color"].default_value = (*lin, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.75
    bsdf.inputs["Metallic"].default_value = 0.0
    mat.diffuse_color = (*lin, 1.0)
    return mat


def write_vertex_groups(ob, W):
    names = {"chest": "chest", "waist": "waist", "hips": "hips", "thigh": "thigh",
             "upperArm": "upperArm", "armLength": "armLength", "legLength": "legLength",
             "shoulder_max": "shoulderWidth", "arm_any": "arms"}
    for k, name in names.items():
        vg = ob.vertex_groups.new(name=name)
        w = W[k]
        nz = np.nonzero(w > 1e-4)[0]
        # group by rounded weight to keep the number of add() calls small
        q = np.round(w[nz], 3)
        for val in np.unique(q):
            idx = nz[q == val].tolist()
            vg.add(idx, float(val), "REPLACE")


def render_reviews(ob, docs_dir, per_key_dir=None):
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.display.shading.light = "STUDIO"
    scene.display.shading.color_type = "SINGLE"
    scene.display.shading.single_color = (0.80, 0.80, 0.78)
    scene.display.shading.show_cavity = False
    scene.render.resolution_x = 1200
    scene.render.resolution_y = 1100
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    world = bpy.data.worlds.new("World")
    world.color = (0.95, 0.95, 0.94)
    scene.world = world
    side = ob.copy()   # linked duplicate: shares mesh and shape keys
    scene.collection.objects.link(side)
    side.location = (1.0, 0.0, 0.0)
    side.rotation_euler = (0.0, 0.0, math.radians(90.0))
    cam_data = bpy.data.cameras.new("ReviewCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 2.15
    cam = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam)
    cam.location = (0.5, -6.0, 0.92)
    cam.rotation_euler = (math.radians(90.0), 0.0, 0.0)
    scene.camera = cam
    kbs = ob.data.shape_keys.key_blocks
    jobs = [(os.path.join(docs_dir, "mannequin-basis.png"), lambda n: False),
            (os.path.join(docs_dir, "mannequin-all-min.png"), lambda n: n.endswith("_min")),
            (os.path.join(docs_dir, "mannequin-all-max.png"), lambda n: n.endswith("_max"))]
    if per_key_dir:
        os.makedirs(per_key_dir, exist_ok=True)
        for kb in kbs[1:]:
            jobs.append((os.path.join(per_key_dir, kb.name + ".png"), (lambda k: lambda n: n == k)(kb.name)))
    for name, on in jobs:
        for kb in kbs[1:]:
            kb.value = 1.0 if on(kb.name) else 0.0
        scene.render.filepath = name
        bpy.ops.render.render(write_still=True)
        log("rendered", os.path.basename(name))
    for kb in kbs[1:]:
        kb.value = 0.0
    bpy.data.objects.remove(side)
    bpy.data.objects.remove(cam)


def export_glb(ob, path):
    for o in bpy.context.scene.objects:
        o.select_set(False)
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True,
        export_apply=True, export_yup=True,
        export_morph=True, export_morph_normal=True, export_morph_tangent=False,
        export_try_sparse_sk=True,
        export_normals=True, export_texcoords=False, export_materials="EXPORT",
        export_animations=False, export_skins=False, export_extras=False,
        export_draco_mesh_compression_enable=False,
    )


# =========================================================================== main
def to_gltf(p):  # Blender (x, y, z) -> glTF (x, z, -y)
    return [round(float(p[0]), 5), round(float(p[2]), 5), round(float(-p[1]), 5)]


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="public/mannequin/mannequin.glb")
    ap.add_argument("--manifest", default="public/mannequin/mannequin.json")
    ap.add_argument("--docs", default="docs")
    ap.add_argument("--no-render", action="store_true")
    ap.add_argument("--per-key-renders", default=None, help="debug: render every key to this dir")
    a = ap.parse_args(argv)
    absp = lambda p: p if os.path.isabs(p) else os.path.join(ROOT, p)  # noqa: E731
    out, manifest_path, docs_dir = absp(a.out), absp(a.manifest), absp(a.docs)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
    os.makedirs(docs_dir, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    L = design_landmarks()
    ob = build_base_mesh(L)
    me = ob.data
    V, F = M.mesh_arrays(ob)
    log("base mesh: %d verts, %d tris" % (len(V), len(F)))
    V[:, 2] -= V[:, 2].min()

    log("calibrating Basis")
    V, L = calibrate_basis(V, F, L)
    set_co(me, V)
    base = measure_basis(V, F, L)
    for sid, _, _, dflt, _ in SLIDERS:
        assert abs(base[sid] - dflt) <= TOL_CM, "Basis %s = %.2f cm, expected %s" % (sid, base[sid], dflt)
    log("Basis: " + ", ".join("%s %.2f" % kv for kv in base.items()))

    W = compute_weights(V, L)
    write_vertex_groups(ob, W)

    ob.shape_key_add(name="Basis", from_mix=False)
    calib = {}
    for sid, label, mn, dflt, mx in SLIDERS:
        if sid == "height":
            continue
        calib[sid] = {"measuredDefault": round(base[sid], 2)}
        for ext, target in (("min", mn), ("max", mx)):
            p, X, val, it = solve(sid, target / 100.0, V, F, W, L, V)
            val_cm = 100 * val
            assert abs(val_cm - target) <= TOL_CM, "%s_%s = %.2f, expected %s" % (sid, ext, val_cm, target)
            kb = ob.shape_key_add(name="%s_%s" % (sid, ext), from_mix=False)
            kb.data.foreach_set("co", X.ravel())
            kb.slider_min, kb.slider_max = 0.0, 1.0
            calib[sid]["measured" + ext.capitalize()] = round(val_cm, 2)
            log("  %-18s p=%+.4f (%2d it) -> %.2f cm (target %s)" % (kb.name, p, it, val_cm, target))
    me.shade_smooth()
    mat = make_material()
    me.materials.append(mat)
    me.update()

    if not a.no_render:
        render_reviews(ob, docs_dir, a.per_key_renders and absp(a.per_key_renders))

    # extremes sanity: no NaNs, combined extremes stay above the floor
    for ext in ("min", "max"):
        Vc = V.copy()
        for sid in MORPH_IDS:
            kb = me.shape_keys.key_blocks["%s_%s" % (sid, ext)]
            co = np.empty(len(V) * 3)
            kb.data.foreach_get("co", co)
            Vc += co.reshape(-1, 3) - V
        assert np.isfinite(Vc).all()
        log("all-%s: stature %.1f cm, min z %.4f" % (ext, 100 * M.stature((Vc, F)), Vc[:, 2].min()))

    export_glb(ob, out)
    log("exported", out, "%.2f MB" % (os.path.getsize(out) / 1e6))

    st = base["height"] / 100.0
    hz = L["heights"]
    mid_biceps = L["shoulderJoint"]["left"] + L["armDir"]["left"] * MID_BICEPS_T
    landmarks = {
        "note": "Basis measurement landmarks. heightsCm are above the floor; fractions are of "
                "stature. Points are glTF coordinates (Y up, metres).",
        "heightsCm": {k: round(100 * v, 2) for k, v in hz.items()},
        "fractions": {k: round(v / st, 4) for k, v in hz.items()},
        "midBicepsHeightCm": round(100 * float(mid_biceps[2]), 2),
        "midBicepsFraction": round(float(mid_biceps[2]) / st, 4),
        "shoulderJoint": {s: to_gltf(L["shoulderJoint"][s]) for s in ("left", "right")},
        "armDir": {s: to_gltf(L["armDir"][s]) for s in ("left", "right")},
        "midBicepsT": MID_BICEPS_T,
        "wristT": round(WRIST_T, 4),
        "statureCm": round(100 * st, 2),
    }
    sliders = []
    for sid, label, mn, dflt, mx in SLIDERS:
        e = {"id": sid, "label": label, "unit": "cm", "min": mn, "default": dflt, "max": mx}
        if sid == "height":
            e["kind"] = "scale"
            e["calibration"] = {"measuredMin": round(base["height"] * mn / dflt, 2),
                                "measuredDefault": round(base["height"], 2),
                                "measuredMax": round(base["height"] * mx / dflt, 2)}
        else:
            e["kind"] = "morph"
            e["morphMin"] = sid + "_min"
            e["morphMax"] = sid + "_max"
            c = calib[sid]
            e["calibration"] = {"measuredMin": c["measuredMin"], "measuredDefault": c["measuredDefault"],
                                "measuredMax": c["measuredMax"]}
        sliders.append(e)
    manifest = {"version": 1, "baseHeightCm": 170, "model": "mannequin.glb",
                "vertexCount": len(V), "sliders": sliders, "landmarks": landmarks}
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    log("manifest written", manifest_path)
    log("done")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback
        traceback.print_exc()
        sys.stdout.flush()
        os._exit(1)
