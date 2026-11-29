"""Round 6 / WP15-16: Mixamo clips retargeted to the MyCloset skeleton (blender/README.md, "WP15/16").

Run headless from the project root:
  /Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_animations.py -- \
      --out public/mannequin/animations_mixamo.glb --docs docs/review

Standalone on purpose: it does NOT import build_bodies.py / rig.py (other work packages edit them);
the few helpers it needs (GLB io, FK, skinning, Workbench review renders) are copied here.
Inputs: data/mixamo/*.fbx (Mixamo, FBX binary, without skin, 30 fps, in place; not redistributed),
public/mannequin/bodies.json (skeleton: bone names / parents / Basis heads per sex) and
public/mannequin/<sex>.glb (mesh + skin weights, for floor contact, arm clearance and the renders).

Conventions of the output (same as animations.glb, see README "Skeleton, joint offsets and clips"):
glTF metres, Y up, the body faces +Z, +X = its left. Every joint has an identity rest rotation; a clip
key is the joint's local rotation (relative to the parent's animated frame) in these world-aligned
axes. Skeleton-only GLB, nodes = the 52 joints with the FEMALE Basis heads; one LINEAR 30 fps
animation per clip, a rotation channel on every joint, translation on Hips only; loops have
last key == first key. Per-sex clips are authored on that sex's own Basis skeleton; their Hips track
is stored in the female frame (hipsRest + (T_sex - hipsRest_sex) * hipsRest.y / hipsRest_sex.y), so the
viewer's Hips remap gives back T_sex exactly on that sex's Basis body; `asset.extras.restSkeletons`
holds each sex's joint translations for the viewer's grounding FK (`asset.extras.clips.<id>.rest`).

Retarget (per bone b, per frame f): D_b(f) = A_b(f) A_b(rest)^T is the world-space rotation of the
Mixamo bone away from its T-pose rest. Our world rotation is G_b(f) = D_b(f) O_b, where the constant
O_b maps our rest bone frame onto the Mixamo rest bone frame:
  - limbs (UpLeg, Leg, Arm, ForeArm, Hand, fingers): frame = (bone direction head -> child head,
    a reference axis): legs = world X; upper arm / forearm = the elbow hinge axis (ours from the
    bent A-pose elbow, Mixamo's estimated from the bent elbows of all clips); hand and fingers = the
    palm normal (index1 x pinky1 from the wrist). So a bone points exactly where the Mixamo bone points
    (an arm hanging at the side hangs at the side) and the palm / elbow hinge face the same way. The
    rest-pose pronation difference (wrist twist) is split half to the forearm, half to the hand.
  - torso, head, clavicles, feet, toes: O = I (orientation bones; both rest poses stand neutral, so
    the clip carries Mixamo's deviation from its neutral stance: no shrug from the MPFB clavicle joint
    placement, no toes-down foot from the different ankle / toe joint heights).
Then: locals L_b = G_parent^T G_b; Hips translation = our Hips head + (Mixamo hips - rest) * (our hips
height / Mixamo hips height); fixes per clip (see FIX and README): residual loop closure, horizontal
drift, idle knee straightening + posture, floor contact on the sex's Basis mesh, arm clearance on the
Basis mesh. armRaise_<sex> (round 8, WP18): the user's Mixamo clip data/mixamo/arm_raise.fbx retargeted
the same way, fit only (floor contact + a minimal penetration guard for the hanging arm; no posture /
knee / track / clearance styling); FIX["raise_source"] = "authored" restores the WP9 raise on each idle.
"""
import argparse
import json
import math
import os
import re
import struct
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
T0 = time.time()
FPS = 30
C_GL = np.array([[1.0, 0, 0], [0, 0, 1.0], [0, -1.0, 0]])   # Blender -> glTF
MIX = "mixamorig:"
SEXES = ("female", "male")
# clip id -> (source FBX, skeleton sex or None = shared / female rest)
SOURCES = {
    "idle_female": ("idle_female.fbx", "female"), "idle_male": ("idle_male.fbx", "male"),
    "walk_female": ("walk_female.fbx", "female"), "walk_male": ("walk_male.fbx", "male"),
    "run_female": ("run_female.fbx", "female"), "run_male": ("run_male.fbx", "male"),
    "dance": ("dance.fbx", None),
}
# Round 8 / WP18: armRaise_<sex> retargeted from the user's Mixamo clip (alternating forward arm raise).
# Not in SOURCES on purpose: the elbow-hinge estimate (mixamo_hinge) stays the one of the seven clips
# above, so the other clips are unchanged. FIX["raise_source"] = "authored" restores the WP9 raise.
RAISE_SOURCE = "arm_raise.fbx"
CLIP_ORDER = ["idle_female", "idle_male", "walk_female", "walk_male", "run_female", "run_male",
              "dance", "armRaise_female", "armRaise_male"]
FIX = {
    "loop_blend_s": 0.5,       # residual loop closure: correction ramp over the last 0.5 s
    "contact_cm": 1.0,         # source sole proxy below this = foot on the floor
    "hand_gap_cm": 1.5,        # forearm / hand vs hips / thighs / torso silhouette (Basis mesh)
    "upper_gap_cm": -0.5,      # lower upper arm vs flank (may touch)
    "arm_max_deg": 14.0,
    # min lateral ankle offset from the pelvis centre. User decision 2026-11-28: keep the source gait
    # (the female walk is a catwalk that lands on / across the midline by design), so this is only a
    # guard against extreme crossing (-10 cm = up to 10 cm across the midline is left untouched).
    "track_cm": {"walk": -10.0, "run": -10.0},
    "idle_knee_keep": 0.25,
    # posture targets (clip means, deg, relative to our rest; + = forward / nose down). Chest pitch =
    # Spine2 up-axis lean, neck = Neck up-axis lean, head = Head forward-axis pitch. None = keep source.
    "posture": {"idle": (-1.5, 0.0, 0.5), "walk": (-1.0, 0.0, 1.0), "run": (7.0, 2.0, 3.0), "dance": (None, None, 5.0)},    # idle: knee flexion beyond the rest bend scaled to this fraction
    # armRaise: "mixamo" = data/mixamo/arm_raise.fbx, fit only (no posture / knee / track / clearance
    # styling; floor contact + penetration guard); "authored" = the WP9 recipe below on each idle.
    "raise_source": "mixamo",
    "raise_pen_cm": 0.5,       # penetration guard (hanging arm only): arm vertices at most 0.5 cm under the skin
    "raise": {"top_deg": 32.0, "clav_deg": 30.0, "plane_deg": 25.0, "protract_deg": 8.0,
              "spine_deg": 4.0, "dur": 3.6},
}


def log(*a):
    print("[%6.1fs]" % (time.time() - T0), *a, flush=True)


# =========================================================================== small math
def rot(axis, ang):
    a = np.asarray(axis, float)
    a = a / np.linalg.norm(a)
    x, y, z = a
    c, s = math.cos(ang), math.sin(ang)
    t = 1 - c
    return np.array([[t * x * x + c, t * x * y - s * z, t * x * z + s * y],
                     [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
                     [t * x * z - s * y, t * y * z + s * x, t * z * z + c]])


def mat_to_quat(R):
    """3x3 rotation -> quaternion (x, y, z, w) (glTF order)."""
    m = R
    tr = m[0, 0] + m[1, 1] + m[2, 2]
    if tr > 0:
        s = math.sqrt(tr + 1.0) * 2
        w, x, y, z = 0.25 * s, (m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = math.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
        w, x, y, z = (m[2, 1] - m[1, 2]) / s, 0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s
    elif m[1, 1] > m[2, 2]:
        s = math.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
        w, x, y, z = (m[0, 2] - m[2, 0]) / s, (m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s
    else:
        s = math.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
        w, x, y, z = (m[1, 0] - m[0, 1]) / s, (m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s
    q = np.array([x, y, z, w])
    return q / np.linalg.norm(q)


def quat_to_mat(q):
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def log_rot(R):
    c = max(-1.0, min(1.0, (np.trace(R) - 1) / 2))
    a = math.acos(c)
    if a < 1e-9:
        return np.zeros(3)
    v = np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1]])
    if math.sin(a) < 1e-6:
        w, V = np.linalg.eigh((R + R.T) / 2)
        return V[:, -1] * a
    return v / (2 * math.sin(a)) * a


def exp_rot(v):
    a = np.linalg.norm(v)
    return np.eye(3) if a < 1e-12 else rot(v / a, a)


def rot_angle(Ra, Rb):
    c = (np.trace(Ra.T @ Rb) - 1) / 2
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def vang(a, b):
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    return math.degrees(math.acos(max(-1.0, min(1.0, float(a @ b)))))


def ortho(M):
    U, _, Vt = np.linalg.svd(M)
    return U @ Vt


def unit(v):
    return v / np.linalg.norm(v)


def frame(p, s):
    """Orthonormal frame (columns): primary p, secondary s made perpendicular, third p x s."""
    x = unit(np.asarray(p, float))
    y = unit(np.asarray(s, float) - (np.asarray(s, float) @ x) * x)
    return np.stack([x, y, np.cross(x, y)], 1)


def twist_angle(R, u):
    """Twist (rad) of R about the unit axis u (swing-twist decomposition by projection)."""
    q = mat_to_quat(R)
    return 2 * math.atan2(float(q[:3] @ u), q[3])


def ease5(e0, e1, t):
    x = min(max((t - e0) / (e1 - e0), 0.0), 1.0)
    return x * x * x * (x * (6 * x - 15) + 10)


def smoothstep(e0, e1, x):
    t = min(max((x - e0) / (e1 - e0), 0.0), 1.0)
    return t * t * (3 - 2 * t)


# =========================================================================== skeleton / FK / skin
class Skel:
    """Our skeleton of one sex (bodies.json -> bodies.<sex>.skeleton.bones), glTF metres."""

    def __init__(self, bones):
        self.names = [b["name"] for b in bones]
        self.index = {n: i for i, n in enumerate(self.names)}
        self.parent = [self.index[b["parent"]] if b["parent"] else -1 for b in bones]
        self.heads = np.array([b["head"][:3] for b in bones], float)
        self.children = {j: [i for i, p in enumerate(self.parent) if p == j] for j in range(len(bones))}

    def j(self, n):
        return self.index[n]


def fk(parent, heads, L, t):
    nb = len(parent)
    Rw = np.zeros((nb, 3, 3))
    P = np.zeros((nb, 3))
    for j in range(nb):
        p = parent[j]
        if p < 0:
            Rw[j], P[j] = L[j], t
        else:
            Rw[j] = Rw[p] @ L[j]
            P[j] = P[p] + Rw[p] @ (heads[j] - heads[p])
    return Rw, P


def locals_of(parent, Rw):
    L = np.zeros_like(Rw)
    for j, p in enumerate(parent):
        L[j] = Rw[j] if p < 0 else Rw[p].T @ Rw[j]
    return L


def skin(V, J, W, heads, Rw, P):
    out = np.zeros_like(V)
    for k in range(J.shape[1]):
        j = J[:, k]
        out += W[:, k, None] * (np.einsum("nab,nb->na", Rw[j], V - heads[j]) + P[j])
    return out


def rotate_world(parent, heads, L, t, j, E):
    """Rotate joint j (and its subtree) by the world rotation E about its head (in place)."""
    Rw, _ = fk(parent, heads, L, t)
    p = parent[j]
    Rp = Rw[p] if p >= 0 else np.eye(3)
    L[j] = Rp.T @ E @ Rw[j]


# =========================================================================== GLB io
CT = {5126: np.float32, 5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5120: np.int8, 5122: np.int16}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read_glb(path):
    data = open(path, "rb").read()
    magic, ver, length = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and ver == 2 and length == len(data), path
    off, js, bn = 12, None, b""
    while off < len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            bn = chunk
        off += 8 + clen
    return js, bytes(bn)


def write_glb(path, js, bn):
    jb = json.dumps(js, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bn = bytes(bn) + b"\x00" * ((4 - len(bn) % 4) % 4)
    total = 12 + 8 + len(jb) + (8 + len(bn) if bn else 0)
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(jb), b"JSON") + jb)
        if bn:
            f.write(struct.pack("<I4s", len(bn), b"BIN\x00") + bn)
    os.replace(tmp, path)


