"""Round 3 / WP6: skeleton, skin, per-key joint offsets, animation clips (see blender/README.md).

Used by build_bodies.py. Conventions (the viewer depends on them):
- Rig: MPFB2's built-in `mixamo` rig + `weights.mixamo.json` (52 bones incl. fingers). Bone names in
  the GLBs / bodies.json / animations.glb are the Mixamo names without the `mixamorig:` prefix.
- Every joint node has an IDENTITY rest rotation ("world-aligned joint frames"). A joint's rest
  translation is head - parent head (glTF metres); the root (Hips) translation is its head. Inverse
  bind matrix = translate(-head). Animation rotations are local rotations in these frames, so one
  clip drives every body (both sexes, any morph): only joint positions differ between bodies.
- glTF coordinates: Y up, metres, the body faces +Z, its left side is +X. Blender (x, y, z) ->
  glTF (x, z, -y); rotations R -> C R C^T, quaternion (w, x, y, z) -> (w, x, z, -y).
"""
import json
import math
import os
import struct

import numpy as np

NB = 13380
RIG_NAME = "mixamo"
PREFIX = "mixamorig:"
FPS = 30
C_GL = np.array([[1.0, 0, 0], [0, 0, 1.0], [0, -1.0, 0]])   # Blender -> glTF
CLIPS = ("idle", "walk", "run", "armRaise")
# WP9 tuning (see blender/README.md "WP9"): shoulder weight smoothing and clip clean-up
SHOULDER_SMOOTH = {"radius": (0.07, 0.20), "iters": 60,
                   "bones": ("Spine1", "Spine2", "Neck", "{s}Shoulder", "{s}Arm")}
CLIP_FIX = {"finger_close": 0.8, "finger_flex": (3.0, 4.0, 3.0),   # rest-hand relax (fraction of spread, deg)
            "forearm_twist": 75.0, "twist_hand_share": 0.5,         # palms towards the thighs
            "arms_out": 4.0, "run_arms_out": 6.0, "run_swing": 0.6,   # deg, deg, swing scale
            "run_arm_external": 10.0,                               # deg: run forearms point forward
            "raise": {"top_deg": 32.0, "clav_deg": 30.0, "plane_deg": 25.0, "protract_deg": 8.0, "spine_deg": 4.0}}


def to_gl(P):
    return np.asarray(P, float) @ C_GL.T


def from_gl(P):
    return np.asarray(P, float) @ C_GL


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


def smoothstep(e0, e1, x):
    t = min(max((x - e0) / (e1 - e0), 0.0), 1.0)
    return t * t * (3 - 2 * t)


def rot_angle(Ra, Rb):
    c = (np.trace(Ra.T @ Rb) - 1) / 2
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


# =========================================================================== rig definition
class RigDef:
    """MPFB's rig.mixamo.json: bone order, parents, and the joint strategies (CUBE = mean of a
    joint-cube vertex group, MEAN = mean of listed vertices), evaluated in numpy on a full HM08
    mesh (body + helpers + joint cubes) exactly like mpfb/entities/rig.py does."""

    def __init__(self, mpfb_data):
        d = json.load(open(os.path.join(mpfb_data, "rigs", "standard", "rig.%s.json" % RIG_NAME)))
        assert not d.get("is_subrig")
        self.defs = d["bones"]
        self.scale_factor = d.get("scale_factor")
        children, roots = {}, []
        for n, b in self.defs.items():
            for e in ("head", "tail"):
                assert "offset" not in b[e] and b[e]["strategy"] in ("CUBE", "MEAN", "VERTEX"), (n, b[e])
            (children.setdefault(b["parent"], []) if b["parent"] else roots).append(n)
        assert len(roots) == 1

        def key(n):
            s = n[len(PREFIX):]
            return (1 if s.startswith("Left") else 2 if s.startswith("Right") else 0, s)
        order = []

        def visit(n):
            order.append(n)
            for c in sorted(children.get(n, []), key=key):
                visit(c)
        visit(roots[0])
        self.full = order                                   # Blender names (with prefix)
        self.names = [n[len(PREFIX):] for n in order]       # exported names
        self.index = {n: i for i, n in enumerate(self.names)}
        self.parent = [order.index(self.defs[n]["parent"]) if self.defs[n]["parent"] else -1 for n in order]
        self.mpfb_data = mpfb_data

    def j(self, name):
        return self.index[name]

    @staticmethod
    def _end(info, V, groups):
        s = info["strategy"]
        if s == "CUBE":
            return V[groups[info["cube_name"]]].mean(0)
        if s == "MEAN":
            return V[info["vertex_indices"]].mean(0)
        return V[info["vertex_index"]]

    def heads(self, V, groups):
        return np.array([self._end(self.defs[n]["head"], V, groups) for n in self.full])

    def tails(self, V, groups):
        return np.array([self._end(self.defs[n]["tail"], V, groups) for n in self.full])

    def weights(self):
        """Dense (NB, nbones) skin weights of the body vertices, each row normalised to 1."""
        d = json.load(open(os.path.join(self.mpfb_data, "rigs", "standard", "weights.%s.json" % RIG_NAME)))["weights"]
        W = np.zeros((NB, len(self.full)))
        for b, lst in d.items():
            j = self.full.index(b)
            for v, x in lst:
                if v < NB:
                    W[v, j] += x
        assert (W.sum(1) > 0).all()
        return W / W.sum(1, keepdims=True)

    # ------------------------------------------------------------------ helper transfer
    def transfer_rows(self, Vb, groups, W):
        """For every helper vertex a joint strategy reads: which body vertices (and weights) its
        offset is taken from when an offset field exists on body vertices only (the diffused,
        region-masked macro fat/thin fields of the keys). Joint-cube vertices use the skin-weight
        ring of their joint: w_i = W[i, bone] * W[i, parent] (the band of vertices shared by the two
        bones that meet at the joint), so the cube follows the centroid of the limb section around
        the joint. Other referenced helpers (MEAN strategies on tights/hair helpers, which hug the
        skin) use the 8 nearest body vertices, inverse-distance weighted."""
        head_of, tail_of = {}, {}
        for j, n in enumerate(self.full):
            for end, dct in (("head", head_of), ("tail", tail_of)):
                e = self.defs[n][end]
                if e["strategy"] == "CUBE":
                    dct.setdefault(e["cube_name"], j)
        rows = {}
        for cube in sorted(set(head_of) | set(tail_of)):
            if cube in head_of:
                j = head_of[cube]
                p = self.parent[j]
                r = W[:, j] * W[:, p] if p >= 0 else W[:, j].copy()
                if r.sum() < 1.0:          # bones that barely share vertices: both bones' own weights
                    r = W[:, j] + (W[:, p] if p >= 0 else 0)
            else:
                r = W[:, tail_of[cube]].copy()
            sel = np.nonzero(r > 1e-3 * r.max())[0]
            w = r[sel] / r[sel].sum()
            for h in groups[cube]:
                rows[h] = (sel, w)
        for n in self.full:
            for e in ("head", "tail"):
                info = self.defs[n][e]
                idx = info.get("vertex_indices", [info["vertex_index"]] if "vertex_index" in info else [])
                for h in idx:
                    if h >= NB and h not in rows:
                        d = np.linalg.norm(Vb[:NB] - Vb[h], axis=1)
                        k = np.argsort(d)[:8]
                        w = 1.0 / (d[k] + 1e-3)
                        rows[h] = (k, w / w.sum())
        return rows

    @staticmethod
    def transfer(rows, Dbody, n_full):
        out = np.zeros((n_full, 3))
        for h, (sel, w) in rows.items():
            out[h] = w @ Dbody[sel]
        return out


# =========================================================================== forward kinematics / skinning
def fk(parent, heads, local_R, root_t):
    """World-aligned joint frames: world rotation and posed head of every joint."""
    nb = len(parent)
    Rw = np.zeros((nb, 3, 3))
    P = np.zeros((nb, 3))
    for j in range(nb):
        p = parent[j]
        if p < 0:
            Rw[j], P[j] = local_R[j], root_t
        else:
            Rw[j] = Rw[p] @ local_R[j]
            P[j] = P[p] + Rw[p] @ (heads[j] - heads[p])
    return Rw, P


