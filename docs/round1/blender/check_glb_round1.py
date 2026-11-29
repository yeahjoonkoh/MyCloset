#!/usr/bin/env python3
"""Validate public/mannequin/mannequin.glb (+ manifest) against PLAN.md section 5.

Plain Python 3, no third-party packages. Parses the GLB container and its JSON chunk.
Exit code 0 = contract satisfied, 1 = violation(s) (listed), 2 = unreadable file.

  python3 blender/check_glb.py [path/to/mannequin.glb] [path/to/mannequin.json]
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
]
EXPECTED_SLIDERS = ["height", "shoulderWidth", "chest", "waist", "hips", "thigh",
                    "upperArm", "armLength", "legLength"]
VERT_MIN, VERT_MAX = 15000, 40000
MAX_BYTES = 6 * 1024 * 1024
TOL_CM = 1.5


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
    off = 12
    js, binchunk = None, None
    while off < len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            binchunk = chunk
        off += 8 + clen
    return js, binchunk, len(data)


def main():
    glb = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "public/mannequin/mannequin.glb")
    man = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(glb), "mannequin.json")
    errors = []

    def check(cond, msg):
        if not cond:
            errors.append(msg)
        return cond

    try:
        g, binchunk, size = read_glb(glb)
    except Exception as e:  # noqa: BLE001
        print("ERROR: cannot read %s: %s" % (glb, e))
        return 2

    print("file:", glb)
    print("size: %.2f MB (%d bytes)" % (size / 1e6, size))
    check(size < MAX_BYTES, "file size %d >= 6 MB" % size)
    check("KHR_draco_mesh_compression" not in g.get("extensionsUsed", []), "Draco compression is used")
    check("EXT_meshopt_compression" not in g.get("extensionsUsed", []), "meshopt compression is used")

    meshes = g.get("meshes", [])
    nodes = g.get("nodes", [])
    mesh_nodes = [n for n in nodes if "mesh" in n]
    print("nodes with a mesh:", [n.get("name") for n in mesh_nodes])
    check(len(mesh_nodes) == 1, "expected exactly one mesh node, found %d" % len(mesh_nodes))
    check(len(mesh_nodes) >= 1 and mesh_nodes[0].get("name") == "Mannequin", "mesh node is not named 'Mannequin'")
    if not mesh_nodes:
        print("\n".join("FAIL: " + e for e in errors))
        return 1
    node = mesh_nodes[0]
    for k in ("rotation", "scale", "translation"):
        if k in node:
            print("node %s: %s" % (k, node[k]))
    mesh = meshes[node["mesh"]]
    prims = mesh["primitives"]
    check(len(prims) == 1, "expected one primitive, found %d" % len(prims))
    prim = prims[0]
    acc = g["accessors"]
    check(prim.get("mode", 4) == 4, "primitive mode is not TRIANGLES")

    pos = acc[prim["attributes"]["POSITION"]]
    nverts = pos["count"]
    ntris = acc[prim["indices"]]["count"] // 3 if "indices" in prim else nverts // 3
    print("vertices: %d  triangles: %d" % (nverts, ntris))
    check(VERT_MIN <= nverts <= VERT_MAX, "vertex count %d outside %d-%d" % (nverts, VERT_MIN, VERT_MAX))
    check("NORMAL" in prim["attributes"], "no NORMAL attribute")
    lo, hi = pos.get("min"), pos.get("max")
    if lo and hi:
        print("bbox min (m): [%.4f, %.4f, %.4f]" % tuple(lo))
        print("bbox max (m): [%.4f, %.4f, %.4f]" % tuple(hi))
        print("height (y extent): %.2f cm" % (100 * (hi[1] - lo[1])))
        check(abs(lo[1]) < 0.002, "feet are not on y = 0 (min y = %.4f)" % lo[1])
        check(abs(0.5 * (lo[0] + hi[0])) < 0.01, "not centred in x")

    names = mesh.get("extras", {}).get("targetNames")
    targets = prim.get("targets", [])
    print("morph targets: %d" % len(targets))
    print("extras.targetNames:")
    for i, n in enumerate(names or []):
        t = targets[i] if i < len(targets) else {}
        tp = acc[t["POSITION"]] if "POSITION" in t else None
        sparse = (" sparse(%d)" % tp["sparse"]["count"]) if tp and "sparse" in tp else ""
        print("  %2d %-18s POSITION%s NORMAL%s" % (i, n, sparse, "" if "NORMAL" in t else " MISSING"))
    check(names is not None, "mesh.extras.targetNames missing")
    check(names == EXPECTED_TARGETS, "morph target names/order differ from contract")
    check(len(targets) == len(EXPECTED_TARGETS), "expected 16 morph targets, found %d" % len(targets))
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
        print("baseColorFactor (linear):", [round(c, 4) for c in bc], "expected", [round(c, 4) for c in exp])
        print("roughness:", pbr.get("roughnessFactor", 1.0), "metallic:", pbr.get("metallicFactor", 1.0))
        check(all(abs(a - b) < 0.005 for a, b in zip(bc[:3], exp)), "base colour is not #D9D9D6")
        check(abs(pbr.get("roughnessFactor", 1.0) - 0.75) < 1e-3, "roughness != 0.75")
        check(abs(pbr.get("metallicFactor", 1.0)) < 1e-6, "metallic != 0")

    if os.path.exists(man):
        with open(man) as f:
            m = json.load(f)
        ids = [s["id"] for s in m.get("sliders", [])]
        print("manifest sliders:", ids)
        check(ids == EXPECTED_SLIDERS, "manifest slider ids/order differ from contract")
        check(m.get("baseHeightCm") == 170 and m.get("model") == "mannequin.glb", "manifest header wrong")
        print("calibration (cm):            min  measured |  default measured |   max  measured")
        for s in m.get("sliders", []):
            c = s.get("calibration")
            if s["id"] != "height":
                check(s.get("kind") == "morph" and s.get("morphMin") == s["id"] + "_min"
                      and s.get("morphMax") == s["id"] + "_max", "slider %s morph names wrong" % s["id"])
            else:
                check(s.get("kind") == "scale", "height slider must be kind 'scale'")
            if not check(c is not None, "slider %s has no calibration" % s["id"]):
                continue
            row = []
            for key, ref in (("measuredMin", "min"), ("measuredDefault", "default"), ("measuredMax", "max")):
                v = c.get(key)
                ok = v is not None and abs(v - s[ref]) <= TOL_CM
                check(ok, "%s %s = %s, target %s" % (s["id"], key, v, s[ref]))
                row.append("%6.1f %8.2f%s" % (s[ref], v if v is not None else float("nan"), "" if ok else "!"))
            print("  %-14s %s" % (s["id"], " | ".join(row)))
        check("landmarks" in m, "manifest has no landmarks")
    else:
        errors.append("manifest %s not found" % man)

    if errors:
        print("\nFAIL (%d):" % len(errors))
        for e in errors:
            print("  -", e)
        return 1
    print("\nPASS: GLB and manifest satisfy PLAN.md section 5")
    return 0


if __name__ == "__main__":
    sys.exit(main())