def read_acc(js, bn, i):
    a = js["accessors"][i]
    dt, nc = CT[a["componentType"]], NCOMP[a["type"]]

    def view(vi, boff, dtype, count, ncomp):
        v = js["bufferViews"][vi]
        start = v.get("byteOffset", 0) + boff
        isz = np.dtype(dtype).itemsize
        stride = v.get("byteStride", isz * ncomp)
        if stride == isz * ncomp:
            return np.frombuffer(bn[start:start + count * stride], dtype=dtype).reshape(count, ncomp).copy()
        return np.stack([np.frombuffer(bn[start + r * stride: start + r * stride + isz * ncomp], dtype=dtype)
                         for r in range(count)])
    arr = view(a["bufferView"], a.get("byteOffset", 0), dt, a["count"], nc) if "bufferView" in a \
        else np.zeros((a["count"], nc), dt)
    if "sparse" in a:
        sp = a["sparse"]
        idx = view(sp["indices"]["bufferView"], sp["indices"].get("byteOffset", 0), CT[sp["indices"]["componentType"]], sp["count"], 1)
        val = view(sp["values"]["bufferView"], sp["values"].get("byteOffset", 0), dt, sp["count"], nc)
        arr = arr.copy()
        arr[idx[:, 0]] = val
    if a.get("normalized") and dt != np.float32:
        arr = arr.astype(np.float64) / np.iinfo(dt).max
    return arr


def read_body(path):
    """Mesh of a body GLB (glTF coords): V, F, J (joint index = bodies.json bone order), W."""
    js, bn = read_glb(path)
    node = next(n for n in js["nodes"] if "mesh" in n and "skin" in n)
    prim = js["meshes"][node["mesh"]]["primitives"][0]
    at = prim["attributes"]
    sk = js["skins"][node["skin"]]
    jn = [js["nodes"][j]["name"] for j in sk["joints"]]
    return {"V": read_acc(js, bn, at["POSITION"]).astype(np.float64),
            "F": read_acc(js, bn, prim["indices"]).reshape(-1, 3).astype(np.int64),
            "J": read_acc(js, bn, at["JOINTS_0"]).astype(np.int64),
            "W": read_acc(js, bn, at["WEIGHTS_0"]).astype(np.float64), "joints": jn}


def read_animations(path):
    """Clips of a skeleton-only animation GLB: {name: {"R": (F, nb, 3, 3), "T": (F, 3)}}, rest heads."""
    js, bn = read_glb(path)
    nodes = js["nodes"]
    par = [-1] * len(nodes)
    for i, n in enumerate(nodes):
        for c in n.get("children", []):
            par[c] = i
    H = np.zeros((len(nodes), 3))
    for i, n in enumerate(nodes):
        H[i] = np.array(n.get("translation", [0, 0, 0])) + (H[par[i]] if par[i] >= 0 else 0)
    out = {}
    for a in js["animations"]:
        R, T = {}, None
        for ch in a["channels"]:
            s = a["samplers"][ch["sampler"]]
            val = read_acc(js, bn, s["output"]).astype(np.float64)
            if ch["target"]["path"] == "rotation":
                R[ch["target"]["node"]] = np.array([quat_to_mat(q) for q in val])
            else:
                T = val
        out[a["name"]] = {"R": np.stack([R[j] for j in range(len(nodes))], 1), "T": T}
    return [n["name"] for n in nodes], H, js, out


# =========================================================================== Mixamo FBX import
def import_fbx(path):
    """Mixamo FBX -> world bone rotations / heads per frame and at rest (glTF frame, metres)."""
    import bpy
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=path, automatic_bone_orientation=False)
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    assert len(arms) == 1, path
    arm = arms[0]
    act = arm.animation_data.action
    sc = bpy.context.scene
    names = [b.name for b in arm.data.bones]
    MW = np.array(arm.matrix_world)
    A0 = np.array([ortho(C_GL @ (MW @ np.array(b.matrix_local))[:3, :3] @ C_GL.T) for b in arm.data.bones])
    H0 = np.array([C_GL @ (MW @ np.array(b.matrix_local))[:3, 3] for b in arm.data.bones])
    f0, f1 = [int(round(x)) for x in act.frame_range]
    A, P = [], []
    for f in range(f0, f1 + 1):
        sc.frame_set(f)
        Ms = [MW @ np.array(arm.pose.bones[n].matrix) for n in names]
        A.append([ortho(C_GL @ M[:3, :3] @ C_GL.T) for M in Ms])
        P.append([C_GL @ M[:3, 3] for M in Ms])
    return {"names": names, "A0": A0, "H0": H0, "A": np.array(A), "P": np.array(P),
            "fps": sc.render.fps / sc.render.fps_base, "scale": tuple(arm.scale), "frames": (f0, f1)}


def load_sources(src_dir, cache, extra=()):
    out = {}
    for fn in sorted({s[0] for s in SOURCES.values()} | set(extra)):
        path = os.path.join(src_dir, fn)
        st = os.stat(path)
        cp = os.path.join(cache, fn[:-4] + ".npz") if cache else None
        tag = "%d-%d" % (st.st_size, int(st.st_mtime))
        if cp and os.path.exists(cp):
            d = np.load(cp, allow_pickle=False)
            if str(d["tag"]) == tag:
                out[fn] = {k: (list(d[k]) if k == "names" else d[k]) for k in ("names", "A0", "H0", "A", "P")}
                out[fn]["fps"] = float(d["fps"])
                continue
        d = import_fbx(path)
        assert abs(d["fps"] - FPS) < 1e-6, "%s: %s fps (expected 30)" % (fn, d["fps"])
        log("  imported %s: %d bones, frames %d..%d, armature scale %.3f" % (fn, len(d["names"]), *d["frames"], d["scale"][0]))
        if cp:
            os.makedirs(cache, exist_ok=True)
            np.savez(cp, tag=tag, names=np.array(d["names"]), A0=d["A0"], H0=d["H0"], A=d["A"], P=d["P"], fps=d["fps"])
        out[fn] = d
    return out


# =========================================================================== retarget
ORIENT = ("Hips", "Spine", "Spine1", "Spine2", "Neck", "Head", "LeftShoulder", "RightShoulder",
          "LeftFoot", "RightFoot", "LeftToeBase", "RightToeBase")


def palm_normal(H, idx, side):
    h = H[idx(side + "Hand")]
    return unit(np.cross(H[idx(side + "HandIndex1")] - h, H[idx(side + "HandPinky1")] - h))


def mixamo_hinge(srcs, side):
    """Mixamo elbow hinge axis in rest-world coordinates of the forearm, estimated from every
    frame of every clip with a bent elbow (weights sin^2 of the bend)."""
    acc = np.zeros(3)
    for d in srcs.values():
        n = d["names"]
        ia, ifo, ih = n.index(MIX + side + "Arm"), n.index(MIX + side + "ForeArm"), n.index(MIX + side + "Hand")
        for f in range(len(d["A"])):
            P = d["P"][f]
            ua, uf = P[ifo] - P[ia], P[ih] - P[ifo]
            c = np.cross(unit(ua), unit(uf))
            s2 = float(c @ c)
            if s2 < math.sin(math.radians(15)) ** 2:
                continue
            acc += s2 * (d["A0"][ifo] @ d["A"][f][ifo].T @ unit(c))
    return unit(acc)


def offsets(sk, src, hinge_m):
    """Constant per-bone O_b (our rest frame -> Mixamo rest frame), see the module docstring."""
    n = src["names"]
    mi = lambda b: n.index(MIX + b)  # noqa: E731
    H0 = src["H0"]
    Hs = sk.heads
    nb = len(sk.names)
    O = np.tile(np.eye(3), (nb, 1, 1))
    info = {}
    for side in ("Left", "Right"):
        pn_o = palm_normal(Hs, sk.j, side)
        pn_m = palm_normal(H0, mi, side)
        ua = Hs[sk.j(side + "ForeArm")] - Hs[sk.j(side + "Arm")]
        uf = Hs[sk.j(side + "Hand")] - Hs[sk.j(side + "ForeArm")]
        hinge_o = unit(np.cross(unit(ua), unit(uf)))
        ma = H0[mi(side + "ForeArm")] - H0[mi(side + "Arm")]
        mf = H0[mi(side + "Hand")] - H0[mi(side + "ForeArm")]
        hm = hinge_m[side]
        O[sk.j(side + "Arm")] = frame(ma, hm) @ frame(ua, hinge_o).T
        Of = frame(mf, hm) @ frame(uf, hinge_o).T
        uh = Hs[sk.j(side + "HandMiddle1")] - Hs[sk.j(side + "Hand")]
        mh = H0[mi(side + "HandMiddle1")] - H0[mi(side + "Hand")]
        Oh = frame(mh, pn_m) @ frame(uh, pn_o).T
        # wrist twist in the source rest pose, split half to the forearm (elbow) / half to the wrist
        ax = unit(uf)
        tau = twist_angle(Of.T @ Oh, ax)
        Of = Of @ rot(ax, 0.5 * tau)
        O[sk.j(side + "ForeArm")] = Of
        O[sk.j(side + "Hand")] = Oh
        info[side] = {"wristTwistDeg": round(math.degrees(tau), 1),
                      "elbowTwistDeg": round(math.degrees(twist_angle(O[sk.j(side + "Arm")].T @ Of, ax)), 1),
                      "wristAfterDeg": round(math.degrees(twist_angle(Of.T @ Oh, ax)), 1),
                      "hingeOurs": hinge_o.round(3).tolist(), "hingeMixamo": hm.round(3).tolist()}
        for f in ("Thumb", "Index", "Middle", "Ring", "Pinky"):
            for k in (1, 2, 3):
                b = "%sHand%s%d" % (side, f, k)
                j = sk.j(b)
                if k < 3:
                    po = Hs[sk.j("%sHand%s%d" % (side, f, k + 1))] - Hs[j]
                else:
                    po = Hs[j] - Hs[sk.j("%sHand%s%d" % (side, f, k - 1))]
                pm = H0[mi("%sHand%s%d" % (side, f, k + 1))] - H0[mi(b)]
                O[j] = frame(pm, pn_m) @ frame(po, pn_o).T
        for b in ("UpLeg", "Leg"):
            j = sk.j(side + b)
            c = sk.children[j][0]
            po = Hs[c] - Hs[j]
            pm = H0[mi(sk.names[c])] - H0[mi(side + b)]
            O[j] = frame(pm, (1, 0, 0)) @ frame(po, (1, 0, 0)).T
    return O, info


def retarget(sk, src, hinge_m):
    n = src["names"]
    mi = [n.index(MIX + b) for b in sk.names]
    O, info = offsets(sk, src, hinge_m)
    A, A0, P = src["A"][:, mi], src["A0"][mi], src["P"]
    F = len(A)
    G = np.einsum("fbij,bkj,bkl->fbil", A, A0, O)          # D_b(f) O_b with D = A A0^T
    R = np.stack([locals_of(sk.parent, G[f]) for f in range(F)])
    ih = n.index(MIX + "Hips")
    s = sk.heads[0][1] / src["H0"][ih][1]
    T = sk.heads[0] + (P[:, ih] - src["H0"][ih]) * s
    return {"R": R, "T": T, "scale": s, "offsets": info, "G": G}