def skin(V, J, W, heads, Rw, P):
    """Linear blend skinning (what three.js does): v' = sum_k w_k (R_j (v - head_j) + P_j)."""
    out = np.zeros_like(V)
    for k in range(J.shape[1]):
        j = J[:, k]
        out += W[:, k, None] * (np.einsum("nab,nb->na", Rw[j], V - heads[j]) + P[j])
    return out


def rotate_world(parent, heads, local_R, root_t, j, E):
    """Rotate joint j (and its subtree) by the world rotation E about its head."""
    Rw, _ = fk(parent, heads, local_R, root_t)
    p = parent[j]
    Rp = Rw[p] if p >= 0 else np.eye(3)
    local_R[j] = Rp.T @ E @ Rw[j]


# =========================================================================== GLB io
CT = {5126: np.float32, 5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5120: np.int8, 5122: np.int16}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read_glb(path):
    data = open(path, "rb").read()
    magic, ver, length = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and ver == 2 and length == len(data)
    off, js, bn = 12, None, b""
    while off < len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            bn = chunk
        off += 8 + clen
    return js, bytearray(bn)


def write_glb(path, js, bn):
    jb = json.dumps(js, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bn = bytes(bn) + b"\x00" * ((4 - len(bn) % 4) % 4)
    js_len = 12 + 8 + len(jb) + (8 + len(bn) if bn else 0)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, js_len))
        f.write(struct.pack("<I4s", len(jb), b"JSON") + jb)
        if bn:
            f.write(struct.pack("<I4s", len(bn), b"BIN\x00") + bn)


def _view_array(js, bn, view_i, byte_off, dtype, count, ncomp):
    v = js["bufferViews"][view_i]
    start = v.get("byteOffset", 0) + byte_off
    isz = np.dtype(dtype).itemsize
    stride = v.get("byteStride", isz * ncomp)
    if stride == isz * ncomp:
        return np.frombuffer(bytes(bn[start:start + count * stride]), dtype=dtype).reshape(count, ncomp).copy(), start, stride
    out = np.zeros((count, ncomp), dtype)
    for i in range(count):
        out[i] = np.frombuffer(bytes(bn[start + i * stride: start + i * stride + isz * ncomp]), dtype=dtype)
    return out, start, stride


def read_acc(js, bn, i):
    a = js["accessors"][i]
    dt, nc = CT[a["componentType"]], NCOMP[a["type"]]
    if "bufferView" in a:
        arr, _, _ = _view_array(js, bn, a["bufferView"], a.get("byteOffset", 0), dt, a["count"], nc)
    else:
        arr = np.zeros((a["count"], nc), dt)
    if "sparse" in a:
        sp = a["sparse"]
        idx, _, _ = _view_array(js, bn, sp["indices"]["bufferView"], sp["indices"].get("byteOffset", 0),
                                CT[sp["indices"]["componentType"]], sp["count"], 1)
        val, _, _ = _view_array(js, bn, sp["values"]["bufferView"], sp["values"].get("byteOffset", 0), dt, sp["count"], nc)
        arr = arr.copy()
        arr[idx[:, 0]] = val
    if a.get("normalized") and dt != np.float32:
        arr = arr.astype(np.float64) / np.iinfo(dt).max
    return arr


def write_acc_inplace(js, bn, i, arr):
    a = js["accessors"][i]
    dt, nc = CT[a["componentType"]], NCOMP[a["type"]]
    assert "sparse" not in a and arr.shape == (a["count"], nc)
    _, start, stride = _view_array(js, bn, a["bufferView"], a.get("byteOffset", 0), dt, a["count"], nc)
    raw = np.ascontiguousarray(arr.astype(dt))
    isz = np.dtype(dt).itemsize * nc
    for r in range(a["count"]) if stride != isz else []:
        bn[start + r * stride: start + r * stride + isz] = raw[r].tobytes()
    if stride == isz:
        bn[start:start + a["count"] * isz] = raw.tobytes()


def finalize_skin(path, rig, heads_gl, smooth_shoulders=True):
    """Rewrite the Blender-exported skinned GLB to the world-aligned joint convention:
    nodes = [Mannequin (mesh + skin)] + the 52 joints in `rig.names` order (Hips = node 1), joint
    rotations identity, translations head - parent head, IBM = translate(-head); JOINTS_0 remapped
    to the new joint order, WEIGHTS_0 renormalised. Mesh, morph targets and material untouched."""
    js, bn = read_glb(path)
    assert len(js.get("skins", [])) == 1
    sk = js["skins"][0]
    old = [js["nodes"][j]["name"].replace(PREFIX, "") for j in sk["joints"]]
    assert sorted(old) == sorted(rig.names), "exported joints differ from the rig"
    remap = np.array([rig.index[n] for n in old])
    mesh_nodes = [i for i, n in enumerate(js["nodes"]) if "mesh" in n]
    assert len(mesh_nodes) == 1
    mn = js["nodes"][mesh_nodes[0]]
    prim = js["meshes"][mn["mesh"]]["primitives"][0]
    Ja = prim["attributes"]["JOINTS_0"]
    Wa = prim["attributes"]["WEIGHTS_0"]
    J = read_acc(js, bn, Ja).astype(np.int64)
    W = read_acc(js, bn, Wa).astype(np.float64)
    assert js["accessors"][Wa]["componentType"] == 5126, "expected float weights"
    J = remap[J]
    W = W / W.sum(1, keepdims=True)
    if smooth_shoulders:
        # WP9: shoulder / deltoid / armpit / upper chest + back weights rebalanced (see
        # smooth_shoulder_weights); positions in glTF coordinates like heads_gl
        V = read_acc(js, bn, prim["attributes"]["POSITION"]).astype(np.float64)
        F = read_acc(js, bn, prim["indices"]).reshape(-1, 3).astype(np.int64)
        J, W = smooth_shoulder_weights(V, F, J, W, rig, heads_gl, **SHOULDER_SMOOTH)
    write_acc_inplace(js, bn, Ja, J)
    write_acc_inplace(js, bn, Wa, W)
    nb = len(rig.names)
    ibm = np.tile(np.eye(4), (nb, 1, 1))
    ibm[:, :3, 3] = -heads_gl
    write_acc_inplace(js, bn, sk["inverseBindMatrices"], ibm.transpose(0, 2, 1).reshape(nb, 16))  # column-major
    nodes = [{"name": "Mannequin", "mesh": mn["mesh"], "skin": 0}]
    kids = {j: [] for j in range(nb)}
    for j, p in enumerate(rig.parent):
        if p >= 0:
            kids[p].append(j + 1)
    for j, n in enumerate(rig.names):
        p = rig.parent[j]
        t = heads_gl[j] - (heads_gl[p] if p >= 0 else 0)
        node = {"name": n, "translation": [float(x) for x in np.round(t, 6)]}
        if kids[j]:
            node["children"] = kids[j]
        nodes.append(node)
    js["nodes"] = nodes
    js["skins"] = [{"name": "Armature", "joints": list(range(1, nb + 1)), "skeleton": 1,
                    "inverseBindMatrices": sk["inverseBindMatrices"]}]
    js["scenes"] = [{"name": "Scene", "nodes": [0, 1]}]
    js["scene"] = 0
    write_glb(path, js, bn)
    return J, W


