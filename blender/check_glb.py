#!/usr/bin/env python3
"""Validate public/mannequin/{female,male}.glb + bodies.json against PLAN.md section 5 (round 2), plus the
round-3 WP6 skin / skeleton (bodies.json skeleton, world-aligned joints) and animations.glb.

Plain Python 3, no third-party packages. Parses each GLB container, its JSON chunk and the
POSITION accessor of the base mesh. Exit code 0 = contract satisfied, 1 = violation(s) (listed),
2 = unreadable file.

  python3 blender/check_glb.py [public/mannequin]
"""
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

EXPECTED_TARGETS = [
    "shoulderWidth_min", "shoulderWidth_max", "chest_min", "chest_max",
    "waist_min", "waist_max", "hips_min", "hips_max", "thigh_min", "thigh_max",
    "upperArm_min", "upperArm_max", "armLength_min", "armLength_max",
    "legLength_min", "legLength_max",
    "headWidth_min", "headWidth_max",      # round 3 / WP8: morphs 16, 17
]
EXPECTED_SLIDERS = ["height", "shoulderWidth", "chest", "waist", "hips", "thigh",
                    "upperArm", "armLength", "legLength", "headWidth"]
# Round 5 / WP12: the female body has a breast slider (last) and keys breast_min / breast_max (18, 19)
TARGETS_OF = {"female": EXPECTED_TARGETS + ["breast_min", "breast_max"], "male": EXPECTED_TARGETS}
SLIDERS_OF = {"female": EXPECTED_SLIDERS + ["breast"], "male": EXPECTED_SLIDERS}
RANGES = {  # PLAN.md section 4: min, basis, max (cm)
    "female": {"height": (145, 163, 190), "shoulderWidth": (38, 45, 56), "chest": (74, 95, 135),
               "waist": (58, 86, 135), "hips": (80, 102, 140), "thigh": (44, 61, 85),
               "upperArm": (21, 30, 45), "armLength": (45, 55, 66), "legLength": (62, 77, 95)},
    "male": {"height": (155, 176, 205), "shoulderWidth": (42, 51, 64), "chest": (82, 106, 145),
             "waist": (66, 94, 145), "hips": (82, 103, 140), "thigh": (46, 62, 85),
             "upperArm": (24, 36, 50), "armLength": (49, 60, 72), "legLength": (68, 84, 102)},
}
RANGES["female"]["headWidth"] = (13.0, 14.8, 16.5)   # WP8: ANSUR headbreadth, PLAN.md section 12
RANGES["male"]["headWidth"] = (13.5, 15.4, 17.5)
RANGES["female"]["breast"] = (8.0, 15.3, 28.0)   # WP12, PLAN.md section 14
RANGES["female"]["chest"] = (74, 95, 125)        # WP12: female chest max lowered 135 -> 125 (PLAN.md section 14)
TOL_OVERRIDE = {"headWidth": (0.1, 0.2)}         # WP8 calibration tolerances (basis, keys)
VERT_MIN, VERT_MAX = 12000, 20000
MAX_BYTES = 8 * 1024 * 1024
TOL_BASIS, TOL_KEY = 1.0, 1.5


def srgb_to_linear(c):
    c /= 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def read_glb(path):
    with open(path, "rb") as f:
        data = f.read()
    magic, version, length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError("not a glTF 2.0 binary")
    if length != len(data):
        raise ValueError("header length %d != file size %d" % (length, len(data)))
    off, js, binchunk = 12, None, None
    while off < len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            binchunk = chunk
        off += 8 + clen
    return js, binchunk, len(data)