def source_contact(src):
    """Source sole proxy per frame (m): lowest of the foot / toe joints above their rest heights."""
    n = src["names"]
    cols = [n.index(MIX + s + b) for s in ("Left", "Right") for b in ("Foot", "ToeBase", "Toe_End")]
    return (src["P"][:, cols, 1] - src["H0"][cols, 1][None]).min(1)


# =========================================================================== clip fixes
def close_loop(clip, nblend):
    """Residual loop closure: local rotations and hips ramped onto the first key over the last
    `nblend` frames (correction = rest -> first key error, smootherstep weights)."""
    R, T = clip["R"], clip["T"]
    F = len(R)
    err = max(rot_angle(R[0, j], R[-1, j]) for j in range(R.shape[1]))
    if err < 1e-4 and np.abs(T[0] - T[-1]).max() < 1e-7:
        R[-1], T[-1] = R[0], T[0]
        return err
    for j in range(R.shape[1]):
        E = log_rot(R[-1, j].T @ R[0, j])
        for f in range(F - nblend, F):
            w = ease5(F - 1 - nblend, F - 1, f)
            R[f, j] = R[f, j] @ exp_rot(w * E)
    dT = T[0] - T[-1]
    for f in range(F - nblend, F):
        T[f] = T[f] + ease5(F - 1 - nblend, F - 1, f) * dT
    R[-1], T[-1] = R[0], T[0]
    return err


def remove_drift(clip):
    """Linear horizontal drift of the hips over the cycle removed (sway / bob kept)."""
    T = clip["T"]
    F = len(T)
    d = T[-1] - T[0]
    for f in range(F):
        T[f, 0] -= d[0] * f / (F - 1)
        T[f, 2] -= d[2] * f / (F - 1)
    return float(math.hypot(d[0], d[2]))


def two_bone(sk, L, t, side, target_ankle):
    """Leg IK: thigh + knee rotated so the ankle reaches target (knee bends in the leg's own plane,
    foot world orientation kept)."""
    par, H = sk.parent, sk.heads
    ju, jk, jf = sk.j(side + "UpLeg"), sk.j(side + "Leg"), sk.j(side + "Foot")
    Rw, P = fk(par, H, L, t)
    foot_w = Rw[jf].copy()
    a = np.linalg.norm(H[jk] - H[ju])
    b = np.linalg.norm(H[jf] - H[jk])
    hip = P[ju]
    d = target_ankle - hip
    dl = min(np.linalg.norm(d), a + b - 1e-5)
    cur = P[jf] - hip
    # knee angle: law of cosines on the current plane
    cos_k = (a * a + b * b - dl * dl) / (2 * a * b)
    k_target = math.pi - math.acos(max(-1, min(1, cos_k)))
    th = unit(P[jk] - P[ju])
    sh = unit(P[jf] - P[jk])
    k_now = math.acos(max(-1, min(1, float(th @ sh))))
    axis = np.cross(th, sh)
    if np.linalg.norm(axis) < 1e-6:
        axis = Rw[ju] @ np.array([1.0, 0, 0])
    axis = unit(axis)
    rotate_world(par, H, L, t, jk, rot(axis, k_target - k_now))
    Rw, P = fk(par, H, L, t)
    cur = P[jf] - hip
    v = np.cross(unit(cur), unit(d))
    if np.linalg.norm(v) > 1e-9:
        rotate_world(par, H, L, t, ju, rot(v, math.asin(min(1.0, np.linalg.norm(v)))))
    Rw, _ = fk(par, H, L, t)
    L[jf] = Rw[jk].T @ foot_w


def track_fix(sk, clip, min_cm):
    """Narrow-track gait (feet landing on / across the midline): each thigh is abducted by one
    constant angle (about the pelvis forward axis) so the ankle's lateral offset from the pelvis
    centre stays >= min_cm while the foot is low (within 3 cm of its lowest height); the foot keeps
    its world orientation (sole stays flat). Returns {side: (min offset before cm, deg)}."""
    par, H = sk.parent, sk.heads
    F = len(clip["R"])
    out = {}
    for side, sg in (("Left", 1), ("Right", -1)):
        ju, jf = sk.j(side + "UpLeg"), sk.j(side + "Foot")
        offs, ys, lens = [], [], []
        for f in range(F):
            Rw, P = fk(par, H, clip["R"][f], clip["T"][f])
            lat = Rw[0] @ np.array([1.0, 0, 0])
            offs.append(sg * float((P[jf] - P[0]) @ lat))
            ys.append(P[jf][1])
            lens.append(np.linalg.norm(P[jf] - P[ju]))
        ys = np.array(ys)
        low = ys < ys.min() + 0.03
        m = float(np.min(np.array(offs)[low]))
        need = min_cm / 100 - m
        ang = math.asin(min(0.5, need / float(np.mean(lens)))) if need > 0 else 0.0
        if ang > 0:
            for f in range(F):
                L, t = clip["R"][f], clip["T"][f]
                Rw, _ = fk(par, H, L, t)
                foot_w = Rw[jf].copy()
                rotate_world(par, H, L, t, ju, rot(Rw[0] @ np.array([0, 0, 1.0]), sg * ang))
                Rw, _ = fk(par, H, L, t)
                L[jf] = Rw[sk.j(side + "Leg")].T @ foot_w
        out[side] = (round(100 * m, 2), round(math.degrees(ang), 2))
    return out


def pitch_of(v):
    return math.degrees(math.atan2(v[2], v[1]))


def posture_fix(sk, clip, targets):
    """Constant posture offsets per clip (the source's own motion around them is kept):
    1. chest: Spine, Spine1, Spine2 rotated by 15 / 35 / 50 % of (mean chest lean - target) about the
       pelvis' lateral axis (+ = backwards), so the mean Spine2 lean becomes the target;
    2. neck: Neck rotated so its mean lean becomes the target;
    3. head: Head rotated so the mean pitch of the face direction becomes the target (head level).
    Returns the applied corrections (deg)."""
    par, H = sk.parent, sk.heads
    F = len(clip["R"])
    chest_t, neck_t, head_t = targets
    js = [sk.j(n) for n in ("Spine", "Spine1", "Spine2")]
    jn, jh = sk.j("Neck"), sk.j("Head")
    up, fw = np.array([0, 1.0, 0]), np.array([0, 0, 1.0])
    out = {}

    def mean(fn):
        return float(np.mean([fn(*fk(par, H, clip["R"][f], clip["T"][f])) for f in range(F)]))

    def apply(j_list, deg, share=None):
        share = share or [1.0 / len(j_list)] * len(j_list)
        for f in range(F):
            L, t = clip["R"][f], clip["T"][f]
            for j, w in zip(j_list, share):
                Rw, _ = fk(par, H, L, t)
                ax = Rw[0] @ np.array([1.0, 0, 0])
                rotate_world(par, H, L, t, j, rot(ax, math.radians(deg) * w))
    if chest_t is not None:
        m = mean(lambda Rw, P: pitch_of(Rw[js[-1]] @ up))
        apply(js, -(m - chest_t), [0.15, 0.35, 0.5])   # mostly thoracic: no swayback belly
        out["chest"] = (round(m, 2), round(m - chest_t, 2))
    if neck_t is not None:
        m = mean(lambda Rw, P: pitch_of(Rw[jn] @ up))
        apply([jn], -(m - neck_t))
        out["neck"] = (round(m, 2), round(m - neck_t, 2))
    if head_t is not None:
        def head_pitch(Rw, P):
            v = Rw[jh] @ fw
            return math.degrees(math.atan2(-v[1], math.hypot(v[0], v[2])))
        m = mean(head_pitch)
        apply([jh], -(m - head_t))
        out["head"] = (round(m, 2), round(m - head_t, 2))
    return out


def straighten_idle_knees(sk, clip, keep):
    """Idle posture: knee flexion beyond the rest bend scaled to `keep`, feet kept planted (2-bone IK
    after lifting the hips by the gained leg length; ankles stay where they were)."""
    par, H = sk.parent, sk.heads
    out = []
    rest_k = {}
    for side in ("Left", "Right"):
        a = unit(H[sk.j(side + "Leg")] - H[sk.j(side + "UpLeg")])
        b = unit(H[sk.j(side + "Foot")] - H[sk.j(side + "Leg")])
        rest_k[side] = math.acos(max(-1, min(1, float(a @ b))))
    for f in range(len(clip["R"])):
        L, t = clip["R"][f], clip["T"][f].copy()
        Rw, P = fk(par, H, L, t)
        ank = {s: P[sk.j(s + "Foot")].copy() for s in ("Left", "Right")}
        lifts = []
        for side in ("Left", "Right"):
            ju, jk, jf = sk.j(side + "UpLeg"), sk.j(side + "Leg"), sk.j(side + "Foot")
            th, sh = unit(P[jk] - P[ju]), unit(P[jf] - P[jk])
            k = math.acos(max(-1, min(1, float(th @ sh))))
            k2 = rest_k[side] + keep * max(0.0, k - rest_k[side])
            a = np.linalg.norm(H[jk] - H[ju])
            b = np.linalg.norm(H[jf] - H[jk])
            dist = lambda kk: math.sqrt(a * a + b * b + 2 * a * b * math.cos(kk))  # noqa: E731
            hip_to_ank = ank[side] - P[ju]
            # new hip height so that |hip - ankle| = dist(k2) with the horizontal offset unchanged
            hz = math.hypot(hip_to_ank[0], hip_to_ank[2])
            vy = math.sqrt(max(0.0, dist(k2) ** 2 - hz * hz))
            lifts.append(vy - (-hip_to_ank[1]))
        lift = min(lifts)                      # the straighter leg sets the hips height
        t[1] += lift
        clip["T"][f] = t
        for side in ("Left", "Right"):
            two_bone(sk, L, t, side, ank[side])
        out.append(lift)
    return float(np.mean(out))


def ground(sk, body, clip, src_contact, scale, foot_idx):
    """Floor contact on the Basis mesh: per frame the lowest foot vertex is placed at the source's
    (scaled) sole height, i.e. exactly 0 whenever the source has a foot on the floor."""
    par, H = sk.parent, sk.heads
    V, J, W = body["V"][foot_idx], body["J"][foot_idx], body["W"][foot_idx]
    lo0, shifts = [], []
    for f in range(len(clip["R"])):
        Rw, P = fk(par, H, clip["R"][f], clip["T"][f])
        y = skin(V, J, W, H, Rw, P)[:, 1].min()
        c = src_contact[f]
        target = 0.0 if c < FIX["contact_cm"] / 100 else max(0.0, (c - FIX["contact_cm"] / 100) * scale)
        lo0.append(y)
        shifts.append(target - y)
    shifts = np.array(shifts)
    clip["T"][:, 1] += shifts
    return np.array(lo0), shifts


def obstacle_grid(sk, body, Rw, P, obst, cell=0.015):
    """Outermost |x| per (y, z) cell of the posed torso / hips / thighs, per side, dilated one cell."""
    Y0, Z0, NY, NZ = -0.1, -0.6, 170, 90
    v = skin(body["V"][obst], body["J"][obst], body["W"][obst], sk.heads, Rw, P)
    sy = min(P[sk.j("LeftArm")][1], P[sk.j("RightArm")][1]) - 0.06
    v = v[v[:, 1] < sy]
    iy = np.floor((v[:, 1] - Y0) / cell).astype(int)
    iz = np.floor((v[:, 2] - Z0) / cell).astype(int)
    ok = (iy >= 0) & (iy < NY) & (iz >= 0) & (iz < NZ)
    grids = []
    for sgn in (1, -1):
        g = np.full((NY, NZ), -1.0)
        m = ok & (sgn * v[:, 0] > 0.01)
        np.maximum.at(g, (iy[m], iz[m]), sgn * v[m, 0])
        d = g.copy()
        for dy in (-1, 0, 1):
            for dz in (-1, 0, 1):
                d = np.maximum(d, np.roll(np.roll(g, dy, 0), dz, 1))
        grids.append(d)
    return grids, (Y0, Z0, NY, NZ, cell)