def read_skinned(path):
    """Mesh data of a finalised body GLB, in glTF coordinates (what the viewer gets)."""
    js, bn = read_glb(path)
    mn = js["nodes"][0]
    mesh = js["meshes"][mn["mesh"]]
    prim = mesh["primitives"][0]
    at = prim["attributes"]
    V = read_acc(js, bn, at["POSITION"]).astype(np.float64)
    F = read_acc(js, bn, prim["indices"]).reshape(-1, 3).astype(np.int64)
    J = read_acc(js, bn, at["JOINTS_0"]).astype(np.int64)
    W = read_acc(js, bn, at["WEIGHTS_0"]).astype(np.float64)
    names = mesh["extras"]["targetNames"]
    T = {n: read_acc(js, bn, t["POSITION"]).astype(np.float64) for n, t in zip(names, prim["targets"])}
    sk = js["skins"][0]
    jn = [js["nodes"][j]["name"] for j in sk["joints"]]
    ibm = read_acc(js, bn, sk["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
    return {"V": V, "F": F, "J": J, "W": W, "targets": T, "joints": jn, "heads": -ibm[:, :3, 3]}


# =========================================================================== clips
def _pose_to_world(arm, rig):
    """Blender pose of the rig -> (world-aligned joint rotations, posed heads), glTF coords."""
    pbs = arm.pose.bones
    nb = len(rig.full)
    Rw = np.zeros((nb, 3, 3))
    P = np.zeros((nb, 3))
    for j, n in enumerate(rig.full):
        pb = pbs[n]
        M = np.array(pb.matrix)
        B = np.array(pb.bone.matrix_local)
        R = M[:3, :3] @ B[:3, :3].T
        Rw[j] = C_GL @ R @ C_GL.T
        P[j] = C_GL @ M[:3, 3]
    return Rw, P


def _locals(rig, Rw):
    L = np.zeros_like(Rw)
    for j, p in enumerate(rig.parent):
        L[j] = Rw[j] if p < 0 else Rw[p].T @ Rw[j]
    return L


def moveset_clips(arm, rig, heads_gl, log, build=None, walk=None):
    """idle / walk / run from Moveset Free (procedural, retargeted to the MPFB rig with Moveset's
    own Retarget class), sampled at 30 fps, in place. Returns {name: {"R": (F, nb, 3, 3) local
    rotations, "T": (F, 3) hips translation}} with the first frame repeated at the end."""
    import bpy
    import bl_ext.blender_org.moveset as MS
    from bl_ext.blender_org.moveset import core, retarget
    bpy.context.view_layer.objects.active = arm
    # MPFB's mixamo rig is not roll-symmetric (e.g. LeftHand -2.986 vs RightHand 3.120 rad), and
    # Moveset takes the palm axis from the hand bone's roll, so the right arm came out twisted 13 deg
    # against the left. Rolls only define bone axes (our export uses world-aligned frames), so the
    # right side gets the mirrored left rolls before baking.
    bpy.ops.object.mode_set(mode="EDIT")
    eb = arm.data.edit_bones
    for b in eb:
        if "Left" in b.name:
            eb[b.name.replace("Left", "Right")].roll = -b.roll
    bpy.ops.object.mode_set(mode="OBJECT")
    ch = MS.new_char(arm)
    lib = MS.library()
    MS.take_lib(ch, "run", lib["actions"]["run"]["params"])
    ch["build"].update(build or {})
    ch["states"]["normal"]["walk"].update(walk or {})
    ch = core.fill_char(ch)
    log("  moveset build: %s" % json.dumps(ch["build"]))
    log("  moveset walk: %s" % json.dumps(ch["states"]["normal"]["walk"]))
    rt = retarget.Retarget(arm)
    # Foot fix: Moveset's foot model has the ball ON the ground (core.BALL, 28 deg below the
    # ankle) and Retarget aims the foot bone at it; the MakeHuman toe joint (mixamo ToeBase head)
    # sits inside the foot, `-ank_lift` (~2.2 cm) above the sole. Unfixed, a planted foot came out
    # toes-down by 7 deg (sole 1.5 cm under the floor) and the toes went 2.5 cm under at toe-off.
    # The ball / toe targets are raised by that height (core units), so the pivot of the foot is
    # the toe joint at its real height above the ground.
    dy = -rt.ank_lift / rt.scale
    log("  foot fix: ball / toe targets raised %.1f cm" % (100 * dy * rt.scale))

    def fix_feet(F):
        F = dict(F)
        for s in "LR":
            for k in ("ball", "toe"):
                p = F[k + s]
                F[k + s] = (p[0], p[1] + dy, p[2])
        return F
    out = {}
    for name, mode in (("idle", "idle"), ("walk", "walk"), ("run", "run")):
        clip = core.sample_clip(ch, "normal", mode, None, FPS)
        assert clip["loop"]
        Rs, Ts = [], []
        for F in clip["frames"]:
            rt.pose(fix_feet(F), 0.0)                # travel 0: in place (no root travel)
            bpy.context.view_layer.update()
            Rw, P = _pose_to_world(arm, rig)
            L = _locals(rig, Rw)
            _, P2 = fk(rig.parent, heads_gl, L, P[0])
            err = np.abs(P2 - P).max()
            assert err < 2e-4, "FK of the converted pose differs from Blender by %.2e m" % err
            Rs.append(L)
            Ts.append(P[0])
        Rs.append(Rs[0])
        Ts.append(Ts[0])
        T = np.array(Ts)
        out[name] = {"R": np.array(Rs), "T": T, "source": "Moveset Free (%s, state 'normal')" % mode,
                     "momentLength": clip["length"]}
        log("  clip %-5s %3d frames (Moveset length %.3f s)  hips dx %.3f..%.3f dy %.3f..%.3f dz %.3f..%.3f m"
            % (name, len(Rs), clip["length"], *[f(T[:, k] - heads_gl[0][k]) for k in range(3) for f in (np.min, np.max)]))
    rt.rest()
    bpy.context.view_layer.update()
    return out


def fix_toes(rig, heads, body, clip, log, name):
    """Floor contact at push-off. Moveset bends the toes and pitches the foot for its own foot
    model; on the MakeHuman foot the toe tips and the ball sole still dipped up to 2.7 cm under
    the floor for a few frames. Per frame and side (female Basis mesh, bisection):
    1. extra dorsiflexion of ToeBase (about the foot's lateral axis) until the toe-dominant
       vertices are >= 2 mm above the floor (max 30 deg);
    2. if any foot vertex is still below the floor, the foot is pitched toes-up at the ankle
       (max 15 deg) until it is not. Only ToeBase / Foot rotations change."""
    par = rig.parent
    worst0 = worst1 = 0.0
    nfix = 0
    for side in ("Left", "Right"):
        jf, jt = rig.j(side + "Foot"), rig.j(side + "ToeBase")
        toe = np.nonzero((body["J"][:, 0] == jt) & (body["W"][:, 0] > 0.5))[0]
        foot = np.nonzero((np.isin(body["J"], [jf, jt]) * body["W"]).sum(1) > 0.25)[0]
        toe_a = np.zeros(len(clip["R"]))
        for f in range(len(clip["R"])):
            T = clip["T"][f]

            def low(L, sel):
                Rw, P = fk(par, heads, L, T)
                return skin(body["V"][sel], body["J"][sel], body["W"][sel], heads, Rw, P)[:, 1].min()
            L0 = clip["R"][f]
            y0 = low(L0, foot)
            worst0 = min(worst0, y0)
            if y0 >= -0.003:          # flat stance: a few mm of sole compression is fine
                continue
            Rw, _ = fk(par, heads, L0, T)
            ax = Rw[jf] @ np.array([1.0, 0, 0])

            def bent(L, j, a):
                L = L.copy()
                rotate_world(par, heads, L, T, j, rot(ax, -a))
                return L

            def solve(L, j, sel, amax, target):
                if low(L, sel) >= target:
                    return L, 0.0
                lo, hi = 0.0, amax
                for _ in range(18):
                    mid = 0.5 * (lo + hi)
                    if low(bent(L, j, mid), sel) >= target:
                        hi = mid
                    else:
                        lo = mid
                return bent(L, j, hi), hi
            L1, a1 = solve(L0, jt, toe, math.radians(30), 0.002)
            L2, a2 = solve(L1, jf, foot, math.radians(15), 0.0)
            if low(L2, foot) < low(L1, foot):     # dip behind the ankle (heel): pitching does not help
                L2, a2 = L1, 0.0
            clip["R"][f] = L2
            toe_a[f] = a1
            y1 = low(L2, foot)
            worst1 = min(worst1, y1)
            nfix += 1
            log("    %s %s f%d lowest %.1f -> %.1f cm (toes +%.0f, foot +%.0f deg)"
                % (name, side, f, 100 * y0, 100 * y1, math.degrees(a1), math.degrees(a2)))
        # the foot leaves the ground right after push-off: release the extra toe bend over one more
        # frame instead of snapping back (loop: last frame = first frame)
        n = len(clip["R"]) - 1
        for f in range(n):
            if toe_a[f] > 0 and toe_a[(f + 1) % n] == 0:
                g = (f + 1) % n
                Rw, _ = fk(par, heads, clip["R"][g], clip["T"][g])
                rotate_world(par, heads, clip["R"][g], clip["T"][g], jt, rot(Rw[jf] @ np.array([1.0, 0, 0]), -0.5 * toe_a[f]))
                if g == 0:
                    clip["R"][n] = clip["R"][0].copy()
    log("  foot contact fix %-5s %d foot-frames corrected, lowest foot point %.1f -> %.1f cm"
        % (name, nfix, 100 * worst0, 100 * worst1))


# =========================================================================== WP9: clip clean-up
MIR = np.diag([-1.0, 1.0, 1.0])          # glTF x (the body's left) mirrored


def log_rot(R):
    """Rotation matrix -> rotation vector (axis * angle)."""
    c = max(-1.0, min(1.0, (np.trace(R) - 1) / 2))
    a = math.acos(c)
    if a < 1e-9:
        return np.zeros(3)
    v = np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1]])
    if math.sin(a) < 1e-6:                     # ~180 deg
        w, V = np.linalg.eigh((R + R.T) / 2)
        return V[:, -1] * a
    return v / (2 * math.sin(a)) * a