def read_vec3(g, binchunk, acc_index):
    """Dense float VEC3 accessor -> list of (x, y, z)."""
    acc = g["accessors"][acc_index]
    assert acc["componentType"] == 5126 and acc["type"] == "VEC3" and "sparse" not in acc
    view = g["bufferViews"][acc["bufferView"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", 12)
    return [struct.unpack_from("<3f", binchunk, start + i * stride) for i in range(acc["count"])]


def check_glb(path, sex, body, errors):
    def check(cond, msg):
        if not cond:
            errors.append("%s: %s" % (sex, msg))
        return cond

    try:
        g, binchunk, size = read_glb(path)
    except Exception as e:  # noqa: BLE001
        print("ERROR: cannot read %s: %s" % (path, e))
        return None
    print("== %s (%s)" % (path, sex))
    print("size: %.2f MB (%d bytes)" % (size / 1e6, size))
    check(size < MAX_BYTES, "file size %d >= 8 MB" % size)
    used = g.get("extensionsUsed", [])
    check("KHR_draco_mesh_compression" not in used and "EXT_meshopt_compression" not in used,
          "compressed mesh extensions are used")
    nodes = g.get("nodes", [])
    mesh_nodes = [n for n in nodes if "mesh" in n]
    print("nodes with a mesh:", [n.get("name") for n in mesh_nodes], " all nodes:", len(nodes))
    check(len(mesh_nodes) == 1, "expected exactly one mesh node, found %d" % len(mesh_nodes))
    check(bool(mesh_nodes) and mesh_nodes[0].get("name") == "Mannequin", "mesh node is not named 'Mannequin'")
    check(len(g.get("meshes", [])) == 1, "expected one mesh")
    check(len(g.get("skins", [])) == 1 and not g.get("animations"), "expected exactly one skin and no animations")
    if not mesh_nodes:
        return None
    node = mesh_nodes[0]
    check(all(k not in node for k in ("rotation", "scale", "translation", "matrix")),
          "mesh node has a transform (expected identity)")
    check(node.get("skin") == 0, "mesh node is not skinned (skin 0)")
    mesh = g["meshes"][node["mesh"]]
    prims = mesh["primitives"]
    check(len(prims) == 1, "expected one primitive, found %d" % len(prims))
    prim = prims[0]
    acc = g["accessors"]
    check(prim.get("mode", 4) == 4, "primitive mode is not TRIANGLES")
    pos = acc[prim["attributes"]["POSITION"]]
    nverts = pos["count"]
    ntris = acc[prim["indices"]]["count"] // 3 if "indices" in prim else nverts // 3
    print("vertices: %d  triangles: %d  attributes: %s" % (nverts, ntris, sorted(prim["attributes"])))
    check(VERT_MIN <= nverts <= VERT_MAX, "vertex count %d outside %d-%d" % (nverts, VERT_MIN, VERT_MAX))
    check("NORMAL" in prim["attributes"], "no NORMAL attribute")
    lo, hi = pos.get("min"), pos.get("max")
    height_cm = None
    if lo and hi:
        print("bbox min (m): [%.4f, %.4f, %.4f]" % tuple(lo))
        print("bbox max (m): [%.4f, %.4f, %.4f]" % tuple(hi))
        height_cm = 100 * (hi[1] - lo[1])
        print("height (y extent): %.2f cm" % height_cm)
        check(abs(lo[1]) < 0.001, "soles are not on y = 0 (min y = %.4f)" % lo[1])
        check(abs(0.5 * (lo[0] + hi[0])) < 0.005, "not centred in x")
        check(abs(0.5 * (lo[2] + hi[2])) < 0.2, "origin is not between the feet in z")
        check(0.3 < hi[1] - lo[1] < 2.5 and hi[1] - lo[1] > hi[0] - lo[0], "not Y-up / not metres")
    # facing +Z: the toes (lowest 3 cm) reach further towards +Z than the heels go towards -Z
    P = read_vec3(g, binchunk, prim["attributes"]["POSITION"])
    feet = [p for p in P if p[1] < 0.03]
    if feet:
        zs = [p[2] for p in feet]
        check(max(zs) > -min(zs), "body does not face +Z (toes not towards +Z)")
    # left/right symmetry of the Basis (mirror every vertex, nearest neighbour by hashing)
    grid = {}
    for p in P:
        grid.setdefault((round(p[0], 3), round(p[1], 3), round(p[2], 3)), True)
    miss = sum(1 for p in P[::7] if not any(
        (round(-p[0] + dx, 3), round(p[1], 3), round(p[2], 3)) in grid for dx in (0, 0.001, -0.001)))
    print("mirror check: %d of %d sampled vertices without a mirror partner (1 mm grid)" % (miss, len(P[::7])))
    check(miss <= 0.01 * len(P[::7]), "Basis is not left/right symmetric")

    names = mesh.get("extras", {}).get("targetNames")
    targets = prim.get("targets", [])
    print("morph targets: %d" % len(targets))
    for i, n in enumerate(names or []):
        t = targets[i] if i < len(targets) else {}
        tp = acc[t["POSITION"]] if "POSITION" in t else None
        sparse = (" sparse(%d)" % tp["sparse"]["count"]) if tp and "sparse" in tp else ""
        print("  %2d %-18s POSITION%s NORMAL%s" % (i, n, sparse, "" if "NORMAL" in t else " MISSING"))
    check(names == TARGETS_OF[sex], "morph target names/order differ from contract")
    check(len(targets) == len(TARGETS_OF[sex]), "expected %d morph targets, found %d" % (len(TARGETS_OF[sex]), len(targets)))
    check(all("POSITION" in t and "NORMAL" in t for t in targets), "a morph target lacks POSITION or NORMAL")
    w = mesh.get("weights")
    if w is not None:
        check(all(x == 0 for x in w), "default morph weights are not all zero")

    mats = g.get("materials", [])
    print("materials:", [m.get("name") for m in mats])
    check(len(mats) == 1 and mats[0].get("name") == "MannequinMat", "expected one material 'MannequinMat'")
    if mats:
        pbr = mats[0].get("pbrMetallicRoughness", {})
        bc = pbr.get("baseColorFactor", [1, 1, 1, 1])
        exp = [srgb_to_linear(c) for c in (0xD9, 0xD9, 0xD6)]
        check(all(abs(a - b) < 0.005 for a, b in zip(bc[:3], exp)), "base colour is not #D9D9D6")
        check(abs(pbr.get("roughnessFactor", 1.0) - 0.75) < 1e-3, "roughness != 0.75")
        check(abs(pbr.get("metallicFactor", 1.0)) < 1e-6, "metallic != 0")
        print("baseColorFactor (linear):", [round(c, 4) for c in bc], " roughness:",
              pbr.get("roughnessFactor"), " metallic:", pbr.get("metallicFactor"))
    check_skin(g, binchunk, prim, body, check, sex)
    if body is not None and height_cm is not None:
        check(abs(height_cm - body.get("baseStatureCm", 0)) < 0.2,
              "GLB height %.2f != baseStatureCm %s" % (height_cm, body.get("baseStatureCm")))
        check(body.get("vertexCount", nverts) == nverts, "vertexCount in bodies.json != GLB")
    return nverts


COMP = {5126: ("f", 4), 5121: ("B", 1), 5123: ("H", 2), 5125: ("I", 4)}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read_acc(g, binchunk, i):
    """Dense accessor -> list of tuples (no sparse)."""
    acc = g["accessors"][i]
    fmt, size = COMP[acc["componentType"]]
    n = NCOMP[acc["type"]]
    view = g["bufferViews"][acc["bufferView"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", size * n)
    return [struct.unpack_from("<%d%s" % (n, fmt), binchunk, start + k * stride) for k in range(acc["count"])]


def check_skin(g, binchunk, prim, body, check, sex):
    """Round 3 / WP6: skin, world-aligned joints, weights, joint list == bodies.json skeleton."""
    at = prim["attributes"]
    if not check("JOINTS_0" in at and "WEIGHTS_0" in at, "JOINTS_0 / WEIGHTS_0 missing"):
        return
    skin = g["skins"][0]
    nodes = g["nodes"]
    names = [nodes[j].get("name") for j in skin["joints"]]
    print("skin: %d joints (root %s), JOINTS_0 %s" % (len(names), names[0] if names else None,
                                                      COMP[g["accessors"][at["JOINTS_0"]]["componentType"]][0]))
    J = read_acc(g, binchunk, at["JOINTS_0"])
    W = read_acc(g, binchunk, at["WEIGHTS_0"])
    bad = sum(1 for w in W if abs(sum(w) - 1) > 2e-3)
    check(bad == 0, "%d vertices with weight sum != 1" % bad)
    check(max(max(j) for j in J) < len(names), "JOINTS_0 index out of range")
    used = {j for jj, ww in zip(J, W) for j, w in zip(jj, ww) if w > 0}
    print("weights: sums ok for %d/%d vertices, %d joints carry weight" % (len(W) - bad, len(W), len(used)))
    parent = {}
    for i, n in enumerate(nodes):
        for c in n.get("children", []):
            parent[c] = i
    heads = {}
    for j in skin["joints"]:            # world-aligned frames: identity rotation/scale, head = sum of translations
        n = nodes[j]
        check("rotation" not in n and "scale" not in n and "matrix" not in n,
              "joint %s has a rest rotation/scale (expected identity)" % n.get("name"))
        t = n.get("translation", [0, 0, 0])
        p = parent.get(j)
        heads[j] = [a + b for a, b in zip(t, heads[p] if p is not None and p in heads else [0, 0, 0])]
    ibm = read_acc(g, binchunk, skin["inverseBindMatrices"])
    err = 0.0
    for k, j in enumerate(skin["joints"]):
        m = ibm[k]   # column-major: translation in m[12:15]
        rest = [m[0] - 1, m[5] - 1, m[10] - 1, m[1], m[2], m[4], m[6], m[8], m[9]]
        err = max(err, max(abs(x) for x in rest), max(abs(m[12 + a] + heads[j][a]) for a in range(3)))
    check(err < 1e-4, "inverse bind matrices are not translate(-head) (err %.2e)" % err)
    if body is None:
        return
    sk = body.get("skeleton")
    if not check(isinstance(sk, dict), "bodies.json skeleton missing"):
        return
    bones = sk.get("bones", [])
    check([b["name"] for b in bones] == names, "bodies.json skeleton.bones order/names differ from the GLB skin")
    jn = {nodes[j].get("name"): j for j in skin["joints"]}
    perr = max((max(abs(a - b) for a, b in zip(bn["head"], heads[jn[bn["name"]]])) for bn in bones if bn["name"] in jn),
               default=1)
    check(perr < 2e-5, "bodies.json heads differ from GLB joints (%.2e m)" % perr)
    for bn in bones:
        j = jn.get(bn["name"])
        p = parent.get(j)
        check((nodes[p]["name"] if p is not None and p in jn.values() else None) == bn["parent"],
              "parent of %s differs" % bn["name"])
    kd = sk.get("keyJointDeltas", {})
    check(list(kd) == TARGETS_OF[sex], "keyJointDeltas keys differ from the morph contract")
    check(all(len(v) == len(bones) and all(len(d) == 3 for d in v) for v in kd.values()),
          "keyJointDeltas: one [dx,dy,dz] per bone expected")
    print("skeleton: %d bones match bodies.json, joint heads err %.1e m, keyJointDeltas for %d keys"
          % (len(bones), perr, len(kd)))


CLIP_NAMES = ["idle", "walk", "run", "armRaise"]


def check_animations(path, bodies, errors):
    def check(cond, msg):
        if not cond:
            errors.append("animations.glb: %s" % msg)
        return cond
    g, binchunk, size = read_glb(path)
    print("== %s" % path)
    print("size: %.2f MB (%d bytes)" % (size / 1e6, size))
    check(size < 3 * 1024 * 1024, "file size >= 3 MB")
    nodes = g["nodes"]
    names = [n["name"] for n in nodes]
    for sex, b in bodies.items():
        check([x["name"] for x in b.get("skeleton", {}).get("bones", [])] == names,
              "joint names/order differ from bodies.json %s skeleton" % sex)
    check(all("rotation" not in n and "scale" not in n for n in nodes), "a joint has a rest rotation/scale")
    anims = g.get("animations", [])
    check([a["name"] for a in anims] == CLIP_NAMES, "clip names %s" % [a["name"] for a in anims])
    for a in anims:
        rot = {c["target"]["node"] for c in a["channels"] if c["target"]["path"] == "rotation"}
        tra = [c["target"]["node"] for c in a["channels"] if c["target"]["path"] == "translation"]
        check(rot == set(range(len(nodes))), "%s: rotation tracks missing" % a["name"])
        check(tra == [0] and names[0] == "Hips", "%s: translation must be on Hips only" % a["name"])
        check(len(a["channels"]) == len(nodes) + 1, "%s: unexpected channels" % a["name"])
        t = [x[0] for x in read_acc(g, binchunk, a["samplers"][0]["input"])]
        dt = [t[i + 1] - t[i] for i in range(len(t) - 1)]
        check(max(abs(d - 1 / 30) for d in dt) < 1e-5, "%s: not 30 fps" % a["name"])
        loop_err = 0.0
        for c in a["channels"]:
            v = read_acc(g, binchunk, a["samplers"][c["sampler"]]["output"])
            if c["target"]["path"] == "rotation":
                d = abs(sum(p * q for p, q in zip(v[0], v[-1])))
                loop_err = max(loop_err, 1 - d)
            else:
                loop_err = max(loop_err, max(abs(p - q) for p, q in zip(v[0], v[-1])))
        if a["name"] != "armRaise":
            check(loop_err < 1e-6, "%s: first and last key differ (not a seamless loop)" % a["name"])
        print("  %-8s %3d keys %.2f s, %d rotation + %d translation tracks, first==last: %s"
              % (a["name"], len(t), t[-1], len(rot), len(tra), loop_err < 1e-6))


def check_body(sex, body, errors):
    def check(cond, msg):
        if not cond:
            errors.append("%s (bodies.json): %s" % (sex, msg))
        return cond

    check(body.get("model") == "%s.glb" % sex, "model name wrong")
    check(isinstance(body.get("baseStatureCm"), (int, float)), "baseStatureCm missing")
    d = body.get("legStatureDeltaCm", {})
    check(isinstance(d.get("min"), (int, float)) and isinstance(d.get("max"), (int, float))
          and d["min"] < 0 < d["max"], "legStatureDeltaCm must have min < 0 < max")
    ids = [s["id"] for s in body.get("sliders", [])]
    check(ids == SLIDERS_OF[sex], "slider ids/order differ from contract: %s" % ids)
    # WP12: key effect matrix covers every key and every measurement of this body; solver / derived data
    E = body.get("build", {}).get("keyEffectCm", {})
    check(list(E) == TARGETS_OF[sex], "keyEffectCm rows differ from the morph list")
    check(all(set(row) == set(SLIDERS_OF[sex]) for row in E.values()), "keyEffectCm columns differ from the slider ids")
    if sex == "female":
        ign = body.get("solve", {}).get("ignoreEffects")
        check(isinstance(ign, dict) and ign.get("chest") == ["breast_min", "breast_max"]
              and sorted(ign.get("breast", [])) == sorted(k for k in TARGETS_OF[sex] if not k.startswith("breast_")),
              "solve.ignoreEffects missing / wrong: %s" % ign)
        der = body.get("derived", [])
        check(len(der) == 1 and der[0].get("id") == "bust" and der[0].get("of") == "chest", "derived bust read-out missing")
        kd = body.get("skeleton", {}).get("keyJointDeltas", {})
        jmax = max((abs(x) for k in ("breast_min", "breast_max") for d in kd.get(k, [[1]]) for x in d), default=1)
        check(jmax < 1e-6, "breast keys move joints (%.2e m)" % jmax)
        br = next((s_ for s_ in body.get("sliders", []) if s_["id"] == "breast"), {})
        check(br.get("panelAfter") == "chest", "breast slider panelAfter != chest")
    else:
        check("ignoreEffects" not in body.get("solve", {}) and "derived" not in body,
              "male body must not have solve.ignoreEffects / derived entries")
    check(isinstance(body.get("landmarks"), dict), "landmarks missing")
    print("bodies.json %s: baseStatureCm %s, legStatureDeltaCm %s" % (sex, body.get("baseStatureCm"), d))
    print("  calibration (cm)   min  measured |  basis measured |   max  measured")
    for s in body.get("sliders", []):
        sid = s["id"]
        lo, b, hi = RANGES[sex][sid]
        check((s.get("min"), s.get("default"), s.get("max")) == (lo, b, hi), "%s range differs from PLAN" % sid)
        check(s.get("unit") == "cm" and s.get("label"), "%s unit/label" % sid)
        c = s.get("calibration") or {}
        md = c.get("measuredDefault")
        check(md is not None and abs(md - b) <= TOL_BASIS, "%s basis measured %s, target %s" % (sid, md, b))
        if sid == "height":
            check(s.get("kind") == "scale", "height slider must be kind 'scale'")
            check(abs(body.get("baseStatureCm", 0) - b) <= TOL_BASIS, "baseStatureCm not at basis height")
            print("  %-14s %6s %8s | %6.1f %8.2f |" % (sid, "", "", b, md if md is not None else float("nan")))
            continue
        check(s.get("kind") == "morph" and s.get("morphMin") == sid + "_min"
              and s.get("morphMax") == sid + "_max", "slider %s morph names wrong" % sid)
        row = []
        for key, ref in (("measuredMin", lo), ("measuredDefault", b), ("measuredMax", hi)):
            v = c.get(key)
            tb, tk = TOL_OVERRIDE.get(sid, (TOL_BASIS, TOL_KEY))
            tol = tb if key == "measuredDefault" else tk
            ok = v is not None and abs(v - ref) <= tol
            check(ok, "%s %s = %s, target %s" % (sid, key, v, ref))
            row.append("%6.1f %8.2f%s" % (ref, v if v is not None else float("nan"), "" if ok else "!"))
        print("  %-14s %s" % (sid, " | ".join(row)))


def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "public/mannequin")
    errors = []
    bpath = os.path.join(outdir, "bodies.json")
    bodies = {}
    if os.path.exists(bpath):
        with open(bpath) as f:
            man = json.load(f)
        if man.get("version") != 2:
            errors.append("bodies.json version is not 2")
        bodies = man.get("bodies", {})
        if sorted(bodies) != ["female", "male"]:
            errors.append("bodies.json must contain exactly female and male")
    else:
        errors.append("bodies.json not found in %s" % outdir)
    for sex in ("female", "male"):
        path = os.path.join(outdir, "%s.glb" % sex)
        if not os.path.exists(path):
            errors.append("%s not found" % path)
            continue
        n = check_glb(path, sex, bodies.get(sex), errors)
        if n is None:
            return 2
        if sex in bodies:
            check_body(sex, bodies[sex], errors)
        print()
    apath = os.path.join(outdir, "animations.glb")
    if os.path.exists(apath):
        check_animations(apath, bodies, errors)
    else:
        errors.append("animations.glb not found")
    print()
    if errors:
        print("FAIL (%d):" % len(errors))
        for e in errors:
            print("  -", e)
        return 1
    print("PASS: female.glb, male.glb, animations.glb and bodies.json satisfy PLAN.md sections 5 and 12")
    return 0


if __name__ == "__main__":
    sys.exit(main())