def arm_gap(sk, body, L, t, side, grid, geo, sel, low, gaps=None):
    Y0, Z0, NY, NZ, cell = geo
    Rw, P = fk(sk.parent, sk.heads, L, t)
    v = skin(body["V"][sel], body["J"][sel], body["W"][sel], sk.heads, Rw, P)
    sgn = 1 if side == "Left" else -1
    iy = np.floor((v[:, 1] - Y0) / cell).astype(int)
    iz = np.floor((v[:, 2] - Z0) / cell).astype(int)
    ok = (iy >= 0) & (iy < NY) & (iz >= 0) & (iz < NZ)
    o = np.full(len(v), -1.0)
    o[ok] = grid[iy[ok], iz[ok]]
    has = o >= 0
    if not has.any():
        return 1.0, 1.0
    gap = sgn * v[:, 0] - o
    hg, ug = gaps if gaps is not None else (FIX["hand_gap_cm"], FIX["upper_gap_cm"])
    target = np.where(low, hg, ug) / 100
    return float((gap - target)[has].min()), float(gap[has & low].min()) if (has & low).any() else 1.0


def arm_sets(sk, body):
    """Per side: arm vertices tested (forearm / hand, and the lower 35 % of the upper arm), and the
    obstacle (vertices with < 5 % weight on the arm chains, neck, head)."""
    J, W, V = body["J"], body["W"], body["V"]
    names = sk.names
    chain = np.zeros(len(V))
    out = {}
    nm = np.array([bool(re.match(r"^(Left|Right)(Shoulder|Arm|ForeArm|Hand)|^Neck$|^Head$", n)) for n in names])
    for k in range(J.shape[1]):
        chain += W[:, k] * nm[J[:, k]]
    obst = np.nonzero(chain < 0.05)[0]
    for side in ("Left", "Right"):
        armw = np.zeros(len(V))
        loww = np.zeros(len(V))
        for k in range(J.shape[1]):
            isarm = np.array([n == side + "Arm" for n in names])
            islow = np.array([n.startswith(side + "ForeArm") or n.startswith(side + "Hand") for n in names])
            armw += W[:, k] * isarm[J[:, k]]
            loww += W[:, k] * islow[J[:, k]]
        sh, el = sk.heads[sk.j(side + "Arm")], sk.heads[sk.j(side + "ForeArm")]
        up = np.linalg.norm(el - sh)
        d = np.linalg.norm(V - sh, axis=1)
        sel = np.nonzero((armw + loww >= 0.98) & ((loww >= 0.5) | (d >= 0.65 * up)))[0]
        out[side] = (sel, loww[sel] >= 0.5)
    return obst, out


def fix_arms(sk, body, clip, sets, step=2, gaps=None):
    """Arm clearance on the Basis mesh: per frame and side the smallest extra abduction of the upper
    arm (about the world forward axis, at the shoulder) that keeps forearm / hand `hand_gap_cm` and
    the lower upper arm `upper_gap_cm` outside the torso / hips / thigh silhouette; sampled every
    `step` frames, max-filtered and smoothed over time (periodic), faded out as the arm rises.
    gaps = (hand cm, upper arm cm) overrides the FIX targets (WP18: (0, 0) = penetration only)."""
    obst, arms = sets
    F = len(clip["R"])
    loop = np.allclose(clip["R"][0], clip["R"][-1])
    frames = list(range(0, F, step))
    need = {s: np.zeros(len(frames)) for s in ("Left", "Right")}
    gaps0 = {s: [] for s in ("Left", "Right")}
    amax = math.radians(FIX["arm_max_deg"])
    for i, f in enumerate(frames):
        L, t = clip["R"][f], clip["T"][f]
        Rw, P = fk(sk.parent, sk.heads, L, t)
        grids, geo = obstacle_grid(sk, body, Rw, P, obst)
        for si, side in enumerate(("Left", "Right")):
            sel, low = arms[side]
            sgn = 1 if side == "Left" else -1
            ja = sk.j(side + "Arm")

            def g(a):
                L2 = L.copy()
                rotate_world(sk.parent, sk.heads, L2, t, ja, rot((0, 0, 1), sgn * a))
                return arm_gap(sk, body, L2, t, side, grids[si], geo, sel, low, gaps)
            g0, hand0 = g(0.0)
            gaps0[side].append(hand0)
            if g0 >= 0:
                continue
            lo, hi = 0.0, amax
            if g(hi)[0] < 0:
                need[side][i] = amax
                continue
            for _ in range(12):
                mid = 0.5 * (lo + hi)
                if g(mid)[0] >= 0:
                    hi = mid
                else:
                    lo = mid
            need[side][i] = hi
    applied = {}
    for side in ("Left", "Right"):
        nd = need[side]
        n = len(nd)
        idx = lambda k: (k % n) if loop else min(max(k, 0), n - 1)  # noqa: E731
        wide = np.array([max(nd[idx(k - 1)], nd[k], nd[idx(k + 1)]) for k in range(n)])
        sm = np.array([(wide[idx(k - 1)] + 2 * wide[k] + wide[idx(k + 1)]) / 4 for k in range(n)])
        sm = np.maximum(sm, nd)
        full = np.interp(np.arange(F), np.array(frames, float), sm)
        if loop:
            full[-1] = full[0]
        sgn = 1 if side == "Left" else -1
        ja = sk.j(side + "Arm")
        for f in range(F):
            if full[f] <= 0:
                continue
            L, t = clip["R"][f], clip["T"][f]
            Rw, P = fk(sk.parent, sk.heads, L, t)
            d = unit(P[sk.j(side + "ForeArm")] - P[ja])
            hang = smoothstep(0.15, 0.6, -d[1])
            rotate_world(sk.parent, sk.heads, L, t, ja, rot((0, 0, 1), sgn * full[f] * hang))
        applied[side] = {"maxDeg": round(math.degrees(full.max()), 2), "meanDeg": round(math.degrees(full.mean()), 2),
                         "handGapMinCm0": round(100 * min(gaps0[side]), 2)}
    return applied


def arm_raise(sk, idle, top_deg, clav_deg, plane_deg, protract_deg, spine_deg, dur):
    """Authored arm raise (as rig.arm_raise_clip, WP9) on top of the cleaned idle of this sex: both
    arms elevated in the scapular plane from their idle hang to `top_deg` off vertical (a 'Y'), the
    clavicles taking `clav_deg` progressively (u^1.6) with protraction, Spine1 + Spine2 extending,
    no upper-arm twist. Per side (the Mixamo idle is not symmetric). Rest 0.3 s, lift to 1.8 s, hold
    to 2.4 s, lower to 3.4 s, smootherstep. The idle base is ramped back onto its first frame over
    the lowering (last key == first key), so the viewer's hold + repeat has no jump."""
    par, H = sk.parent, sk.heads
    n = int(round(dur * FPS))
    nI = len(idle["R"]) - 1
    base = {"R": np.stack([idle["R"][i % nI] for i in range(n + 1)]), "T": np.stack([idle["T"][i % nI] for i in range(n + 1)])}
    close_loop(base, int(round(1.4 * FPS)))
    ps = math.radians(plane_deg)
    Rs, Ts = [], []
    for i in range(n + 1):
        tm = i / FPS
        L = base["R"][i].copy()
        T = base["T"][i].copy()
        u = ease5(0.3, 1.8, tm) * (1 - ease5(2.4, 3.4, tm))
        g = u ** 1.6
        Rw, P = fk(par, H, L, T)
        arms = {}
        for side, sg in (("Left", 1), ("Right", -1)):
            ja, jf = sk.j(side + "Arm"), sk.j(side + "ForeArm")
            hang = unit(P[jf] - P[ja])
            total = math.radians(180.0 - top_deg) - math.acos(max(-1.0, min(1.0, -hang[1])))
            k = np.array([-math.sin(ps), 0.0, sg * math.cos(ps)])   # mirror of the left axis
            arms[side] = rot(k, total * u) @ Rw[ja]
        CL = rot((0, 0, 1), math.radians(clav_deg) * g) @ rot((0, 1, 0), -math.radians(protract_deg) * g)
        M = np.diag([-1.0, 1.0, 1.0])
        rotate_world(par, H, L, T, sk.j("LeftShoulder"), CL)
        rotate_world(par, H, L, T, sk.j("RightShoulder"), M @ CL @ M)
        rotate_world(par, H, L, T, sk.j("Spine1"), rot((1, 0, 0), -0.5 * math.radians(spine_deg) * u))
        rotate_world(par, H, L, T, sk.j("Spine2"), rot((1, 0, 0), -0.5 * math.radians(spine_deg) * u))
        Rw2, _ = fk(par, H, L, T)
        for side in ("Left", "Right"):
            L[sk.j(side + "Arm")] = Rw2[sk.j(side + "Shoulder")].T @ arms[side]
        Rs.append(L)
        Ts.append(T)
    R, T = np.array(Rs), np.array(Ts)
    R[-1], T[-1] = R[0], T[0]
    return {"R": R, "T": T}


def mixamo_arm_raise(sk, body, src, hinge_m, foot_idx, psets):
    """WP18: armRaise_<sex> from the user's Mixamo clip (data/mixamo/arm_raise.fbx: one arm after
    the other raised straight forward to about shoulder height and lowered again, the head following
    the hand; a closed loop, first frame == last frame, feet planted). FIT ONLY, the source motion,
    timing and height are kept: the same retarget as the other clips (rest-frame correction, elbow
    hinge / palm normal frames, hips offset scaled by the hips height), the residual loop closure /
    drift removal (both ~0 here), floor contact on this sex's Basis mesh (per frame lowest foot
    vertex = 0, the source feet never leave the floor) and a penetration guard on the Basis mesh
    (pen_guard: the hanging upper arm sinks into the flank / bust side of our fuller bodies; the
    smallest abduction that keeps it within FIX["raise_pen_cm"] of the surface, no clearance margin,
    faded out as the arm rises, so the raise path itself is never altered). No posture targets, no
    knee straightening, no track change."""
    c = retarget(sk, src, hinge_m)
    st = {"source": RAISE_SOURCE + " (Mixamo, retargeted; fit only: floor contact, penetration guard)",
          "rest": None, "framesSource": len(src["A"]), "hipsScale": round(c["scale"], 4), "offsets": c["offsets"]}
    st["loopResidualDeg"] = round(close_loop(c, int(round(FIX["loop_blend_s"] * FPS))), 3)
    st["hipsDriftCm"] = round(100 * remove_drift(c), 2)
    st["orientDev"] = palm_dev(sk, src, c)
    st["posture0"] = posture(sk, c["R"][0], c["T"][0])
    lo0, sh = ground(sk, body, c, source_contact(src), c["scale"], foot_idx)
    st["groundShiftCm"] = [round(100 * sh.min(), 2), round(100 * sh.max(), 2)]
    st["lowestBeforeGroundCm"] = [round(100 * lo0.min(), 2), round(100 * lo0.max(), 2)]
    st["penGuard"] = pen_guard(sk, body, c, psets, FIX["raise_pen_cm"])
    st["postureFinal"] = posture(sk, c["R"][0], c["T"][0])
    st["orientDevFinal"] = palm_dev(sk, src, c)
    c.pop("G", None)
    return c, st