def exp_rot(v):
    a = np.linalg.norm(v)
    return np.eye(3) if a < 1e-12 else rot(v / a, a)


def avg_rot(A, B):
    """Midpoint (geodesic) of two rotations."""
    return A @ exp_rot(0.5 * log_rot(A.T @ B))


def lr_pairs(rig):
    return [(rig.j(n), rig.j("Right" + n[4:])) for n in rig.names if n.startswith("Left")]


def arm_chain(rig, side):
    return [rig.j(n) for n in rig.names if n.startswith(side + "Shoulder") or n.startswith(side + "Arm")
            or n.startswith(side + "ForeArm") or n.startswith(side + "Hand")]


def symmetrize(rig, clip, shift, only=None, copy=False):
    """Exact left/right mirror symmetry of a clip in the world-aligned frames, where the mirror of
    a local rotation R is MIR R MIR (frames are mirror images of each other at rest; the rest
    skeleton is symmetric). Loops: right(t) = mirror(left(t + shift)) for every Left/Right pair
    (shift = half a cycle for walk / run, 0 for idle). The left side is first made the average of
    itself and the shifted mirrored right (copy=False), so neither side dominates; centre bones
    (and the hips translation, x mirrored) become the average of C(t) and mirror(C(t + shift)), which is
    exactly symmetric when 2 shift is a whole cycle. `only`: restrict to these left joints (centre
    bones untouched)."""
    R, T = clip["R"], clip["T"]
    P = len(R) - 1                               # loop: frame P == frame 0
    pairs = [(l, r) for l, r in lr_pairs(rig) if only is None or l in only]
    R2 = R.copy()
    for l, r in pairs:
        for f in range(P):
            Lf = R[f, l] if copy else avg_rot(R[f, l], MIR @ R[(f - shift) % P, r] @ MIR)
            R2[f, l] = Lf
        for f in range(P):
            R2[(f - shift) % P, r] = MIR @ R2[f, l] @ MIR
    T2 = T.copy()
    if only is None:
        sides = {j for p in lr_pairs(rig) for j in p}
        for j in range(len(rig.names)):
            if j in sides:
                continue
            for f in range(P):
                R2[f, j] = avg_rot(R[f, j], MIR @ R[(f + shift) % P, j] @ MIR)
        for f in range(P):
            T2[f] = 0.5 * (T[f] + MIR @ T[(f + shift) % P])
    R2[P], T2[P] = R2[0], T2[0]
    clip["R"], clip["T"] = R2, T2


def symmetry_error(rig, clip, shift, only=None):
    """Max angle (deg) between right(t) and mirror(left(t + shift)) over pairs / frames."""
    R = clip["R"]
    P = len(R) - 1
    e = 0.0
    for l, r in lr_pairs(rig):
        if only is not None and l not in only:
            continue
        for f in range(P):
            e = max(e, rot_angle(MIR @ R[(f + shift) % P, l] @ MIR, R[f, r]))
    return e


def neutral_hands(rig, clip, heads=None, close=0.0, flex=(0.0, 0.0, 0.0)):
    """Pack finger curl and wrist bend removed: Hand local rotation = identity (wrist straight in
    line with the forearm) and the fingers get one FIXED relaxed shape built from the rest hand:
    index / ring / pinky closed by `close` x their rest spread towards the middle finger (the HM08
    rest hand is splayed), and joints 1/2/3 flexed by `flex` degrees about the middle finger's
    rest curl axis. Thumb as at rest. Built for the left hand; the right hand is its exact mirror
    (MIR R MIR), so both hands always match."""
    nb = len(rig.names)
    Lf = {}
    if heads is not None:
        Hh = lambda n: heads[rig.j(n)]  # noqa: E731
        dm = Hh("LeftHandMiddle2") - Hh("LeftHandMiddle1")
        c = np.cross(dm, Hh("LeftHandMiddle3") - Hh("LeftHandMiddle2"))
        c /= np.linalg.norm(c)
        for f in ("Index", "Middle", "Ring", "Pinky"):
            d = Hh("LeftHand%s2" % f) - Hh("LeftHand%s1" % f)
            A = np.eye(3)
            if f != "Middle":
                ax = np.cross(d, dm)
                ang = math.atan2(np.linalg.norm(ax), np.dot(d, dm))
                A = rot(ax / np.linalg.norm(ax), close * ang)
            for k in (1, 2, 3):
                Lf["LeftHand%s%d" % (f, k)] = rot(c, math.radians(flex[k - 1])) @ (A if k == 1 else np.eye(3))
    for j in range(nb):
        n = rig.names[j]
        if n.startswith("LeftHand"):
            clip["R"][:, j] = Lf.get(n, np.eye(3))
        elif n.startswith("RightHand"):
            clip["R"][:, j] = MIR @ Lf.get("Left" + n[5:], np.eye(3)) @ MIR


def forearm_twist(rig, heads, clip, deg, hand_share=0.5):
    """Supination of the LEFT forearm by `deg` about its own axis (elbow -> wrist), split between the
    ForeArm joint (1 - hand_share) and the Hand joint (hand_share) so neither the elbow nor the
    wrist carries the whole twist under linear blend skinning. The mesh's rest hand is pronated
    (palm backwards when the arm hangs); ~70-80 deg turns the palm towards the thigh. Mirror to the
    right side with symmetrize(copy=True) afterwards."""
    par = rig.parent
    jf, jh = rig.j("LeftForeArm"), rig.j("LeftHand")
    for f in range(len(clip["R"])):
        L, T = clip["R"][f], clip["T"][f]
        _, P = fk(par, heads, L, T)
        ax = (P[jh] - P[jf]) / np.linalg.norm(P[jh] - P[jf])
        # left forearm hanging (axis ~ -y): supination turns the palm from backwards (-z) to
        # medial (-x), i.e. a positive rotation about +y = negative about the forearm axis
        rotate_world(par, heads, L, T, jf, rot(ax, -math.radians(deg) * (1 - hand_share)))
        _, P = fk(par, heads, L, T)
        rotate_world(par, heads, L, T, jh, rot(ax, -math.radians(deg) * hand_share))


def arm_external(rig, heads, clip, deg):
    """External rotation of the LEFT upper arm about its own axis (shoulder -> elbow) by `deg`: a
    bent forearm then points forward instead of across the body (run). Mirror afterwards."""
    par = rig.parent
    ja, jf = rig.j("LeftArm"), rig.j("LeftForeArm")
    for f in range(len(clip["R"])):
        L, T = clip["R"][f], clip["T"][f]
        _, P = fk(par, heads, L, T)
        ax = (P[jf] - P[ja]) / np.linalg.norm(P[jf] - P[ja])
        rotate_world(par, heads, L, T, ja, rot(ax, -math.radians(deg)))


def arms_out(rig, clip, deg):
    """Extra abduction of both upper arms (about the forward axis, in the shoulder frame), mirrored."""
    E = rot((0, 0, 1), math.radians(deg))
    la, ra = rig.j("LeftArm"), rig.j("RightArm")
    for f in range(len(clip["R"])):
        clip["R"][f, la] = E @ clip["R"][f, la]
        clip["R"][f, ra] = (MIR @ E @ MIR) @ clip["R"][f, ra]


def tame_swing(rig, clip, joints_left, k):
    """Scale each left joint's motion about its cycle-mean rotation by k (then mirror to the right
    with symmetrize): smaller arm swing across the chest in the run."""
    R = clip["R"]
    P = len(R) - 1
    for j in joints_left:
        mean = R[0, j]
        for _ in range(4):                       # Karcher mean
            mean = mean @ exp_rot(np.mean([log_rot(mean.T @ R[f, j]) for f in range(P)], 0))
        for f in range(len(R)):
            R[f, j] = mean @ exp_rot(k * log_rot(mean.T @ R[f, j]))


def clean_clips(rig, heads, clips, fix_toes_fn=None):
    """WP9 clip clean-up of the Moveset clips (idle / walk / run), in place, then the arm raise:
    1. neutral_hands: the pack's finger curl and wrist bend removed (fixed relaxed rest hand,
       identical mirrored on both sides);
    2. symmetrize: walk / run exactly mirror-symmetric with a half-cycle shift (all bones), idle
       arm chains mirror-symmetric (its weight shift in spine / legs kept);
    3. run: arm swing scaled down (less across the chest);
    4. forearm_twist: palms towards the thighs (twist split forearm / wrist), mirrored;
    5. arms_out: upper arms a little further out (hands clear of the thighs), mirrored;
    6. fix_toes_fn(name, clip) (floor contact), then walk / run re-mirrored from the left side;
    7. armRaise from a fully symmetrised copy of the idle."""
    cf = CLIP_FIX
    left_arm = arm_chain(rig, "Left")
    for n in ("idle", "walk", "run"):
        # Blender pose matrices carry a tiny scale / skew; make every rotation exactly orthonormal
        U, _, Vt = np.linalg.svd(clips[n]["R"])
        clips[n]["R"] = U @ Vt
    jn, jhd = rig.j("Neck"), rig.j("Head")
    for n in ("idle", "walk", "run"):
        # Moveset's retarget leaves the Neck pitched ~23 deg one way and the Head ~23 deg back (the
        # MakeHuman neck axis differs from Moveset's): the head ends up about right but the neck
        # mesh is S-bent into ridges. The net Neck * Head rotation is kept and split evenly.
        R = clips[n]["R"]
        for f in range(len(R)):
            half_rot = exp_rot(0.5 * log_rot(R[f, jn] @ R[f, jhd]))
            R[f, jn] = R[f, jhd] = half_rot
    for n in ("idle", "walk", "run"):
        c = clips[n]
        half = (len(c["R"]) - 1) // 2
        neutral_hands(rig, c, heads, cf["finger_close"], cf["finger_flex"])
        if n == "idle":
            symmetrize(rig, c, 0, only=left_arm)
        else:
            assert (len(c["R"]) - 1) % 2 == 0, "walk / run need an even number of frames per cycle"
            symmetrize(rig, c, half)
        if n == "run":
            tame_swing(rig, c, [rig.j("LeftArm"), rig.j("LeftForeArm")], cf["run_swing"])
            arm_external(rig, heads, c, cf["run_arm_external"])
        forearm_twist(rig, heads, c, cf["forearm_twist"], cf["twist_hand_share"])
        symmetrize(rig, c, 0 if n == "idle" else half, only=left_arm, copy=True)
        arms_out(rig, c, cf["run_arms_out"] if n == "run" else cf["arms_out"])
        if fix_toes_fn is not None and n != "idle":
            fix_toes_fn(n, c)
            symmetrize(rig, c, half, copy=True)
    base = {"R": clips["idle"]["R"].copy(), "T": clips["idle"]["T"].copy()}
    symmetrize(rig, base, 0)
    clips["armRaise"] = arm_raise_clip(rig, heads, base, **cf["raise"])
    err = {n: symmetry_error(rig, clips[n], 0 if n in ("idle", "armRaise") else (len(clips[n]["R"]) - 1) // 2,
                             only=left_arm if n == "idle" else None) for n in CLIPS}
    return err


def arm_raise_clip(rig, heads_gl, idle, top_deg=32.0, clav_deg=30.0, plane_deg=25.0, protract_deg=8.0,
                   spine_deg=4.0, dur=3.6):
    """WP9 arm raise with a shoulder rhythm. Both arms are elevated in the scapular plane (`plane_deg`
    forward of the frontal plane) from the idle hang to `top_deg` off vertical (a 'Y'); the shoulder
    girdle (LeftShoulder / RightShoulder, the clavicles) takes `clav_deg` of that, elevating (and
    protracting `protract_deg`) progressively more in the upper part of the lift; Spine1 + Spine2
    extend `spine_deg` in total. NO axial twist of the upper arm (no palm-forward rotation at the
    shoulder); hands / fingers stay as in the base clip. Base pose = the (cleaned, symmetric) idle,
    so the body keeps breathing. Timing: rest 0.3 s, lift to 1.8 s, hold to 2.4 s, lower to 3.4 s,
    with smootherstep easing (zero velocity and acceleration at both ends)."""
    par = rig.parent
    n = int(round(dur * FPS))
    LA, RA, LS, RS = (rig.j(x) for x in ("LeftArm", "RightArm", "LeftShoulder", "RightShoulder"))
    LF = rig.j("LeftForeArm")
    SP1, SP2 = rig.j("Spine1"), rig.j("Spine2")
    nI = len(idle["R"]) - 1
    ps = math.radians(plane_deg)
    k = np.array([-math.sin(ps), 0.0, math.cos(ps)])     # left arm: -y swings towards lateral-forward

    def ease(e0, e1, t):
        x = min(max((t - e0) / (e1 - e0), 0.0), 1.0)
        return x * x * x * (x * (6 * x - 15) + 10)
    Rs, Ts = [], []
    for i in range(n + 1):
        t = i / FPS
        L = idle["R"][i % nI].copy()
        T = idle["T"][i % nI].copy()
        u = ease(0.3, 1.8, t) * (1 - ease(2.4, 3.4, t))
        Rw, P = fk(par, heads_gl, L, T)
        hang = (P[LF] - P[LA]) / np.linalg.norm(P[LF] - P[LA])
        total = math.radians(180.0 - top_deg) - math.acos(max(-1.0, min(1.0, -hang[1])))
        # rhythm: the girdle joins in progressively (little in the first third of the lift)
        g = u ** 1.6
        phi = math.radians(clav_deg) * g
        EL = rot(k, total * u)                           # arm world rotation (girdle share included)
        CL = rot((0, 0, 1), phi) @ rot((0, 1, 0), -math.radians(protract_deg) * g)
        armL = EL @ Rw[LA]
        armR = (MIR @ EL @ MIR) @ Rw[RA]
        rotate_world(par, heads_gl, L, T, LS, CL)
        rotate_world(par, heads_gl, L, T, RS, MIR @ CL @ MIR)
        rotate_world(par, heads_gl, L, T, SP1, rot((1, 0, 0), -0.5 * math.radians(spine_deg) * u))
        rotate_world(par, heads_gl, L, T, SP2, rot((1, 0, 0), -0.5 * math.radians(spine_deg) * u))
        Rw2, _ = fk(par, heads_gl, L, T)
        L[LA] = Rw2[LS].T @ armL
        L[RA] = Rw2[RS].T @ armR
        Rs.append(L)
        Ts.append(T)
    return {"R": np.array(Rs), "T": np.array(Ts),
            "source": "authored (rig.arm_raise_clip, WP9 shoulder rhythm), base pose = idle"}