def arm_to_chest(sk, body, clip, sets, step=3):
    """Smallest distance (cm) from an arm vertex (lower upper arm, forearm, hand; arm_sets) more than
    9 cm from its shoulder joint to a chest / abdomen vertex (dominant Spine..Spine2, weight > 0.4),
    per side over the clip, with the frame (catches the forward raise grazing the bust)."""
    J, W = body["J"], body["W"]
    tor = np.nonzero(np.isin(J[:, 0], [sk.j(x) for x in ("Spine", "Spine1", "Spine2")]) & (W[:, 0] > 0.4))[0][::2]
    out = {}
    for side in ("Left", "Right"):
        sel = sets[1][side][0][::2]
        best, bf = 9.0, -1
        for f in range(0, len(clip["R"]), step):
            Rw, P = fk(sk.parent, sk.heads, clip["R"][f], clip["T"][f])
            A = skin(body["V"][sel], J[sel], W[sel], sk.heads, Rw, P)
            A = A[np.linalg.norm(A - P[sk.j(side + "Arm")], axis=1) > 0.09]
            B = skin(body["V"][tor], J[tor], W[tor], sk.heads, Rw, P)
            for i in range(0, len(A), 400):
                d = float(np.sqrt(((A[i:i + 400, None] - B[None]) ** 2).sum(2)).min())
                if d < best:
                    best, bf = d, f
        out[side] = (round(100 * best, 2), bf)
    return out


def pen_sets(sk, body):
    """WP18 penetration test sets: obstacle triangles (all three vertices with < 5 % weight on the arm
    chains / neck / head: torso, breasts, hips, thighs) and per side the arm vertices (>= 98 % on
    that side's Arm / ForeArm / Hand chain, at least half the upper arm length from the shoulder
    joint: the armpit fold itself is skinned to both and is left alone)."""
    obst, _ = arm_sets(sk, body)
    V, J, W, Fc = body["V"], body["J"], body["W"], body["F"]
    isob = np.zeros(len(V), bool)
    isob[obst] = True
    tri = Fc[isob[Fc].all(1)]
    arms = {}
    for side in ("Left", "Right"):
        isarm = np.array([n == side + "Arm" or n.startswith(side + "ForeArm") or n.startswith(side + "Hand") for n in sk.names])
        aw = sum(W[:, k] * isarm[J[:, k]] for k in range(J.shape[1]))
        sh, el = sk.heads[sk.j(side + "Arm")], sk.heads[sk.j(side + "ForeArm")]
        d = np.linalg.norm(V - sh, axis=1)
        arms[side] = np.nonzero((aw >= 0.98) & (d >= 0.5 * np.linalg.norm(el - sh)))[0]
    return tri, arms


def pen_depth(bvh, X):
    """Deepest arm vertex inside the obstacle surface (m; 0 = none): nearest surface point within 6 cm
    with the vertex behind its outward normal."""
    from mathutils import Vector
    best = 0.0
    for p in X:
        v = Vector(p)
        loc, nrm, _, d = bvh.find_nearest(v, 0.06)
        if loc is not None and d > best and (v - loc).dot(nrm) < 0:
            best = d
    return best


def pen_guard(sk, body, clip, psets, tol_cm, step=2):
    """WP18 penetration guard on the Basis mesh (minimal, not a clearance margin): per sampled frame
    and side the smallest extra abduction of the upper arm (world forward axis, at the shoulder) that
    brings the deepest arm vertex inside the torso / breast / hip / thigh surface to <= tol_cm;
    max-filtered and smoothed over time like fix_arms, applied with the same fade-out as the arm rises
    (smoothstep of the upper-arm drop 0.15..0.6), so a raised arm's path is never touched.
    Returns per side the applied max / mean angle and the depth before / after (cm)."""
    from mathutils.bvhtree import BVHTree
    tri, arms = psets
    par, H = sk.parent, sk.heads
    V, J, W = body["V"], body["J"], body["W"]
    F = len(clip["R"])
    frames = list(range(0, F, step)) + ([F - 1] if (F - 1) % step else [])
    amax = math.radians(FIX["arm_max_deg"])
    tol = tol_cm / 100
    need = {s: np.zeros(len(frames)) for s in ("Left", "Right")}
    d0 = {s: 0.0 for s in ("Left", "Right")}
    trees = []
    for i, f in enumerate(frames):
        L, t = clip["R"][f], clip["T"][f]
        Rw, P = fk(par, H, L, t)
        X = skin(V, J, W, H, Rw, P)
        bvh = BVHTree.FromPolygons(X.tolist(), tri.tolist(), all_triangles=True)
        trees.append(bvh)
        for side in ("Left", "Right"):
            sel = arms[side]
            sgn = 1 if side == "Left" else -1
            ja = sk.j(side + "Arm")

            def depth(a):
                L2 = L.copy()
                if a:
                    rotate_world(par, H, L2, t, ja, rot((0, 0, 1), sgn * a))
                Rw2, P2 = fk(par, H, L2, t)
                return pen_depth(bvh, skin(V[sel], J[sel], W[sel], H, Rw2, P2))
            dd = depth(0.0)
            d0[side] = max(d0[side], dd)
            if dd <= tol:
                continue
            lo, hi = 0.0, amax
            if depth(hi) > tol:
                need[side][i] = amax
                continue
            for _ in range(10):
                mid = 0.5 * (lo + hi)
                if depth(mid) <= tol:
                    hi = mid
                else:
                    lo = mid
            need[side][i] = hi
    out = {}
    for side in ("Left", "Right"):
        nd = need[side]
        n = len(nd)
        idx = lambda k: k % (n - 1)  # noqa: E731  (closed loop: last sample == first frame)
        wide = np.array([max(nd[idx(k - 1)], nd[k], nd[idx(k + 1)]) for k in range(n)])
        sm = np.maximum(np.array([(wide[idx(k - 1)] + 2 * wide[k] + wide[idx(k + 1)]) / 4 for k in range(n)]), nd)
        sm[-1] = sm[0] = max(sm[0], sm[-1])
        full = np.interp(np.arange(F), np.array(frames, float), sm)
        sgn = 1 if side == "Left" else -1
        ja = sk.j(side + "Arm")
        for f in range(F):
            if full[f] <= 0:
                continue
            L, t = clip["R"][f], clip["T"][f]
            Rw, P = fk(par, H, L, t)
            d = unit(P[sk.j(side + "ForeArm")] - P[ja])
            rotate_world(par, H, L, t, ja, rot((0, 0, 1), sgn * full[f] * smoothstep(0.15, 0.6, -d[1])))
        out[side] = {"maxDeg": round(math.degrees(full.max()), 2), "meanDeg": round(math.degrees(full.mean()), 2),
                     "depthBeforeCm": round(100 * d0[side], 2)}
    # depth after (same obstacle trees: the obstacle does not follow the arm)
    for side in ("Left", "Right"):
        sel = arms[side]
        worst = 0.0
        for i, f in enumerate(frames):
            Rw, P = fk(par, H, clip["R"][f], clip["T"][f])
            worst = max(worst, pen_depth(trees[i], skin(V[sel], J[sel], W[sel], H, Rw, P)))
        out[side]["depthAfterCm"] = round(100 * worst, 2)
    return out


def arm_top_frames(sk, clip):
    """Frame of the highest hand per side (the two peaks of the alternating raise)."""
    out = {}
    for side in ("Left", "Right"):
        ys = [fk(sk.parent, sk.heads, clip["R"][f], clip["T"][f])[1][sk.j(side + "Hand")][1] for f in range(len(clip["R"]))]
        out[side] = int(np.argmax(ys))
    return out


# =========================================================================== metrics
def palm_dev(sk, src, clip, G_src_only=False):
    """Max angle (deg) between our palm normal / foot forward / sole normal and the source's, per frame."""
    n = src["names"]
    mi = lambda b: n.index(MIX + b)  # noqa: E731
    out = {}
    for side in ("Left", "Right"):
        pn_o = palm_normal(sk.heads, sk.j, side)
        pn_m = palm_normal(src["H0"], mi, side)
        jf = sk.j(side + "Foot")
        fo = sk.heads[sk.j(side + "ToeBase")] - sk.heads[jf]
        fo[1] = 0
        fm = src["H0"][mi(side + "ToeBase")] - src["H0"][mi(side + "Foot")]
        fm[1] = 0
        dp, df, ds, dh = 0.0, 0.0, 0.0, 0.0
        for f in range(len(clip["R"])):
            Rw, P = fk(sk.parent, sk.heads, clip["R"][f], clip["T"][f])
            D = lambda b: src["A"][f][mi(b)] @ src["A0"][mi(b)].T  # noqa: E731
            dp = max(dp, vang(Rw[sk.j(side + "Hand")] @ pn_o, D(side + "Hand") @ pn_m))
            df = max(df, vang(Rw[jf] @ fo, D(side + "Foot") @ fm))
            ds = max(ds, vang(Rw[jf] @ np.array([0, 1.0, 0]), D(side + "Foot") @ np.array([0, 1.0, 0])))
            hd = P[sk.j(side + "HandMiddle1")] - P[sk.j(side + "Hand")]
            hm = src["P"][f][mi(side + "HandMiddle1")] - src["P"][f][mi(side + "Hand")]
            dh = max(dh, vang(hd, hm))
        out[side] = {"palmNormalDeg": round(dp, 2), "handDirDeg": round(dh, 2), "footFwdDeg": round(df, 2), "soleNormalDeg": round(ds, 2)}
    return out


def posture(sk, L, t):
    """Side-view posture numbers of one pose: torso lean (Hips -> Neck, + = forward), neck lean
    (Neck -> Head), head pitch (+ = nose down) and knee flexion (deg)."""
    Rw, P = fk(sk.parent, sk.heads, L, t)
    H = sk.heads

    def lean(a, b, ref):
        v, r = P[sk.j(b)] - P[sk.j(a)], H[sk.j(b)] - H[sk.j(a)]
        return math.degrees(math.atan2(v[2], v[1])) - (math.degrees(math.atan2(r[2], r[1])) if ref else 0)
    fwd = Rw[sk.j("Head")] @ np.array([0, 0, 1.0])
    knees = []
    for s in ("Left", "Right"):
        a, b = unit(P[sk.j(s + "Leg")] - P[sk.j(s + "UpLeg")]), unit(P[sk.j(s + "Foot")] - P[sk.j(s + "Leg")])
        knees.append(math.degrees(math.acos(max(-1, min(1, float(a @ b))))))
    return {"torsoLeanDeg": round(lean("Hips", "Neck", False), 1), "neckLeanDeg": round(lean("Neck", "Head", False), 1),
            "headPitchDownDeg": round(math.degrees(math.atan2(-fwd[1], math.hypot(fwd[0], fwd[2]))), 1),
            "kneeFlexDeg": [round(k, 1) for k in knees]}


def footfall(sk, body, clip, foot_idx):
    """Per frame the lowest foot vertex (cm); stance slide = horizontal speed (cm/s) of a foot's contact
    patch (its vertices within 0.5 cm of the floor in two consecutive frames, same vertices)."""
    F = len(clip["R"])
    low = np.zeros(F)
    pos = {s_: [] for s_ in ("Left", "Right")}
    for f in range(F):
        Rw, P = fk(sk.parent, sk.heads, clip["R"][f], clip["T"][f])
        for s_ in ("Left", "Right"):
            sel = foot_idx[s_]
            pos[s_].append(skin(body["V"][sel], body["J"][sel], body["W"][sel], sk.heads, Rw, P))
        low[f] = min(pos["Left"][f][:, 1].min(), pos["Right"][f][:, 1].min())
    speed = []
    for s_ in ("Left", "Right"):
        for f in range(F - 1):
            a, b = pos[s_][f], pos[s_][f + 1]
            m = (a[:, 1] < 0.005) & (b[:, 1] < 0.005)
            if m.sum() >= 5:
                speed.append(float(np.linalg.norm((b[m] - a[m])[:, [0, 2]], axis=1).mean()) * FPS)
    return {"lowestCm": [round(100 * float(low.min()), 2), round(100 * float(low.max()), 2)],
            "stanceSpeedCmS": [round(100 * float(np.median(speed)), 1), round(100 * float(np.max(speed)), 1)] if speed else None,
            "perFrameLowestCm": [round(100 * float(x), 2) for x in low]}