def smooth_shoulder_weights(V, F, J, W, rig, heads, radius=(0.07, 0.17), iters=30, n_keep=4,
                            bones=("Spine1", "Spine2", "{s}Shoulder", "{s}Arm")):
    """WP9: skin weights of the shoulder region (deltoid, armpit, upper chest / back) rebalanced
    between Spine1, Spine2, *Shoulder and *Arm by masked Laplacian smoothing, each vertex keeping
    the total weight it gives that bone set (so every other bone's weight is unchanged). Mask = 1
    within radius[0] of the Arm joint, 0 beyond radius[1] (smoothstep). Returns new J, W
    (top-n_keep, renormalised)."""
    nv, nb = len(V), len(rig.names)
    D = np.zeros((nv, nb))
    np.add.at(D, (np.repeat(np.arange(nv), J.shape[1]), J.ravel()), W.ravel())
    r = np.concatenate([F[:, 0], F[:, 1], F[:, 2], F[:, 1], F[:, 2], F[:, 0]])
    c = np.concatenate([F[:, 1], F[:, 2], F[:, 0], F[:, 0], F[:, 1], F[:, 2]])
    key = np.unique(r * nv + c)
    r, c = key // nv, key % nv
    deg = np.bincount(r, minlength=nv).astype(float)
    for side in ("Left", "Right"):
        B = [rig.j(x.format(s=side)) for x in bones]
        arm = heads[rig.j(side + "Arm")]
        d = np.linalg.norm(V - arm, axis=1)
        t = np.clip((d - radius[0]) / (radius[1] - radius[0]), 0, 1)
        mk = (1 - t * t * (3 - 2 * t)) * ((V[:, 0] * (1 if side == "Left" else -1)) > -0.02)
        S = D[:, B].sum(1)
        mk = mk * (S > 1e-6)
        X = D[:, B].copy()
        for _ in range(iters):
            avg = np.stack([np.bincount(r, weights=X[c, q], minlength=nv) for q in range(len(B))], 1) / deg[:, None]
            X = X + 0.5 * mk[:, None] * (avg - X)
            X *= (S / np.maximum(X.sum(1), 1e-12))[:, None]
        D[:, B] = X
    order = np.argsort(-D, axis=1)[:, :n_keep]
    W2 = np.take_along_axis(D, order, 1)
    W2 = W2 / W2.sum(1, keepdims=True)
    return order.astype(J.dtype), W2


def write_animations_glb(path, rig, heads_gl, clips, extras):
    """Skeleton-only GLB: the 52 joints (world-aligned frames, rest = `heads_gl`), one animation per
    clip: LINEAR rotation channels for every joint, a translation channel only on Hips."""
    nb = len(rig.names)
    js = {"asset": {"version": "2.0", "generator": "MyCloset blender/rig.py (WP6)", "extras": extras},
          "scene": 0, "scenes": [{"name": "Scene", "nodes": [0]}], "nodes": [], "accessors": [],
          "bufferViews": [], "buffers": [], "animations": []}
    kids = {j: [] for j in range(nb)}
    for j, p in enumerate(rig.parent):
        if p >= 0:
            kids[p].append(j)
    for j, n in enumerate(rig.names):
        p = rig.parent[j]
        node = {"name": n, "translation": [float(x) for x in np.round(heads_gl[j] - (heads_gl[p] if p >= 0 else 0), 6)]}
        if kids[j]:
            node["children"] = kids[j]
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
            acc["min"] = [float(arr.min())]
            acc["max"] = [float(arr.max())]
        js["accessors"].append(acc)
        return len(js["accessors"]) - 1
    for name in CLIPS:
        c = clips[name]
        F = len(c["R"])
        ti = add(np.arange(F) / FPS, "SCALAR", True)
        samplers, channels = [], []
        for j in range(nb):
            q = np.array([mat_to_quat(R) for R in c["R"][:, j]])
            for k in range(1, F):                       # no sign flips between keys
                if q[k] @ q[k - 1] < 0:
                    q[k] = -q[k]
            samplers.append({"input": ti, "output": add(q, "VEC4"), "interpolation": "LINEAR"})
            channels.append({"sampler": len(samplers) - 1, "target": {"node": j, "path": "rotation"}})
        samplers.append({"input": ti, "output": add(c["T"], "VEC3"), "interpolation": "LINEAR"})
        channels.append({"sampler": len(samplers) - 1, "target": {"node": 0, "path": "translation"}})
        js["animations"].append({"name": name, "samplers": samplers, "channels": channels})
    js["buffers"] = [{"byteLength": len(bn)}]
    write_glb(path, js, bn)


def read_animations(path):
    js, bn = read_glb(path)
    names = [n["name"] for n in js["nodes"]]
    out = {}
    for a in js["animations"]:
        R, T, times = {}, None, None
        for ch in a["channels"]:
            s = a["samplers"][ch["sampler"]]
            times = read_acc(js, bn, s["input"])[:, 0]
            val = read_acc(js, bn, s["output"]).astype(np.float64)
            if ch["target"]["path"] == "rotation":
                R[ch["target"]["node"]] = np.array([quat_to_mat(q) for q in val])
            else:
                T = val
        out[a["name"]] = {"times": times, "R": np.stack([R[j] for j in range(len(names))], 1), "T": T}
    return names, js, out


# =========================================================================== rendering (Blender)
class Review:
    """Workbench renders of numpy-posed meshes on a floor (separate scene, so the WP1 render
    setup is untouched). Each image = several copies of a body side by side; panels can be
    stitched horizontally."""

    def __init__(self, F, px=1000):
        import bpy
        self.bpy = bpy
        self.F = F
        sc = self.sc = bpy.data.scenes.new("WP6Review")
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
        w = bpy.data.worlds.new("WP6World")
        w.color = (0.30, 0.31, 0.34)
        sc.world = w
        sc.display.render_aa = "16"
        sc.render.resolution_y = px
        sc.render.resolution_percentage = 100
        sc.view_settings.view_transform = "Standard"
        sc.render.image_settings.file_format = "PNG"
        sc.render.image_settings.color_mode = "RGB"
        cd = bpy.data.cameras.new("WP6Cam")
        cd.type = "ORTHO"
        cd.sensor_fit = "HORIZONTAL"          # ortho_scale = horizontal extent, whatever the aspect
        self.cam = bpy.data.objects.new("WP6Cam", cd)
        sc.collection.objects.link(self.cam)
        sc.camera = self.cam
        fl = bpy.data.meshes.new("WP6Floor")
        fl.from_pydata([(-50, -50, 0), (50, -50, 0), (50, 50, 0), (-50, 50, 0)], [], [(0, 1, 2, 3)])
        self.floor = bpy.data.objects.new("WP6Floor", fl)
        self.floor.color = (0.55, 0.56, 0.58, 1)
        sc.collection.objects.link(self.floor)
        self.pool = []
        self.marks = []

    def _obj(self, i, nv):
        bpy = self.bpy
        while len(self.pool) <= i:
            me = bpy.data.meshes.new("WP6Body%d" % len(self.pool))
            me.from_pydata([(0, 0, 0)] * nv, [], [tuple(f) for f in self.F.tolist()])
            me.shade_smooth()
            o = bpy.data.objects.new("WP6Body%d" % len(self.pool), me)
            o.color = (0.80, 0.80, 0.78, 1)
            self.sc.collection.objects.link(o)
            self.pool.append(o)
        return self.pool[i]

    def render(self, bodies, path, yaws, px_w=None, pitch=6.0, gap=0.25, marks=None):
        """bodies: list of (N, 3) glTF positions; yaws: degrees per body (0 = front, -90 = left
        profile, +35 = front three-quarter from the body's left)."""
        bpy = self.bpy
        for o in self.pool:
            o.hide_render = True
        for m in self.marks:
            bpy.data.objects.remove(m, do_unlink=True)
        self.marks = []
        x = 0.0
        placed = []
        for i, (Vg, yaw) in enumerate(zip(bodies, yaws)):
            Vb = from_gl(Vg)
            a = math.radians(yaw)
            Rz = np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])
            Vr = Vb @ Rz.T
            lo, hi = Vr[:, 0].min(), Vr[:, 0].max()
            off = x - lo
            o = self._obj(i, len(Vb))
            o.data.vertices.foreach_set("co", (Vr + np.array([off, 0, 0])).ravel())
            o.data.update()
            o.hide_render = False
            placed.append((x, x + hi - lo, Vr[:, 2].max()))
            if marks is not None and marks[i] is not None:
                for p in marks[i]:
                    pb = (from_gl(p[None])[0] @ Rz.T) + np.array([off, 0, 0])
                    me = bpy.data.meshes.new("mk")
                    import bmesh
                    bm = bmesh.new()
                    bmesh.ops.create_uvsphere(bm, u_segments=12, v_segments=8, radius=0.016)
                    bm.to_mesh(me)
                    bm.free()
                    mo = bpy.data.objects.new("mk", me)
                    mo.location = tuple(pb)
                    mo.color = (0.9, 0.15, 0.1, 1)
                    mo.show_in_front = True
                    self.sc.collection.objects.link(mo)
                    self.marks.append(mo)
            x += hi - lo + gap
        width = x - gap
        height = max(p[2] for p in placed)
        px = self.sc.render.resolution_y
        aspect = max(0.5, (width + 0.3) / (height * 1.12 + 0.1))
        self.sc.render.resolution_x = px_w or int(px * aspect)
        H = height * 1.12 + 0.1
        cam = self.cam
        cam.data.ortho_scale = max(H * self.sc.render.resolution_x / px, width + 0.3)
        sh = cam.data.ortho_scale * px / self.sc.render.resolution_x
        p = math.radians(pitch)
        cam.rotation_euler = (math.pi / 2 - p, 0, 0)
        cz = sh / 2 - 0.08
        cam.location = (width / 2, -10 * math.cos(p), cz + 10 * math.sin(p))
        self.sc.render.filepath = path
        bpy.ops.render.render(write_still=True, scene=self.sc.name)
        for m in self.marks:
            m.hide_render = True