def hand_clearance(sk, body, clip, step=2):
    """Smallest distance (cm) from a hand / finger vertex to a thigh / hips / torso vertex (dominant
    weight > 0.4) over the clip (both sides), and the frame."""
    J, W = body["J"], body["W"]
    dom = J[:, 0]
    tor = [sk.j(x) for x in ("Hips", "Spine", "Spine1", "Spine2")]
    best, bf = 9.0, -1
    sets = []
    for s in ("Left", "Right"):
        hv = np.nonzero(np.isin(dom, [sk.j(x) for x in sk.names if x.startswith(s + "Hand")]) & (W[:, 0] > 0.4))[0]
        tv = np.nonzero(np.isin(dom, tor + [sk.j("LeftUpLeg"), sk.j("RightUpLeg")]) & (W[:, 0] > 0.4))[0]
        sets.append((hv[::2], tv[::3]))
    for f in range(0, len(clip["R"]), step):
        Rw, P = fk(sk.parent, sk.heads, clip["R"][f], clip["T"][f])
        for hv, tv in sets:
            A = skin(body["V"][hv], J[hv], W[hv], sk.heads, Rw, P)
            B = skin(body["V"][tv], J[tv], W[tv], sk.heads, Rw, P)
            for i in range(0, len(A), 300):
                d = float(np.sqrt(((A[i:i + 300, None] - B[None]) ** 2).sum(2)).min())
                if d < best:
                    best, bf = d, f
    return round(100 * best, 2), bf


def on_body(clip, sk_from, sk_to):
    """Same rotations on another skeleton, Hips offset scaled by the hips height ratio (viewer rule)."""
    if sk_from is sk_to:
        return clip
    hf, ht = sk_from.heads[0], sk_to.heads[0]
    return {"R": clip["R"], "T": ht + (clip["T"] - hf) * (ht[1] / hf[1])}


# =========================================================================== GLB writer
def write_animations(path, sk_f, clips, extras):
    nb = len(sk_f.names)
    js = {"asset": {"version": "2.0", "generator": "MyCloset blender/build_animations.py (WP15/16, WP18)", "extras": extras},
          "scene": 0, "scenes": [{"name": "Scene", "nodes": [0]}], "nodes": [], "accessors": [],
          "bufferViews": [], "buffers": [], "animations": []}
    for j, n in enumerate(sk_f.names):
        p = sk_f.parent[j]
        node = {"name": n, "translation": [float(x) for x in np.round(sk_f.heads[j] - (sk_f.heads[p] if p >= 0 else 0), 6)]}
        if sk_f.children[j]:
            node["children"] = sk_f.children[j]
        js["nodes"].append(node)
    bn = bytearray()

    def add(arr, typ, minmax=False):
        arr = np.ascontiguousarray(arr, dtype=np.float32)
        while len(bn) % 4:
            bn.append(0)
        js["bufferViews"].append({"buffer": 0, "byteOffset": len(bn), "byteLength": arr.nbytes})
        bn.extend(arr.tobytes())
        acc = {"bufferView": len(js["bufferViews"]) - 1, "componentType": 5126, "count": int(arr.shape[0]), "type": typ}
        if minmax:
            acc["min"] = [float(x) for x in np.atleast_1d(arr.min(0))]
            acc["max"] = [float(x) for x in np.atleast_1d(arr.max(0))]
        js["accessors"].append(acc)
        return len(js["accessors"]) - 1
    for name in CLIP_ORDER:
        c = clips[name]
        F = len(c["R"])
        ti = add(np.arange(F) / FPS, "SCALAR", True)
        samplers, channels = [], []
        for j in range(nb):
            q = np.array([mat_to_quat(R) for R in c["R"][:, j]])
            for k in range(1, F):
                if q[k] @ q[k - 1] < 0:
                    q[k] = -q[k]
            samplers.append({"input": ti, "output": add(q, "VEC4"), "interpolation": "LINEAR"})
            channels.append({"sampler": len(samplers) - 1, "target": {"node": j, "path": "rotation"}})
        samplers.append({"input": ti, "output": add(c["Tstore"], "VEC3"), "interpolation": "LINEAR"})
        channels.append({"sampler": len(samplers) - 1, "target": {"node": 0, "path": "translation"}})
        js["animations"].append({"name": name, "samplers": samplers, "channels": channels})
    js["buffers"] = [{"byteLength": len(bn)}]
    write_glb(path, js, bn)


# =========================================================================== review renders (Workbench)
class Review:
    """Workbench renders of numpy-posed meshes on a floor (copied from rig.Review, WP6)."""

    def __init__(self, F, px=900):
        import bpy
        self.bpy = bpy
        self.F = F
        self.px = px
        sc = self.sc = bpy.data.scenes.new("WP15Review")
        sc.render.engine = "BLENDER_WORKBENCH"
        sh = sc.display.shading
        sh.light = "STUDIO"
        sh.color_type = "OBJECT"
        sh.show_specular_highlight = True
        sh.show_cavity = True
        sh.cavity_type = "SCREEN"
        sh.curvature_ridge_factor = 0.6
        sh.curvature_valley_factor = 0.6
        sh.show_shadows = True
        sh.shadow_intensity = 0.35
        sc.display.light_direction = (0.35, 0.45, 0.82)
        w = bpy.data.worlds.new("WP15World")
        w.color = (0.30, 0.31, 0.34)
        sc.world = w
        sc.display.render_aa = "8"
        sc.render.resolution_y = px
        sc.render.resolution_percentage = 100
        sc.view_settings.view_transform = "Standard"
        sc.render.image_settings.file_format = "PNG"
        sc.render.image_settings.color_mode = "RGB"
        cd = bpy.data.cameras.new("WP15Cam")
        cd.type = "ORTHO"
        cd.sensor_fit = "HORIZONTAL"
        self.cam = bpy.data.objects.new("WP15Cam", cd)
        sc.collection.objects.link(self.cam)
        sc.camera = self.cam
        fl = bpy.data.meshes.new("WP15Floor")
        fl.from_pydata([(-50, -50, 0), (50, -50, 0), (50, 50, 0), (-50, 50, 0)], [], [(0, 1, 2, 3)])
        self.floor = bpy.data.objects.new("WP15Floor", fl)
        self.floor.color = (0.55, 0.56, 0.58, 1)
        sc.collection.objects.link(self.floor)
        self.pool = []

    def _obj(self, i, nv):
        bpy = self.bpy
        while len(self.pool) <= i:
            me = bpy.data.meshes.new("WP15Body%d" % len(self.pool))
            me.from_pydata([(0, 0, 0)] * nv, [], [tuple(f) for f in self.F.tolist()])
            me.shade_smooth()
            o = bpy.data.objects.new("WP15Body%d" % len(self.pool), me)
            o.color = (0.80, 0.80, 0.78, 1)
            self.sc.collection.objects.link(o)
            self.pool.append(o)
        return self.pool[i]

    def render(self, bodies, path, yaws, pitch=4.0, gap=0.12, colors=None, fixed_w=None):
        """bodies: (N, 3) glTF positions; yaw 0 = front, -90 = the body's left profile (it faces
        right in the image). Bodies are placed side by side; fixed_w: slot width (m) per body."""
        bpy = self.bpy
        self.sc.render.resolution_y = self.px
        for o in self.pool:
            o.hide_render = True
        x = 0.0
        top = 0.0
        if fixed_w == "auto":     # one slot width for all: the widest pose, centred on the pelvis
            fixed_w = 0.04
            for Vg, yaw in zip(bodies, yaws):
                a = math.radians(yaw)
                xr = (Vg @ C_GL) @ np.array([math.cos(a), math.sin(a), 0])
                fixed_w = max(fixed_w, 2 * np.abs(xr - np.median(xr)).max())
        for i, (Vg, yaw) in enumerate(zip(bodies, yaws)):
            Vb = Vg @ C_GL                                  # glTF -> Blender
            a = math.radians(yaw)
            Rz = np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])
            Vr = Vb @ Rz.T
            if fixed_w:
                off = x + fixed_w / 2 - np.median(Vr[:, 0])
                w = fixed_w
            else:
                lo, hi = Vr[:, 0].min(), Vr[:, 0].max()
                off = x - lo
                w = hi - lo
            o = self._obj(i, len(Vb))
            o.data.vertices.foreach_set("co", (Vr + np.array([off, 0, 0])).ravel())
            o.data.update()
            o.color = colors[i] if colors else (0.80, 0.80, 0.78, 1)
            o.hide_render = False
            top = max(top, Vr[:, 2].max())
            x += w + gap
        width = x - gap
        px = self.sc.render.resolution_y
        H = top * 1.06 + 0.08
        self.sc.render.resolution_x = int(px * max(0.4, (width + 0.2) / H))
        cam = self.cam
        cam.data.ortho_scale = max(H * self.sc.render.resolution_x / px, width + 0.2)
        sh = cam.data.ortho_scale * px / self.sc.render.resolution_x
        p = math.radians(pitch)
        cam.rotation_euler = (math.pi / 2 - p, 0, 0)
        cam.location = (width / 2, -10 * math.cos(p), sh / 2 - 0.05 + 10 * math.sin(p))
        self.floor.hide_render = False
        self.sc.render.filepath = path
        bpy.ops.render.render(write_still=True, scene=self.sc.name)

    def close(self, Vg, center, size, yaw, path, px=520, pitch=8.0, floor=True):
        bpy = self.bpy
        for o in self.pool:
            o.hide_render = True
        Vb = Vg @ C_GL
        c = np.asarray(center) @ C_GL
        a = math.radians(-yaw)
        Rz = np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])
        Vr = (Vb - [c[0], c[1], 0]) @ Rz.T
        o = self._obj(0, len(Vb))
        o.data.vertices.foreach_set("co", Vr.ravel())
        o.data.update()
        o.color = (0.80, 0.80, 0.78, 1)
        o.hide_render = False
        self.floor.hide_render = not floor
        sc = self.sc
        sc.render.resolution_x = sc.render.resolution_y = px
        self.cam.data.ortho_scale = size
        p = math.radians(pitch)
        self.cam.rotation_euler = (math.pi / 2 - p, 0, 0)
        self.cam.location = (0, -5 * math.cos(p), c[2] + 5 * math.sin(p))
        sc.render.filepath = path
        bpy.ops.render.render(write_still=True, scene=sc.name)
        self.floor.hide_render = False


def grid_images(rows, out, gap=6, label_rows=None):
    """rows: list of lists of PNG paths -> one PNG (first row on top); temporary tiles removed."""
    import bpy
    loaded = []
    for row in rows:
        r = []
        for p in row:
            img = bpy.data.images.load(p, check_existing=False)
            w, h = img.size
            r.append(np.array(img.pixels[:]).reshape(h, w, 4))
            bpy.data.images.remove(img)
        loaded.append(r)
    bg = np.array([0.12, 0.12, 0.13, 1])
    strips = []
    for r in loaded:
        H = max(t.shape[0] for t in r)
        parts = []
        for i, t in enumerate(r):
            if t.shape[0] < H:
                t = np.concatenate([np.ones((H - t.shape[0], t.shape[1], 4)) * bg, t], 0)
            parts.append(t)
            if i < len(r) - 1:
                parts.append(np.ones((H, gap, 4)) * bg)
        strips.append(np.concatenate(parts, 1))
    Wd = max(s.shape[1] for s in strips)
    strips = [np.concatenate([s, np.ones((s.shape[0], Wd - s.shape[1], 4)) * bg], 1) for s in strips]
    big = strips[-1]
    for s in strips[-2::-1]:
        big = np.concatenate([big, np.ones((gap, Wd, 4)) * bg, s], 0)
    im = bpy.data.images.new("grid", big.shape[1], big.shape[0], alpha=False)
    im.pixels.foreach_set(big.ravel().astype(np.float32))
    im.filepath_raw = out
    im.file_format = "PNG"
    im.save()
    bpy.data.images.remove(im)
    for row in rows:
        for p in row:
            if p != out and os.path.exists(p):
                os.remove(p)


def review(docs, sk, sex, body, clips, ids, old, stats):
    """docs/review/anim2-<clip>-<sex>-front.png / -side.png (8 evenly spaced frames), hands / feet
    close-ups, posture side views (new idle vs old idle vs rest)."""
    R = Review(body["F"])
    V0, J, W, H = body["V"], body["J"], body["W"], sk.heads

    def pose(c, f):
        Rw, P = fk(sk.parent, H, c["R"][f], c["T"][f])
        return skin(V0, J, W, H, Rw, P), P
    tmp = os.path.join(docs, "_wp15_%s_%%d.png" % sex)
    for cid in ids:
        if cid.startswith("armRaise") and FIX["raise_source"] == "mixamo":
            continue                     # WP18 sheets: review_arm_raise (anim3-armRaise-*)
        c = clips[cid]
        F = len(c["R"])
        loop = not cid.startswith("armRaise")
        fr = [int(round(i * (F - 1) / 8)) for i in range(8)] if loop else [int(round(i * (F - 1) / 7)) for i in range(8)]
        Vs = [pose(c, f)[0] for f in fr]
        short = cid.replace("_" + sex, "")
        R.render(Vs, os.path.join(docs, "anim2-%s-%s-front.png" % (short, sex)), [0] * 8, fixed_w="auto")
        R.render(Vs, os.path.join(docs, "anim2-%s-%s-side.png" % (short, sex)), [-90] * 8, fixed_w="auto")
        stats.setdefault(cid, {})["sheetFrames"] = fr
        log("    review %s on %s: frames %s" % (cid, sex, fr))
    # hands / feet close-ups at 3 representative frames of idle, walk, run (and dance)
    rows = []
    for cid in [i for i in ids if not i.startswith("armRaise")]:
        c = clips[cid]
        F = len(c["R"])
        row = []
        for f in (0, (F - 1) // 3, 2 * (F - 1) // 3):
            V, P = pose(c, f)
            for s, yaw in (("Right", -90), ("Left", 90)):
                p = tmp % len([x for r in rows for x in r] + row)
                R.close(V, P[sk.j(s + "HandMiddle1")], 0.26, yaw, p, px=300, floor=False)
                row.append(p)
        rows.append(row)
    grid_images(rows, os.path.join(docs, "anim2-hands-%s.png" % sex))
    rows = []
    for cid in [i for i in ids if not i.startswith("armRaise")]:
        c = clips[cid]
        F = len(c["R"])
        row = []
        for f in (0, (F - 1) // 4, (F - 1) // 2, 3 * (F - 1) // 4):
            V, P = pose(c, f)
            for side in ("Left", "Right"):
                a_ = P[sk.j(side + "Foot")]
                ctr = np.array([a_[0], 0.11, a_[2] + 0.05])
                p = tmp % (100 + len([x for r in rows for x in r] + row))
                R.close(V, ctr, 0.36, -90, p, px=260, pitch=3.0)
                row.append(p)
        rows.append(row)
    grid_images(rows, os.path.join(docs, "anim2-feet-%s.png" % sex))
    # posture: rest | old idle (2 frames) | new idle (2 frames), pure side view
    idle = clips["idle_" + sex]
    F = len(idle["R"])
    Vrest = V0
    bodies_ = [Vrest]
    labels = ["rest"]
    if old is not None:
        o_R, o_T = old
        for f in (0, len(o_R) // 2):
            Rw, P = fk(sk.parent, H, o_R[f], o_T[f])
            bodies_.append(skin(V0, J, W, H, Rw, P))
            labels.append("old%d" % f)
    for f in (0, F // 2):
        bodies_.append(pose(idle, f)[0])
        labels.append("new%d" % f)
    cols = [(0.80, 0.80, 0.78, 1)] + [(0.78, 0.66, 0.60, 1)] * (len(bodies_) - 3) + [(0.62, 0.72, 0.80, 1)] * 2
    R.render(bodies_, os.path.join(docs, "anim2-posture-%s-side.png" % sex), [-90] * len(bodies_), colors=cols, fixed_w=0.55)
    R.render([Vrest, Vrest], os.path.join(docs, "anim2-rest-%s.png" % sex), [-90, 0], fixed_w=0.7)
    stats["postureSheet"] = labels
    for o in R.pool:
        R.bpy.data.objects.remove(o, do_unlink=True)
    R.bpy.data.scenes.remove(R.sc)


def read_morphs(path):
    """Morph target position deltas of a body GLB: {target name: (N, 3)} (glTF relative targets)."""
    js, bn = read_glb(path)
    node = next(n for n in js["nodes"] if "mesh" in n and "skin" in n)
    mesh = js["meshes"][node["mesh"]]
    names = mesh.get("extras", {}).get("targetNames", [])
    return {names[i]: read_acc(js, bn, t["POSITION"]).astype(np.float64) for i, t in enumerate(mesh["primitives"][0].get("targets", []))}


def morphed_body(sk, body, sex_json, morphs, influences):
    """Body + skeleton at a set of morph influences (rest pose, model metres at root scale 1), the
    viewer's rule: V = V0 + sum w dV; head = head + sum w keyJointDeltas."""
    V = body["V"].copy()
    heads = sk.heads.copy()
    deltas = sex_json["skeleton"]["keyJointDeltas"]
    for k, w in influences.items():
        if not w:
            continue
        V += w * morphs[k]
        heads += w * np.array(deltas[k], float)
    b = dict(body)
    b["V"] = V
    s2 = Skel.__new__(Skel)
    s2.__dict__.update(sk.__dict__)
    s2.heads = heads
    return s2, b


def review_arm_raise(docs, sk, sex, body, clip, heavy=None, heavy_label=""):
    """WP18 review: docs/review/anim3-armRaise-<sex>-front.png / -side.png (10 frames incl. both
    peaks), -shoulders.png (each raised side at its peak: front, outer side, from behind-outside,
    from below-outside; second row set = the heavy body), -hands.png (raised hand at its peak from the
    outside / above, hanging hands at frame 0), and -heavy-front.png / -heavy-side.png (6 frames).
    heavy = (skeleton, body) of a morphed body; the clip is put on it with the viewer's hips remap and
    grounded per frame on its lowest foot vertex (the viewer's arm fit is not modelled here)."""
    R = Review(body["F"])
    out = []

    def poses(k, b, c, frames, ground_=False):
        res = []
        for f in frames:
            Rw, P = fk(k.parent, k.heads, c["R"][f], c["T"][f])
            V = skin(b["V"], b["J"], b["W"], k.heads, Rw, P)
            if ground_:
                lift = -V[b["foot_all"], 1].min()
                V[:, 1] += lift
                P = P + np.array([0, lift, 0])
            res.append((V, P))
        return res
    F = len(clip["R"])
    tops = arm_top_frames(sk, clip)
    fr = sorted(set([int(round(i * (F - 1) / 7)) for i in range(8)] + list(tops.values())))
    Vs = [v for v, _ in poses(sk, body, clip, fr)]
    for view, yaw in (("front", 0), ("side", -90)):
        p = os.path.join(docs, "anim3-armRaise-%s-%s.png" % (sex, view))
        R.render(Vs, p, [yaw] * len(Vs), fixed_w="auto")
        out.append(p)
    sets = [("basis", sk, body, clip, False)]
    if heavy is not None:
        hk, hb = heavy
        sets.append((heavy_label, hk, hb, on_body(clip, sk, hk), True))
        hfr = [int(round(i * (F - 1) / 5)) for i in range(6)]
        hfr = sorted(set(hfr + list(tops.values())))
        HV = [v for v, _ in poses(hk, hb, sets[-1][3], hfr, True)]
        for view, yaw in (("front", 0), ("side", -90)):
            p = os.path.join(docs, "anim3-armRaise-%s-heavy-%s.png" % (sex, view))
            R.render(HV, p, [yaw] * len(HV), fixed_w="auto")
            out.append(p)
    tmp = os.path.join(docs, "_wp18_%s_%%d.png" % sex)
    n = [0]

    def tile():
        n[0] += 1
        return tmp % n[0]
    rows = []
    for label, k, b, c, g in sets:
        for side, sg in (("Right", -1), ("Left", 1)):
            f = tops[side]
            V, P = poses(k, b, c, [f], g)[0]
            ctr = P[k.j(side + "Arm")] + np.array([-sg * 0.02, -0.02, 0.06])
            row = []
            # close(): yaw +90 looks at the body's left side, -90 its right side, 0 front, 180 back
            for yaw, pitch in ((0, 4), (sg * 90, 4), (sg * 140, 8), (sg * 110, -40)):
                p = tile()
                R.close(V, ctr, 0.42, yaw, p, px=380, pitch=pitch, floor=False)
                row.append(p)
            rows.append(row)
    p = os.path.join(docs, "anim3-armRaise-%s-shoulders.png" % sex)
    grid_images(rows, p)
    out.append(p)
    rows = []
    for label, k, b, c, g in sets[:1]:
        row = []
        for side, sg in (("Right", -1), ("Left", 1)):
            V, P = poses(k, b, c, [tops[side]], g)[0]
            for yaw, pitch in ((sg * 90, 4), (sg * 90, 60)):
                p = tile()
                R.close(V, P[k.j(side + "HandMiddle1")], 0.24, yaw, p, px=300, pitch=pitch, floor=False)
                row.append(p)
        rows.append(row)
        row = []
        V, P = poses(k, b, c, [0], g)[0]
        for side, sg in (("Right", -1), ("Left", 1)):
            for yaw in (sg * 90, 0):
                p = tile()
                R.close(V, P[k.j(side + "HandMiddle1")], 0.26, yaw, p, px=300, floor=False)
                row.append(p)
        rows.append(row)
    p = os.path.join(docs, "anim3-armRaise-%s-hands.png" % sex)
    grid_images(rows, p)
    out.append(p)
    for o in R.pool:
        R.bpy.data.objects.remove(o, do_unlink=True)
    R.bpy.data.scenes.remove(R.sc)
    return out


# =========================================================================== main
def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "public/mannequin/animations_mixamo.glb"))
    ap.add_argument("--docs", default=os.path.join(ROOT, "docs/review"))
    ap.add_argument("--src", default=os.path.join(ROOT, "data/mixamo"))
    ap.add_argument("--assets", default=os.path.join(ROOT, "public/mannequin"))
    ap.add_argument("--cache", default=None, help="npz cache of the FBX imports (optional)")
    ap.add_argument("--no-review", action="store_true")
    ap.add_argument("--stats", default=None, help="write the numbers as JSON here")
    ap.add_argument("--review-armraise-only", action="store_true", help="WP18: only the anim3-armRaise-* review renders")
    ap.add_argument("--heavy", default=None, help="WP18 review: JSON {sex: {influences, h, w}} of a heavy body (viewer solver)")
    a = ap.parse_args(argv)
    for k in ("out", "docs", "src", "assets"):
        setattr(a, k, os.path.abspath(getattr(a, k)))
    heavy_json = json.load(open(a.heavy)) if a.heavy else {}
    man = json.load(open(os.path.join(a.assets, "bodies.json")))
    sk = {s: Skel(man["bodies"][s]["skeleton"]["bones"]) for s in SEXES}
    assert sk["female"].names == sk["male"].names and sk["female"].parent == sk["male"].parent
    bodies = {}
    for s in SEXES:
        b = read_body(os.path.join(a.assets, man["bodies"][s]["model"]))
        assert b["joints"] == sk[s].names, "%s.glb joint order differs from bodies.json" % s
        bodies[s] = b
    log("skeleton: %d bones; bodies: %s" % (len(sk["female"].names), {s: len(bodies[s]["V"]) for s in SEXES}))
    srcs = load_sources(a.src, a.cache, (RAISE_SOURCE,) if FIX["raise_source"] == "mixamo" else ())
    for fn, d in srcs.items():
        missing = [n for n in sk["female"].names if MIX + n not in d["names"]]
        assert not missing, "%s: bones missing %s" % (fn, missing)
    base_srcs = {fn: d for fn, d in srcs.items() if fn != RAISE_SOURCE}   # hinge of the 7 base clips only
    hinge = {s: mixamo_hinge(base_srcs, s) for s in ("Left", "Right")}
    log("Mixamo elbow hinge (rest, forearm): L %s R %s" % (hinge["Left"].round(3), hinge["Right"].round(3)))
    foot = {}
    for s in SEXES:
        V = bodies[s]["V"]
        J, W = bodies[s]["J"], bodies[s]["W"]
        fi = {}
        for side in ("Left", "Right"):
            js_ = [sk[s].j(side + "Foot"), sk[s].j(side + "ToeBase")]
            fi[side] = np.nonzero(((np.isin(J, js_) * W).sum(1) > 0.5) & (V[:, 1] < 0.15))[0]
        fi["all"] = np.concatenate([fi["Left"], fi["Right"]])
        foot[s] = fi
    arm_sets_ = {s: arm_sets(sk[s], bodies[s]) for s in SEXES}
    clips, stats = {}, {}
    for cid, (fn, sex) in SOURCES.items():
        s = sex or "female"
        k = sk[s]
        src = srcs[fn]
        c = retarget(k, src, hinge)
        st = {"source": fn, "rest": s, "framesSource": len(src["A"]), "hipsScale": round(c["scale"], 4), "offsets": c["offsets"]}
        st["loopResidualDeg"] = round(close_loop(c, int(round(FIX["loop_blend_s"] * FPS))), 3)
        st["hipsDriftCm"] = round(100 * remove_drift(c), 2)
        st["orientDev"] = palm_dev(k, src, c)
        st["posture0"] = posture(k, c["R"][0], c["T"][0])
        kind = cid.split("_")[0]
        if kind in FIX["track_cm"]:
            st["trackFix"] = track_fix(k, c, FIX["track_cm"][kind])
            log("    track fix (min ankle offset cm, abduction deg): %s" % st["trackFix"])
        st["postureFix"] = posture_fix(k, c, FIX["posture"][cid.split("_")[0]])
        if cid.startswith("idle"):
            st["idleHipsLiftCm"] = round(100 * straighten_idle_knees(k, c, FIX["idle_knee_keep"]), 2)
        lo0, sh = ground(k, bodies[s], c, source_contact(src), c["scale"], foot[s]["all"])
        st["groundShiftCm"] = [round(100 * sh.min(), 2), round(100 * sh.max(), 2)]
        st["lowestBeforeGroundCm"] = [round(100 * lo0.min(), 2), round(100 * lo0.max(), 2)]
        st["armFix"] = fix_arms(k, bodies[s], c, arm_sets_[s])
        st["postureFinal"] = posture(k, c["R"][0], c["T"][0])
        st["orientDevFinal"] = palm_dev(k, src, c)
        clips[cid] = c
        stats[cid] = st
        log("clip %-12s %3d keys (%.2f s) on %s: loop residual %.3f deg, drift %.2f cm, ground shift %s cm, arm fix %s"
            % (cid, len(c["R"]), (len(c["R"]) - 1) / FPS, s, st["loopResidualDeg"], st["hipsDriftCm"], st["groundShiftCm"], st["armFix"]))
        log("    orientation vs source: %s" % st["orientDev"])
        log("    offsets: %s" % c["offsets"])
        log("    posture f0: before %s after %s" % (st["posture0"], st["postureFinal"]))
    for s in SEXES:
        if FIX["raise_source"] == "mixamo":
            c, st = mixamo_arm_raise(sk[s], bodies[s], srcs[RAISE_SOURCE], hinge, foot[s]["all"], pen_sets(sk[s], bodies[s]))
            st["rest"] = s
            st["topFrames"] = arm_top_frames(sk[s], c)
            st["armToChestCm"] = arm_to_chest(sk[s], bodies[s], c, arm_sets_[s])
            log("clip %-16s %3d keys (%.2f s) on %s: loop residual %.3f deg, drift %.2f cm, ground shift %s cm, penetration guard %s"
                % ("armRaise_" + s, len(c["R"]), (len(c["R"]) - 1) / FPS, s, st["loopResidualDeg"], st["hipsDriftCm"], st["groundShiftCm"], st["penGuard"]))
            log("    orientation vs source: before %s / final %s" % (st["orientDev"], st["orientDevFinal"]))
            log("    posture f0 %s; top frames %s; arm (upper arm / forearm / hand) to chest min %s" % (st["postureFinal"], st["topFrames"], st["armToChestCm"]))
        else:
            c = arm_raise(sk[s], clips["idle_" + s], **FIX["raise"])
            st = {"source": "authored (build_animations.arm_raise, WP9 shoulder rhythm) on idle_" + s, "rest": s}
        clips["armRaise_" + s] = c
        stats["armRaise_" + s] = st
    # numbers on the Basis bodies
    for cid in CLIP_ORDER:
        s = stats[cid]["rest"]
        bodies_for = SEXES if cid == "dance" else (s,)
        for b in bodies_for:
            cb = on_body(clips[cid], sk[s], sk[b])
            ff = footfall(sk[b], bodies[b], cb, foot[b])
            hc = hand_clearance(sk[b], bodies[b], cb)
            stats[cid].setdefault("basis", {})[b] = {"lowestFootCm": ff["lowestCm"], "stanceFootSpeedCmS": ff["stanceSpeedCmS"],
                                                     "handToBodyCm": hc[0], "handToBodyFrame": hc[1]}
            log("  %-16s on %-6s lowest foot %s cm, stance foot speed (median, max) %s cm/s, hand-to-body min %.1f cm (f%d)"
                % (cid, b, ff["lowestCm"], ff["stanceSpeedCmS"], hc[0], hc[1]))
    # store: Hips track in the female frame
    hr = sk["female"].heads[0]
    for cid, c in clips.items():
        s = stats[cid]["rest"]
        hs = sk[s].heads[0]
        c["Tstore"] = hr + (c["T"] - hs) * (hr[1] / hs[1])
    extras = {
        "fps": FPS,
        "restSkeleton": "female Basis (bodies.json -> bodies.female.skeleton)",
        "hipsRest": [float(x) for x in np.round(hr, 6)],
        "hipsTranslation": "absolute Hips position of the female rest skeleton; apply as offset (value - hipsRest) scaled by bodyHipsRestY / hipsRest[1]. "
                           "Clips with rest 'male' were authored on the male Basis skeleton and stored in the female frame (hipsRest + (T - hipsRest_male) * hipsRest.y / hipsRest_male.y); "
                           "use restSkeletons.male for their grounding FK.",
        "restSkeletons": {s: {"hipsRest": [float(x) for x in np.round(sk[s].heads[0], 6)],
                              "joints": {n: [float(x) for x in np.round(sk[s].heads[j] - (sk[s].heads[sk[s].parent[j]] if sk[s].parent[j] >= 0 else 0), 6)]
                                         for j, n in enumerate(sk[s].names)}} for s in SEXES},
        "clips": {cid: {"keys": len(clips[cid]["R"]), "duration": round((len(clips[cid]["R"]) - 1) / FPS, 4),
                        "loop": not cid.startswith("armRaise") or FIX["raise_source"] == "mixamo", "rest": stats[cid]["rest"],
                        "sex": None if cid == "dance" else stats[cid]["rest"], "source": stats[cid]["source"]} for cid in CLIP_ORDER},
        "credits": ("idle/walk/run/dance/armRaise: Adobe Mixamo (https://www.mixamo.com/), used under Mixamo's terms; raw FBX files not redistributed. "
                    "Rig: MakeHuman / MPFB2 (CC0).") if FIX["raise_source"] == "mixamo" else
                   ("idle/walk/run/dance: Adobe Mixamo (https://www.mixamo.com/), used under Mixamo's terms; raw FBX files not redistributed. "
                    "armRaise: authored for this project. Rig: MakeHuman / MPFB2 (CC0)."),
    }
    os.makedirs(os.path.dirname(a.out), exist_ok=True)
    write_animations(a.out, sk["female"], clips, extras)
    log("wrote %s (%.2f MB)" % (a.out, os.path.getsize(a.out) / 1e6))
    # self-check: read back, FK of the stored data equals the authored poses (female frame -> sex)
    names, Ha, js, back = read_animations(a.out)
    assert names == sk["female"].names
    for cid in CLIP_ORDER:
        b = back[cid]
        s = stats[cid]["rest"]
        hs, hr_ = sk[s].heads[0], Ha[0]
        T = hs + (b["T"] - hr_) * (hs[1] / hr_[1])
        eT = np.abs(T - clips[cid]["T"]).max()
        eR = max(rot_angle(b["R"][f, j], clips[cid]["R"][f, j]) for f in range(0, len(b["R"]), 7) for j in range(len(names)))
        loop_e = max(rot_angle(b["R"][0, j], b["R"][-1, j]) for j in range(len(names)))
        assert eT < 1e-4 and eR < 0.05, (cid, eT, eR)
        if extras["clips"][cid]["loop"] or cid.startswith("armRaise"):
            assert loop_e < 0.02 and np.abs(b["T"][0] - b["T"][-1]).max() < 1e-6, (cid, loop_e)
    log("read-back check OK (hips remap exact, first key == last key)")
    if a.stats:
        json.dump(stats, open(a.stats, "w"), indent=1, default=float)
    if not a.no_review:
        os.makedirs(a.docs, exist_ok=True)
        old = None
        op = os.path.join(a.assets, "animations.glb")
        if os.path.exists(op):
            on, oH, ojs, oclips = read_animations(op)
            if on == sk["female"].names and "idle" in oclips:
                old = oclips["idle"]
                ohr = oH[0]
        for s in SEXES:
            ids = [c for c in CLIP_ORDER if stats[c]["rest"] == s and c != "dance"] + ["dance"]
            o = None
            if old is not None:
                hs = sk[s].heads[0]
                o = (old["R"], hs + (old["T"] - ohr) * (hs[1] / ohr[1]))
            # posture numbers of the old idle on this body for comparison
            if o is not None:
                stats.setdefault("oldIdlePosture", {})[s] = posture(sk[s], o[0][0], o[1][0])
            stats.setdefault("restPosture", {})[s] = posture(sk[s], np.tile(np.eye(3), (len(sk[s].names), 1, 1)), sk[s].heads[0])
            cl = {c: on_body(clips[c], sk[stats[c]["rest"]], sk[s]) for c in ids}
            if not a.review_armraise_only:
                review(a.docs, sk[s], s, bodies[s], cl, ids, o, stats.setdefault("review_" + s, {}))
            if FIX["raise_source"] == "mixamo":
                heavy, hl = None, ""
                if a.heavy and s in heavy_json:
                    hj = heavy_json[s]
                    hk, hb = morphed_body(sk[s], bodies[s], man["bodies"][s], read_morphs(os.path.join(a.assets, man["bodies"][s]["model"])), hj["influences"])
                    hb["foot_all"] = foot[s]["all"]
                    heavy, hl = (hk, hb), "%s %s/%s" % (s, hj.get("h"), hj.get("w"))
                imgs = review_arm_raise(a.docs, sk[s], s, bodies[s], clips["armRaise_" + s], heavy, hl)
                log("    WP18 review %s: %s" % (s, [os.path.basename(x) for x in imgs]))
        log("review renders in %s" % a.docs)
        if a.stats:
            json.dump(stats, open(a.stats, "w"), indent=1, default=float)
    log("done")


if __name__ == "__main__":
    main()