def close_up(R, Vg, center_gl, size, yaw, path, px=700, pitch=8.0):
    """WP9: zoomed review panel of one posed body (glTF positions Vg) seen from `yaw` degrees
    (0 = front, 90 = from the body's left, 180 = back), framing a `size` m square around
    `center_gl`. Uses the Review scene (Workbench studio light + shadows, same look as the clip
    sheets)."""
    bpy = R.bpy
    for o in R.pool:
        o.hide_render = True
    Vb = from_gl(Vg)
    c = from_gl(np.asarray(center_gl)[None])[0]
    a = math.radians(yaw)
    # body rotated by -yaw about the vertical axis through the region centre, camera looks along +y
    Rz = np.array([[math.cos(-a), -math.sin(-a), 0], [math.sin(-a), math.cos(-a), 0], [0, 0, 1]])
    Vr = (Vb - [c[0], c[1], 0]) @ Rz.T
    o = R._obj(0, len(Vb))
    o.data.vertices.foreach_set("co", Vr.ravel())
    o.data.update()
    o.hide_render = False
    R.floor.hide_render = True
    sc = R.sc
    sc.render.resolution_x = sc.render.resolution_y = px
    R.cam.data.ortho_scale = size
    p = math.radians(pitch)
    R.cam.rotation_euler = (math.pi / 2 - p, 0, 0)
    R.cam.location = (0, -5 * math.cos(p), c[2] + 5 * math.sin(p))
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True, scene=sc.name)
    R.floor.hide_render = False


def stitch(paths, out, gap_px=6):
    import bpy
    tiles = []
    for p in paths:
        img = bpy.data.images.load(p, check_existing=False)
        w, h = img.size
        tiles.append(np.array(img.pixels[:]).reshape(h, w, 4))
        bpy.data.images.remove(img)
    H = max(t.shape[0] for t in tiles)
    row = []
    for i, t in enumerate(tiles):
        if t.shape[0] < H:
            t = np.concatenate([np.ones((H - t.shape[0], t.shape[1], 4)) * t[0:1, 0:1], t], 0)
        row.append(t)
        if i < len(tiles) - 1:
            row.append(np.ones((H, gap_px, 4)) * np.array([0.12, 0.12, 0.13, 1]))
    big = np.concatenate(row, 1)
    im = bpy.data.images.new("stitch", big.shape[1], big.shape[0], alpha=False)
    im.pixels.foreach_set(big.ravel().astype(np.float32))
    im.filepath_raw = out
    im.file_format = "PNG"
    im.save()
    bpy.data.images.remove(im)
    for p in paths:
        if p != out and os.path.exists(p):
            os.remove(p)


# =========================================================================== WP6 review renders
POSE_CASES = ("basis", "legLength_max", "legLength_min", "all-max", "all-min")


def case_weights(case, key_names):
    if case == "basis":
        return {}
    if case in ("all-max", "all-min"):
        return {k: 1.0 for k in key_names if k.endswith(case[-4:].replace("-", "_"))}
    return {case: 1.0}


def morphed(body, w, deltas):
    """Morphed rest mesh and joint heads, exactly as the viewer must do it."""
    V = body["V"].copy()
    H = body["heads"].copy()
    for k, x in w.items():
        V += x * body["targets"][k]
        H += x * deltas[k]
    return V, H


def test_pose(rig, H):
    """Left hip flexed 30 deg + left knee bent 90 deg, right elbow bent 90 deg (forearm forward),
    left arm raised 115 deg out to the side (to ~20 deg off vertical)."""
    nb = len(rig.names)
    L = np.tile(np.eye(3), (nb, 1, 1))
    t = H[0].copy()
    par = rig.parent
    rotate_world(par, H, L, t, rig.j("LeftUpLeg"), rot((1, 0, 0), -math.radians(30)))
    rotate_world(par, H, L, t, rig.j("LeftLeg"), rot((1, 0, 0), math.radians(90)))
    v = H[rig.j("RightHand")] - H[rig.j("RightForeArm")]
    k = np.cross(v / np.linalg.norm(v), (0, 0, 1))
    rotate_world(par, H, L, t, rig.j("RightForeArm"), rot(k, math.radians(90)))
    rotate_world(par, H, L, t, rig.j("LeftArm"), rot((0, 0, 1), math.radians(115)))
    return L, t


def anim_heads_of(js):
    """Rest heads of the animations.glb skeleton (identity frames: summed translations)."""
    nodes = js["nodes"]
    H = np.zeros((len(nodes), 3))
    par = [-1] * len(nodes)
    for i, n in enumerate(nodes):
        for c in n.get("children", []):
            par[c] = i
    for i, n in enumerate(nodes):
        H[i] = np.array(n["translation"]) + (H[par[i]] if par[i] >= 0 else 0)
    return H


def anim_frame(clip, f, H, Ha):
    """Rotations as stored; hips translation applied as an offset from the animation skeleton's
    rest, scaled by this body's hips height / the animation skeleton's hips height."""
    s = H[0][1] / Ha[0][1]
    return clip["R"][f], H[0] + (clip["T"][f] - Ha[0]) * s


def hand_clearance(body, rig, V):
    """Smallest distance (m) from any hand / finger vertex to a thigh / hips / lower-spine vertex
    (dominant skin weight > 0.4), over both sides."""
    J, W = body["J"], body["W"]
    dom = J[:, 0]
    torso = np.nonzero(np.isin(dom, [rig.j(x) for x in ("Hips", "Spine", "Spine1")]) & (W[:, 0] > 0.4))[0]
    best = 1.0
    for s in ("Left", "Right"):
        hv = np.nonzero(np.isin(dom, [rig.j(x) for x in rig.names if x.startswith(s + "Hand")]) & (W[:, 0] > 0.4))[0]
        tv = np.concatenate([np.nonzero((dom == rig.j(s + "UpLeg")) & (W[:, 0] > 0.4))[0], torso])
        A, B = V[hv], V[tv]
        for i in range(0, len(A), 400):
            best = min(best, float(np.sqrt(((A[i:i + 400, None] - B[None]) ** 2).sum(2)).min()))
    return best


def wp9_review(sex, body, clips, allV, Ha, rig, R, docs, stats, log):
    """WP9 close-ups (Workbench, same light as the clip sheets) and metrics:
    <sex>-head-anim.png: head in idle (frame of largest head turn) and at the top of the arm raise,
    front / three-quarter / side; <sex>-shoulder-armRaise.png: top of the arm raise from the front,
    three-quarter front, back and side (row 1) and halfway up (row 2); <sex>-hands.png: both hands
    (front and from the outside) in idle, walk and at the top of the arm raise (one row each);
    hand-to-thigh clearance per clip into stats."""
    par = rig.parent
    H0 = body["heads"]
    jh = rig.j("Head")
    tmp = os.path.join(docs, "_wp9_%d.png")

    def posed(name, f):
        L, T = anim_frame(clips[name], f, H0, Ha)
        _, P = fk(par, H0, L, T)
        return allV[name][f], P

    def sheet(rows, out, gap=6):
        paths = []
        for r_i, row in enumerate(rows):
            ps = []
            for k, (V, ctr, size, yaw, px) in enumerate(row):
                p = tmp % (100 * r_i + k)
                close_up(R, V, ctr, size, yaw, p, px=px)
                ps.append(p)
            rp = tmp % (900 + r_i)
            stitch(ps, rp, gap)
            paths.append(rp)
        import bpy
        tiles = []
        for p in paths:
            img = bpy.data.images.load(p, check_existing=False)
            w, h = img.size
            tiles.append(np.array(img.pixels[:]).reshape(h, w, 4))
            bpy.data.images.remove(img)
            os.remove(p)
        Wd = max(t.shape[1] for t in tiles)
        tiles = [np.concatenate([t, np.ones((t.shape[0], Wd - t.shape[1], 4)) * t[0:1, 0:1]], 1) for t in tiles]
        sep = np.ones((gap, Wd, 4)) * np.array([0.12, 0.12, 0.13, 1])
        big = tiles[-1]
        for t in tiles[-2::-1]:
            big = np.concatenate([big, sep, t], 0)            # first row on top (pixel rows from the bottom)
        im = bpy.data.images.new("wp9", big.shape[1], big.shape[0], alpha=False)
        im.pixels.foreach_set(big.ravel().astype(np.float32))
        im.filepath_raw = out
        im.file_format = "PNG"
        im.save()
        bpy.data.images.remove(im)
    # head turn in idle: frame whose Head world rotation differs most from rest
    idle = clips["idle"]
    turn = []
    for f in range(len(idle["times"])):
        L, T = anim_frame(idle, f, H0, Ha)
        Rw, _ = fk(par, H0, L, T)
        turn.append(rot_angle(np.eye(3), Rw[jh]))
    fi = int(np.argmax(turn))
    ftop = int(round(2.1 * FPS))
    fhalf = int(round(1.0 * FPS))
    hs = 0.34 * (H0[jh][1] / 1.5) ** 0.5
    rows = []
    # WP13: idle at the largest head turn, walk (mid stride) and the top of the arm raise, 900 px
    for name, f in (("idle", fi), ("walk", 8), ("armRaise", ftop)):
        V, P = posed(name, f)
        ctr = P[jh] + [0, 0.07, 0]
        rows.append([(V, ctr, hs, yaw, 900) for yaw in (0, 35, 90)])
    sheet(rows, os.path.join(docs, "%s-head-anim.png" % sex))
    rows = []
    for f in (ftop, fhalf):
        V, P = posed("armRaise", f)
        ctr = 0.5 * (P[rig.j("LeftArm")] + P[rig.j("RightArm")]) + [0, -0.03, 0]
        rows.append([(V, ctr, 0.78, yaw, 650) for yaw in (0, 35, 180, 90)])
    sheet(rows, os.path.join(docs, "%s-shoulder-armRaise.png" % sex))
    rows = []
    for name, f in (("idle", fi), ("walk", 8), ("armRaise", ftop)):
        V, P = posed(name, f)
        row = []
        for s_, yaw in (("Right", 0), ("Left", 0), ("Right", -90), ("Left", 90)):
            row.append((V, P[rig.j(s_ + "HandMiddle1")], 0.22, yaw, 420))
        rows.append(row)
    sheet(rows, os.path.join(docs, "%s-hands.png" % sex))
    for name in CLIPS:
        Vs = allV[name]
        step = 6 if name == "idle" else 2
        cl = min(hand_clearance(body, rig, Vs[f]) for f in range(0, len(Vs), step))
        stats[name]["handClearanceCm"] = round(100 * cl, 2)
        log("  %s %-8s hand-to-thigh/hips clearance min %.1f cm" % (sex, name, 100 * cl))
    stats["headAnimFrames"] = {"idle": fi, "armRaise": ftop}


def review(sex, glb_path, anim_path, rig, deltas, key_names, docs, log):
    body = read_skinned(glb_path)
    assert body["joints"] == rig.names
    names, ajs, clips = read_animations(anim_path)
    assert names == rig.names
    Ha = anim_heads_of(ajs)
    par = rig.parent
    R = Review(body["F"])
    stats = {}
    V0, H0 = body["V"], body["heads"]
    allV = {}
    for name in CLIPS:
        c = clips[name]
        F = len(c["times"])
        ys, Vs = [], []
        for f in range(F):
            L, T = anim_frame(c, f, H0, Ha)
            Rw, P = fk(par, H0, L, T)
            V = skin(V0, body["J"], body["W"], H0, Rw, P)
            ys.append(V[:, 1].min())
            Vs.append(V)
        loop = name != "armRaise"
        idx = [int(round(i * (F - 1) / 6)) for i in range(6)] if loop else [int(round(i * (F - 1) / 5)) for i in range(6)]
        p = os.path.join(docs, "anim-%s-%s.png" % (name, sex))
        R.render([Vs[i] for i in idx], p, [35] * 6)
        ys = np.array(ys)
        stats[name] = {"frames": F, "soleMinCm": round(100 * ys.min(), 2), "soleMaxOfMinCm": round(100 * ys.max(), 2),
                       "sheetFrames": idx}
        log("  %s %-8s frames %3d  lowest point per frame: %.1f .. %.1f cm  sheet frames %s"
            % (sex, name, F, 100 * ys.min(), 100 * ys.max(), idx))
        allV[name] = Vs
    wp9_review(sex, body, clips, allV, Ha, rig, R, docs, stats, log)
    # joint-follow proofs
    for case in POSE_CASES:
        V, H = morphed(body, case_weights(case, key_names), deltas)
        L, t = test_pose(rig, H)
        Rw, P = fk(par, H, L, t)
        Vp = skin(V, body["J"], body["W"], H, Rw, P)
        a = os.path.join(docs, "_a.png")
        b = os.path.join(docs, "_b.png")
        R.render([Vp, Vp, Vp], a, [0, -90, 35])
        sel = [rig.j(n) for n in ("LeftUpLeg", "LeftLeg", "LeftFoot", "LeftArm", "LeftForeArm", "LeftHand",
                                  "RightArm", "RightForeArm", "RightHand")]
        R.sc.display.shading.show_xray = True
        R.sc.display.shading.xray_alpha = 0.35
        R.render([Vp, Vp], b, [0, -90], marks=[P[sel], P[sel]])
        R.sc.display.shading.show_xray = False
        stitch([a, b], os.path.join(docs, "rig-pose-%s-%s.png" % (sex, case)))
    # heavy body mid-stride (information for the viewer agent)
    c = clips["walk"]
    V, H = morphed(body, case_weights("all-max", key_names), deltas)
    best = None
    for f in range(len(c["times"]) - 1):
        L, T = anim_frame(c, f, H, Ha)
        Rw, P = fk(par, H, L, T)
        sep = abs(P[rig.j("LeftFoot")][2] - P[rig.j("RightFoot")][2])
        if best is None or sep > best[0]:
            best = (sep, f, L, T)
    _, f, L, T = best
    Rw, P = fk(par, H, L, T)
    Vp = skin(V, body["J"], body["W"], H, Rw, P)
    R.render([Vp, Vp, Vp], os.path.join(docs, "anim-walk-midstride-all-max-%s.png" % sex), [0, -90, 35])
    log("  %s heavy walk mid-stride: frame %d" % (sex, f))
    return stats
