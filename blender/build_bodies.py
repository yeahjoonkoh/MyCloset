"""Build the MyCloset MakeHuman bodies (PLAN.md round 2, sections 4-6).

Run headless from the project root:
  /Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_bodies.py -- \
      --outdir public/mannequin --docs docs/review

Pipeline per sex (female, male), see blender/README.md for the details:
  1. MPFB2 (`HumanService.create_human`) builds the HM08 base mesh with macro targets for a
     25-year-old adult. MakeHuman targets are then evaluated in numpy on the *full* mesh
     (body + helpers + joint cubes; MPFB's own macro stack, the same .target.gz files).
  2. Basis: macro weight / muscle chosen by a small grid search, then a Newton solve on
     uniform scale + 8 measure-target weights until all 9 section-4 measurements hit the
     "basis" column.
  2b. Head (round 6, WP13): the Basis head breadth is calibrated (HeadOp, MakeHuman head-scale-horiz,
     x only), then SealOp seals the MakeHuman face for a sculpted mannequin head (eyes closed, lips
     sealed, nostril / ear-canal dimples). It is a fixed linear map applied to the Basis and to every
     key offset, so keys cannot reopen the features. Head-size keys scale the whole head uniformly.
  3. 16 keys. Each key is a minimum-norm mix of MakeHuman sculpted targets (measure-*,
     upper-arm fat, shoulder muscle, v-shape, torso scale, cup size, leg / arm length) and
     MakeHuman's macro weight/muscle shape masked to the key's body region and then diffused
     over the mesh (no band edges). Every component has a cap (1 = MakeHuman's own slider
     range); the mix is solved by a secant search on the key's own tape measurement, mirrored
     with the HM08 mirror table and re-floored (soles at z = 0).
  4. Helpers and joint cubes are deleted from the MPFB object (body = HM08 vertices 0..13379,
     kept in order), the shape keys are written, the GLB exported, bodies.json written and
     the review renders produced.
Blender coordinates: Z up, metres, the body faces -Y (glTF +Z), its left side is +X.
"""
import argparse
import gzip
import json
import os
import sys
import time

import bpy
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import measure as M  # noqa: E402
import rig as RG  # noqa: E402  (round 3 / WP6: skeleton, joint offsets, clips)

T0 = time.time()


def log(*a):
    print("[%6.1fs]" % (time.time() - T0), *a, flush=True)


# =========================================================================== contract
SLIDER_LABELS = [
    ("height", "Height"), ("shoulderWidth", "Shoulder width"), ("chest", "Chest"),
    ("waist", "Waist"), ("hips", "Hips"), ("thigh", "Thigh"), ("upperArm", "Upper arm"),
    ("armLength", "Arm length"), ("legLength", "Leg length"),
    ("headWidth", "Head size"),           # round 3 / WP8, appended last (round 6 / WP13: label "Head size")
]
RANGES = {  # PLAN.md section 4: min, basis, max (cm)
    "female": {"height": (145, 163, 190), "shoulderWidth": (38, 45, 56), "chest": (74, 95, 135),
               "waist": (58, 86, 135), "hips": (80, 102, 140), "thigh": (44, 61, 85),
               "upperArm": (21, 30, 45), "armLength": (45, 55, 66), "legLength": (62, 77, 95)},
    "male": {"height": (155, 176, 205), "shoulderWidth": (42, 51, 64), "chest": (82, 106, 145),
             "waist": (66, 94, 145), "hips": (82, 103, 140), "thigh": (46, 62, 85),
             "upperArm": (24, 36, 50), "armLength": (49, 60, 72), "legLength": (68, 84, 102)},
}
# Round 3 / WP8: head width = ANSUR headbreadth; basis = ANSUR mean (0.1 cm). Round 6 / WP13 (head size =
# uniform head scale): min / max = p01 - 0.5 / p99 + 0.5 rounded to the 0.5 cm slider grid (was floor / ceil to whole cm: a 13 cm male head is a
# 0.84 scale "pin head", 18 cm a 1.17 "bobble head"); public/mannequin/estimator.json -> stats.<sex>.headWidth
RANGES["female"]["headWidth"] = (13.0, 14.8, 16.5)   # ANSUR F: mean 14.78, p01 13.60, p99 16.00
RANGES["male"]["headWidth"] = (13.5, 15.4, 17.5)     # ANSUR M: mean 15.43, p01 14.20, p99 16.80
IDS = [s[0] for s in SLIDER_LABELS]
MORPH_IDS = IDS[1:]
BODY_IDS = MORPH_IDS[:8]      # the round-2 measurements (Basis Newton solve, presets, all-min/max renders)
KEY_NAMES = [m + ext for m in MORPH_IDS for ext in ("_min", "_max")]
BODY_KEYS = KEY_NAMES[:16]    # the round-2 keys; headWidth_min / _max follow as morphs 16, 17
# Round 5 / WP12: the female body has one more slider (breast, last) and two more keys (18, 19)
SEX_EXTRA = {"female": [("breast", "Breasts")], "male": []}


def slider_labels(sex):
    return SLIDER_LABELS + SEX_EXTRA[sex]


def ids_of(sex):
    return [s[0] for s in slider_labels(sex)]


def key_names_of(sex):
    return [m + ext for m in ids_of(sex)[1:] for ext in ("_min", "_max")]
HEAD_TOL = (0.02, 0.02)       # WP8 solver aim, Basis / keys (acceptance 0.1 / 0.2 cm)
BASIS_TOL = 0.25    # solver aim for the Basis (contract 1.0 cm)
KEY_TOL = 0.25      # solver aim for keys (contract 1.5 cm)
MAT_SRGB = (0xD9, 0xD9, 0xD6)
MACRO_CAP = 2.0     # cap of a diffused, region-masked macro shape (diffusion halves its peak)
LENGTH_SMOOTH = {"legLength": 60, "armLength": 10}
# Round 4 / WP10: chest keys grow / shrink the front (breasts, pectorals), not the back
CHEST = {"front_pow": 1.0,     # chestFront mask = chest band x (side + (1 - side) front) x front^pow
         "side": {"female": 0.85, "male": 0.7},  # share of the sides (under the arms) relative to the front (WP12 F: 0.6 -> 0.85)
         "smooth": {"female": 400, "male": 400},  # diffusion of the chest fat field (male: broad, no cone at the nipple;
                                                  # WP12 female 80 -> 400: a broad ribcage, no fat ledge under the bust)
         "cup_cap": 0.4,       # cap of MakeHuman's cup-size macro in chest_max (female)
         "fat_cap": 3.0,       # cap of the front/side fat field (so cup size etc. stay within MakeHuman range)
         "back_limit": {"female": 0.010, "male": 0.012},  # m: soft limit of the upper back's front-back move
         "guard_y": (-0.03, 0.02),  # m behind the trunk centre: back guard ramps 0 -> 1
         "guard_below": 0.08,  # m: guard ramps in over this height below the waist landmark
         "guard_arm": 0.5,     # the guard fades only halfway on the arm / neck (shoulder blades, trapezius)
         "guard_smooth": 10,
         "guard_sat": 0.85,    # the smoothed guard mask reaches 1 at this value
         "down": {"female": 0.5},  # WP12: share of the waist band in the chestFront mask (fullness runs into the upper belly)
         "fem_drop": ("torso/measure-bust-circ-incr", "torso/measure-bust-circ-decr"),  # WP12: breast-shaped targets left
         "fem_caps": {"torso/measure-underbust-circ-incr": 1.5}}                          # out of the female ribcage keys
# Round 5 / WP12, round 6 / WP14 (female only): breast slider = bust - underbust circumference (cm).
# Keys breast_min / breast_max (morphs 18, 19) are a *designed* breast surface (BreastOp, WP14): the
# Basis breast mound is measured above a fitted chest wall and replaced, along a smooth projection
# direction field, by an analytic cup-shaped height field (round projection, convex upper pole that
# starts higher with size, soft fold, mild droop at the top size) plus the Basis nipple / areola relief.
# Nothing moves below the underbust tape, behind the breast region or on the arm. Female chest keys keep
# only `relief` of their own breast growth (the rest of the field over the breasts is replaced by the
# harmonic fill of the surrounding ribcage motion, so the breasts ride on the ribcage).
BREAST = {"mag": (0.02, 0.30),       # cup-target magnitude / its 99th pct -> relief-zone ramp (WP12)
          "front": (0.10, 0.06),     # m behind the nipple: relief-zone ramp 0 -> 1 (WP12)
          "mask_smooth": 6,          # Laplacian passes of the relief-zone mask (WP12)
          "relief_grow": 6, "relief_sat": 1.0,   # relief region: breast mask (no height cut-off) grown / saturated
          "relief": {"max": 1.0, "min": 1.0},   # share of their own breast growth the female chest keys keep
                                     # (WP12: 0.7 / 0.7; WP14: 1.0 = no relief: the designed chest_max field carries the breasts
                                     # as they are, and chest_min with relief left a crease / lumps at the relief-region edge)
          # ---- WP14 designed breast (lengths in m on the scaled Basis; heights relative to the nipple)
          "axis_behind": 0.128,      # vertical design axis this far behind the nipple (x = 0): cylinder coordinates
          "arc_r": 0.15,             # arc radius: a = theta * arc_r (lateral design coordinate)
          "kdir": 0.5,               # projection direction = horizontal at kdir * theta (nipples point ~20 deg outward)
          "zone_thr": 0.04, "zone_grow": 2,   # Basis breast zone: cup-target magnitude / 99th pct > thr, grown
          "wall_deg": 4,             # chest wall under the Basis breast: polynomial r(theta, z) of this degree ...
          "wall_top": 0.167,         # ... fitted on the chest around it (up to nipple + wall_top, from tape - 5 cm)
          "areola_r": 0.022,         # the Basis relief within this distance of the nipple is kept (nipple, areola)
          "ramp": (0.0, 0.009),      # m above the top of the underbust tape's mesh edges: support 0 -> 1 (exact 0 below,
                                     # so the tape's skin line and the fold row it hangs from never move)
          "arm_guard": (0.12, 0.45, 6),  # support x (1 - smoothstep(a, b, rig arm weight smoothed n passes))
          "post_smooth": 3,          # Laplacian passes of the final field (inside the support)
          "keep_eps": 0.004,         # soft max with the Basis mound (breast_max never carves below the Basis)
          # design (a_c, b_c relative to the nipple's arc / height; radii medial / lateral / up / down; P =
          # projection (breast_max: start value, calibrated); n / m = edge / top exponents (up = upper pole,
          # low = fold side, blended by the direction cosine low0 -> low1); tilt = upper pole leans medially
          # (m per m up); sag = droop (m per m height^2 / P); drape = skin over the upper inner quadrants)
          "max": {"da": -0.007, "db": -0.018, "Rm": 0.09, "Rl": 0.09, "Ru": 0.13, "Rd": -0.003, "P": 0.11,
                  "n_up": 0.95, "m_up": 3.0, "low": (0.2, -0.6), "angle": True, "q_low": 1.0, "tilt": 0.15,
                  "sag": 0.06, "H_smooth": 6, "drape": 0.3, "drape_z": (-0.02, 0.06), "drape_it": 25, "keep_basis": True},
          # WP14 female chest_max (ribcage): lateral widening (x, weight sin(theta)^px about the trunk axis, less on
          # the back half) + front deepening (-y, weight cos(theta)^py), fixed directions (no rib ripples), height
          # profiles: lateral from waist + lo0 to nipple + lo1, fading nipple + up0 -> shoulder joint + up1 (clear of
          # the armpit); front from waist + lo0 to underbust + flo1, fading nipple + fup0 -> shoulder joint + fup1;
          # times the trunk region, diffused `smooth` passes; amplitude solved by the key calibration
          "rib": {"px": 1.0, "py": 1.0, "back": 0.5, "fr": 0.6, "lo0": -0.08, "lo1": 0.0, "up0": 0.04, "up1": -0.01,
                  "flo1": -0.03, "fup0": 0.02, "fup1": 0.10, "trunk_smooth": 15, "smooth": 20, "cap": 2.0},
          "min": {"da": -0.007, "db": -0.003, "Rm": 0.06, "Rl": 0.06, "Ru": 0.08, "Rd": 0.06, "P": 0.006,
                  "n_up": 1.6, "n_low": 1.2, "m_up": 2.0, "m_low": 2.0, "low": (0.15, -0.75), "tilt": 0.0,
                  "sag": 0.0, "drape": 0.0, "keep_basis": False}}
BREAST_RANGE = (8.0, 15.0, 28.0)     # min / Basis (measured; 15.3 before the nipple cap of 2026-12-01) / max, cm
RANGES["female"]["breast"] = BREAST_RANGE
RANGES["female"]["chest"] = (74, 95, 125)   # WP12: was 135 (a ribcage cannot plausibly reach it, see blender/README.md)
MACRO_SMOOTH = 80   # diffusion iterations applied to masked macro displacement fields
NB = 13380          # HM08: body vertices are 0..13379, helpers and joint cubes follow
# Round 6 / WP13: sculpted-face mannequin head. The original MakeHuman face is kept; only the eye
# openings, the mouth, the nostrils and the ear canals are sealed (SealOp, see blender/README.md "WP13").
# Lengths in metres (scaled Basis). The face op of rounds 3-4 (FaceOp: thin-plate proxy face, designed
# nose and ear) is gone.
SEAL_EYE = {"close_at": 0.3,          # closure line: between the lower (0) and upper (1) lid margin elevation
            "span_u": 0.75, "span_l": 0.45,  # rad: the lid rotation falls off over this elevation beyond the margin
            "r_fall": (1.30, 1.75),   # x eyeball radius: ... and with the distance from the eyeball centre
            "x_pad": 0.004,           # m: ... and beyond the eye corners
            "ring": (0.02, 0.0002),   # socket-bag ring k: k * a rad past the closure line, k^2 * dd under the lid sphere
            "overlap": (0.01, 0.00006),  # upper margin this far (rad) past the line and (m) above the lower lid
            "rings": 3,               # bag rings that continue the lid surface; deeper ones hide in the eyeball volume
            "bag_r": 0.85,            # deep bag vertices: radius (x eyeball radius)
            "fill_f": 0.05,           # upper-lid vertices with rotation weight above this are refilled bi-harmonically
            "lid_t": 0.06,            # closed-lid sphere radius = (1 + lid_t) x eyeball radius
            "band": 0.25,             # rad: both lids blend onto that sphere within this elevation of the closure line
            "corner": 0.003}          # m: bag rings lie exactly on the line at the eye corners, fading in over this
SEAL_MOUTH = {"lift": 0.0025,         # m: the lip contact line is raised by this (the lower lip meets the upper lip
                                      #    behind its edge instead of showing a ledge under it)
              "recess": -0.0004,      # m: contact line relative to the lower lip front (negative = in front)
              "corner": 0.003,        # m: the move fades out over this distance before the mouth corners
              "lift_corner": 0.012,   # m: ... the lift over this one (a steep rise near the corner caught light as a hook)
              "rings": 3,             # lip rings (from the contact line) refilled bi-harmonically
              "tuck": 0.0002,         # m: bag ring 1 continues its lip surface this far past the line, backwards
              "back": 0.0015, "back_dz": -0.0002,  # m: bag ring 2 behind ring 1 (and towards the line)
              "corner_smooth": (0.008, 15)}        # m, passes: Laplacian softening of the mouth-corner fold
SEAL_CAVITY = {"nostril": {"depth": 0.002, "esc": 0.75},   # nostril dimple: max depth (up into the nose), escape threshold
               "ear": {"depth": 0.003, "esc": 0.15}}       # ear canal: shallow bowl
SEAL_ESC_MOUTH = 0.12                 # ray-escape fraction below which a mouth vertex is inside the mouth
# MakeHuman face targets added to the Basis before sealing (weights; MakeHuman's own modifier range is +-1):
# a calm neutral expression (mouth corners level instead of turned down) and slightly idealised forms
FACE_TARGETS = {"female": {"mouth/mouth-angles-up": 0.55, "chin/chin-prominent-incr": 0.3},
                "male": {"mouth/mouth-angles-up": 0.55}}

# --------------------------------------------------------------------------- MPFB access
from bl_ext.blender_org.mpfb.services.humanservice import HumanService  # noqa: E402
from bl_ext.blender_org.mpfb.services.targetservice import TargetService  # noqa: E402
from bl_ext.blender_org.mpfb.services.objectservice import ObjectService  # noqa: E402
from bl_ext.blender_org.mpfb.services.locationservice import LocationService  # noqa: E402

MPFB_DATA = LocationService.get_mpfb_data()
TARGET_DIR = LocationService.get_mpfb_data("targets")
RIG = RG.RigDef(MPFB_DATA)
MOVESET_BUILD = {"arm_out": 7}
MOVESET_WALK = {"toeoff": -14}   # Moveset walk overrides (toeoff: push-off foot pitch, deg; default -23 sank the toes)   # Moveset 'build' overrides for the clips (arm_out: arms away from the body, deg)


# =========================================================================== targets
class Targets:
    """Loads MakeHuman .target.gz files into dense (N, 3) Blender-space offsets (metres at
    MPFB scale 0.1): MakeHuman (x, y, z) -> Blender (x, -z, y), as TargetService does."""

    def __init__(self, n):
        self.n = n
        self.cache = {}

    def __call__(self, rel):
        if rel not in self.cache:
            D = np.zeros((self.n, 3))
            with gzip.open(os.path.join(TARGET_DIR, rel + ".target.gz"), "rt") as f:
                for line in f:
                    line = line.strip()
                    if not line or line[0] in "#\"":
                        continue
                    p = line.split()
                    D[int(p[0])] = (float(p[1]), -float(p[3]), float(p[2]))
            self.cache[rel] = D * 0.1
        return self.cache[rel]

    def lr(self, rel):
        """A left-side target plus its right-side twin (arms/l-x -> arms/r-x)."""
        return self(rel) + self(rel.replace("/l-", "/r-"))


def macro_info(sex, **kw):
    m = TargetService.get_default_macro_info_dict()
    m.update(gender=1.0 if sex == "male" else 0.0, age=0.5, muscle=0.5, weight=0.5,
             proportions=0.5, height=0.5, cupsize=0.5, firmness=0.5)
    m["race"] = {"asian": 1.0 / 3, "caucasian": 1.0 / 3, "african": 1.0 / 3}
    m.update(kw)
    return m


# =========================================================================== body model
class Body:
    def __init__(self, sex):
        self.sex = sex
        bpy.ops.wm.read_factory_settings(use_empty=True)
        self.obj = HumanService.create_human(mask_helpers=False, feet_on_ground=False, scale=0.1,
                                             macro_detail_dict=macro_info(sex))
        me = self.obj.data
        n = len(me.vertices)
        raw = np.empty(n * 3)
        me.shape_keys.key_blocks["Basis"].data.foreach_get("co", raw)
        self.raw = raw.reshape(-1, 3)             # unmodified HM08 base mesh (full)
        self.n = n
        self.T = Targets(n)
        # check: our numpy macro stack == MPFB's shape-key mix
        mix = self.macro_V(macro_info(sex))
        TargetService.bake_targets(self.obj)
        co = np.empty(n * 3)
        me.vertices.foreach_get("co", co)
        err = np.abs(co.reshape(-1, 3) - mix).max()
        assert err < 1e-5, "numpy macro stack differs from MPFB (%.2e)" % err
        tris, quads = [], []
        for p in me.polygons:
            vs = list(p.vertices)
            if max(vs) < NB:
                quads.append(vs)
                tris.extend((vs[0], vs[i], vs[i + 1]) for i in range(1, len(vs) - 1))
        self.F = np.array(tris, dtype=np.int64)
        self.groups = ObjectService.get_base_mesh_vertex_group_definition()
        self.mirror = self._mirror()
        self.adj = self._adjacency(quads)
        self.quads = quads                         # WP10: polygons (body vertices), for mean-value weights
        self.regions = self._regions()
        # nipple / navel vertex indices: found once on MakeHuman's default *female* body (clear
        # breast apex and navel dimple); HM08 topology is shared, so male uses the same indices
        Vref = floored(self.raw + sum(w * self.T(n) for n, w in
                                      TargetService.calculate_target_stack_from_macro_info_dict(macro_info("female"))))
        Lref = M.find_landmarks(Vref[:NB], self.F, self.joints(Vref))
        self.fixed_idx = {"nipple": int(np.argmin(np.linalg.norm(Vref[:NB] - Lref["points"]["nipple"], axis=1))),
                          "navel": int(np.argmin(np.linalg.norm(Vref[:NB] - Lref["points"]["navel"], axis=1)))}
        if sex == "female":
            self.fixed_idx["underbust"] = True    # WP12: landmarks get the underbust tape height

    # ---------------------------------------------------------------- MakeHuman data
    def macro_V(self, info):
        V = self.raw.copy()
        for name, w in TargetService.calculate_target_stack_from_macro_info_dict(info):
            V += w * self.T(name)
        return V

    def _mirror(self):
        mir = np.arange(self.n)
        with open(os.path.join(MPFB_DATA, "mesh_metadata", "hm08.mirror")) as f:
            for line in f:
                p = line.split()
                if len(p) >= 2:
                    mir[int(p[0])] = int(p[1])
        assert (mir[mir] == np.arange(self.n)).all(), "mirror table is not an involution"
        return mir

    def symmetrize(self, D):
        """Average a per-vertex offset field with its mirror image (x negated)."""
        Dm = D[self.mirror] * np.array([-1.0, 1.0, 1.0])
        return 0.5 * (D + Dm)

    def _adjacency(self, quads):
        rows, cols = [], []
        for vs in quads:
            for i in range(len(vs)):
                rows += [vs[i], vs[(i + 1) % len(vs)]]
                cols += [vs[(i + 1) % len(vs)], vs[i]]
        rows, cols = np.array(rows), np.array(cols)
        key = np.unique(rows * NB + cols)
        return key // NB, key % NB

    def smooth(self, w, iters):
        """Laplacian smoothing of a per-body-vertex field (scalar or (NB, k)) over mesh edges."""
        r, c = self.adj
        deg = np.maximum(np.bincount(r, minlength=NB).astype(float), 1)
        w = np.asarray(w, dtype=np.float64)
        cols = w.reshape(NB, -1)
        for _ in range(iters):
            s = np.stack([np.bincount(r, weights=cols[c, j], minlength=NB) for j in range(cols.shape[1])], 1)
            cols = 0.5 * cols + 0.5 * s / deg[:, None]
        return cols.reshape(w.shape)

    def _regions(self):
        """Smooth body-part masks from MakeHuman's default rig skin weights (MPFB data)."""
        with open(os.path.join(MPFB_DATA, "rigs", "standard", "weights.default.json")) as f:
            W = json.load(f)["weights"]

        def acc(pred):
            m = np.zeros(self.n)
            for bone, lst in W.items():
                if pred(bone):
                    for v, w in lst:
                        m[v] += w
            return np.clip(m[:NB], 0, 1)

        arm_bones = ("upperarm", "lowerarm", "wrist", "finger", "metacarpal")
        leg_bones = ("upperleg", "lowerleg", "foot", "toe")
        head_bones = ("head", "neck", "jaw", "eye", "oculi", "orbicularis", "oris", "levator",
                      "risorius", "temporalis", "special", "tongue")
        arm = acc(lambda b: b.startswith(arm_bones))
        leg = acc(lambda b: b.startswith(leg_bones))
        head = acc(lambda b: b.startswith(head_bones))
        R = {"arm": self.smooth(arm, 6), "leg": self.smooth(leg, 6), "head": self.smooth(head, 6)}
        R["torso"] = np.clip(1 - R["arm"] - R["leg"] - R["head"], 0, 1)
        return R

    def joints(self, V):
        g = self.groups
        c = lambda name: V[g[name]].mean(axis=0)  # noqa: E731
        return {"shoulder": c("joint-l-shoulder"), "elbow": c("joint-l-elbow"),
                "wrist": c("joint-l-hand"), "knee": c("joint-l-knee"),
                "ankle": c("joint-l-ankle"), "upperLeg": c("joint-l-upper-leg")}


# =========================================================================== measuring
def floored(V):
    return V - np.array([0.0, 0.0, V[:NB, 2].min()])


class Tape:
    """Landmarks of a Basis and measure_all bound to the body labels."""

    def __init__(self, body, Vfull):
        self.body = body
        J = body.joints(Vfull)
        self.L = M.find_landmarks(Vfull[:NB], body.F, J, body.fixed_idx)
        self.J = J

    def __call__(self, Vfull):
        return M.measure_all((Vfull[:NB], self.body.F), self.L)


# =========================================================================== face (round 3)
def _smoothstep_np(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def _vertex_normals(V, F):
    fn = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    vn = np.zeros_like(V)
    for k in range(3):
        np.add.at(vn, F[:, k], fn)
    return vn / (np.linalg.norm(vn, axis=1)[:, None] + 1e-15)


def _min_dist(A, B):
    out = np.full(len(A), np.inf)
    for i in range(0, len(B), 512):
        out = np.minimum(out, np.linalg.norm(A[:, None, :] - B[None, i:i + 512, :], axis=2).min(1))
    return out


def _components(r, c, mask):
    lab = np.full(NB, -1)
    nb = [[] for _ in range(NB)]
    for a, b in zip(r, c):
        nb[a].append(b)
    k = 0
    for s in np.nonzero(mask)[0]:
        if lab[s] >= 0:
            continue
        st, lab[s] = [s], k
        while st:
            x = st.pop()
            for y in nb[x]:
                if mask[y] and lab[y] < 0:
                    lab[y] = k
                    st.append(y)
        k += 1
    return lab, k


def _target_vertices(group):
    import glob
    s = set()
    for f in glob.glob(os.path.join(TARGET_DIR, group, "*.target.gz")):
        with gzip.open(f, "rt") as fh:
            for line in fh:
                p = line.split()
                if p and p[0][0].isdigit() and int(p[0]) < NB:
                    s.add(int(p[0]))
    m = np.zeros(NB, bool)
    m[sorted(s)] = True
    return m


def _sphere_fit(P):
    A = np.c_[2 * P, np.ones(len(P))]
    x = np.linalg.lstsq(A, (P ** 2).sum(1), rcond=None)[0]
    c = x[:3]
    return c, float(np.sqrt(x[3] + c @ c))


def _escape(V, F, idx, nrays=64, seed=0):
    """Fraction of 64 random rays (in the outer hemisphere of the vertex normal) that leave the mesh."""
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
    vn = _vertex_normals(V, F)
    bvh = BVHTree.FromPolygons([tuple(v) for v in V], [tuple(f) for f in F])
    dirs = np.random.default_rng(seed).normal(size=(nrays, 3))
    dirs /= np.linalg.norm(dirs, axis=1)[:, None]
    esc = np.ones(len(V))
    for i in idx:
        p, nrm = V[i], vn[i]
        hits = tot = 0
        for dd in dirs[dirs @ nrm > 0.05]:
            tot += 1
            if bvh.ray_cast(Vector(p + 1e-4 * dd), Vector(dd), 1.0)[0] is None:
                hits += 1
        esc[i] = hits / max(tot, 1)
    return esc


def _bifill(W, free, adj, order=2):
    """W[free] replaced by the bi-harmonic (order 2) or harmonic (order 1) fill, uniform weights, of its
    surroundings. The harmonic fill is a convex combination of the rim (no overshoot, fold-free)."""
    r, c = adj
    deg = np.maximum(np.bincount(r, minlength=NB).astype(float), 1)
    isf = np.full(NB, -1)
    isf[free] = np.arange(len(free))
    nbm = np.zeros(NB, bool)
    nbm[free] = True
    if order == 2:
        nbm |= np.bincount(r, weights=nbm[c].astype(float), minlength=NB) > 0
    rows = np.nonzero(nbm)[0]
    isr = np.full(NB, -1)
    isr[rows] = np.arange(len(rows))
    A = np.zeros((len(rows), len(free)))
    b = np.zeros((len(rows), 3))
    for k, i in enumerate(rows):
        if isf[i] >= 0:
            A[k, isf[i]] += 1.0
        else:
            b[k] -= W[i]
    sel = isr[r] >= 0
    for a_, c_ in zip(r[sel], c[sel]):
        if isf[c_] >= 0:
            A[isr[a_], isf[c_]] -= 1.0 / deg[a_]
        else:
            b[isr[a_]] += W[c_] / deg[a_]
    out = W.copy()
    out[free] = np.linalg.lstsq(A, b, rcond=None)[0]
    return out


def _rings_from(adj, seed, allowed, K):
    """Graph distance (rings) from the seed vertices through `allowed` vertices, up to K; -1 elsewhere."""
    r, cc = adj
    ring = np.full(NB, -1)
    ring[seed] = 0
    for k in range(1, K + 1):
        nxt = allowed & (ring < 0) & (np.bincount(r, weights=(ring == k - 1)[cc].astype(float), minlength=NB) > 0)
        ring[nxt] = k
    return ring


def _face_points(V):
    top = V[:, 2].max()
    mid = np.nonzero((np.abs(V[:, 0]) < 0.003) & (V[:, 2] > top - 0.2) & (V[:, 2] < top - 0.08))[0]
    return top, V[mid[np.argmin(V[mid, 1])]]


class SealOp:
    """Round 6 / WP13 sculpted-face mannequin head: the original MakeHuman head with its eye openings,
    mouth, nostrils and ear canals sealed. Everything else on the head is the MakeHuman sculpt.

    Built once on the (scaled, floored) Basis; returns the sealed Basis and a fixed linear map for key
    offsets: on the treated vertices (weight m, 1 = fully re-placed) a key offset D becomes
    (1 - m) D + m H(D), H = harmonic fill of D over the treated region from its untreated neighbours,
    so every key moves the sealed lids / lips / dimples smoothly with the surrounding face and cannot
    reopen them. apply(Basis) = sealed Basis exactly (constant offset), delta(D) = the linear map.

    Eyes (per side, mirrored): eyeball sphere fitted to MakeHuman's eye helper; the socket bag = the
    inward-facing vertices around the eyeball, the lid margin = the loop of outward vertices next to it.
    Lids rotate about the eyeball's horizontal axis (as in a blink) so both margins meet on a closure
    line 30 % up from the lower margin; the rotation falls off over the lid. The rotated upper-lid fold
    is refilled bi-harmonically and kept over the eyeball; both lids blend onto one closed-lid sphere at
    the line (tangent: a faint lid line only). Bag rings 1-3 continue each lid a little past the line
    just under the other lid (so the margin's vertex normal is the lid's), deeper bag vertices hide
    inside the eyeball volume.
    Mouth: the inner-mouth bag (ray escape), the contact rows next to it, upper / lower by height. The
    contact line is a smooth even polynomial in x, raised by `lift` and moved forward to the lower lip
    front; three lip rings are refilled bi-harmonically between it and the lip fronts; bag ring 1
    continues each lip 0.2 mm backwards past the line (no coincident positions: Blender gives a
    degenerate face a +z normal), ring 2 sits behind. Fades out at the mouth corners.
    Nostrils / ear canals: low-escape cavities filled by a bi-harmonic membrane across the opening,
    then pushed in as a shallow dimple / bowl."""

    def __init__(self, body, Vfull, s):
        self.s = s
        Vs = s * np.asarray(Vfull, dtype=np.float64)
        self.zmin = Vs[:NB, 2].min()
        V = Vs[:NB] - np.array([0.0, 0.0, self.zmin])
        F = body.F
        self.adj = body.adj
        mir = body.mirror[:NB]
        top = V[:, 2].max()
        head = np.nonzero(V[:, 2] > top - 0.3)[0]
        esc = _escape(V, F, head)
        self.esc = np.minimum(esc, esc[mir])
        info = {}
        c, R = _sphere_fit(Vs[np.array(body.groups["helper-l-eye"])] - np.array([0.0, 0.0, self.zmin]))
        info["eyeball"] = {"centre": [round(float(x), 4) for x in c], "radiusCm": round(100 * R, 2)}
        W = V.copy()
        m = np.zeros(NB)
        out, me = self._close_eye(V, F, c, R, 1, info)
        for i, p in out.items():
            W[i] = p
            W[mir[i]] = p * np.array([-1.0, 1.0, 1.0])
        m = np.maximum(m, np.maximum(me, me[mir]))
        Wm, mm = self._close_mouth(W, F, mir, info)
        W[mm > 0] = Wm[mm > 0]
        m = np.maximum(m, mm)
        Wc, mc, self.ear_canal = self._cavities(W, mir, info)
        W[mc > 0] = Wc[mc > 0]
        m = np.maximum(m, mc)
        W = 0.5 * (W + W[mir] * np.array([-1.0, 1.0, 1.0]))
        m = np.maximum(m, m[mir])
        self.m = m
        self.info = info
        # linear key map: harmonic fill over the treated region from its neighbours
        R_ = np.nonzero(m > 1e-6)[0]
        pos = -np.ones(NB, int)
        pos[R_] = np.arange(len(R_))
        r, cc = self.adj
        sel = pos[r] >= 0
        bnd = np.unique(cc[sel & (pos[cc] < 0)])
        bpos = -np.ones(NB, int)
        bpos[bnd] = np.arange(len(bnd))
        A = np.zeros((len(R_), len(R_)))
        Bm = np.zeros((len(R_), len(bnd)))
        for a_, b_ in zip(r[sel], cc[sel]):
            A[pos[a_], pos[a_]] += 1
            if pos[b_] >= 0:
                A[pos[a_], pos[b_]] -= 1
            else:
                Bm[pos[a_], bpos[b_]] += 1
        self.R, self.bnd, self.H = R_, bnd, np.linalg.solve(A, Bm)
        Wpre = (W + np.array([0.0, 0.0, self.zmin])) / s           # back to pre-scale, un-floored
        self.const = Wpre - self.lin(np.asarray(Vfull, dtype=np.float64)[:NB])
        self.moved = np.linalg.norm(W - V, axis=1)
        log("  seal (WP13): eyes bag %d / lid %d, mouth bag %d / contact %d, nostrils %d, ear canals %d; "
            "%d treated vertices, max move %.1f mm"
            % (info["eye"]["bag"], info["eye"]["lid"], info["mouth"]["bag"], info["mouth"]["contact"],
               info["nostril"]["vertices"], info["earCanal"]["vertices"], len(R_), 1000 * self.moved.max()))

    # ------------------------------------------------------------------ eyes
    def _close_eye(self, V, F, c, R, side, info):
        P_ = SEAL_EYE
        r, cc = self.adj
        vn = _vertex_normals(V, F)
        P = V - c
        d = np.linalg.norm(P, axis=1)
        dot = (P * vn).sum(1) / d
        sd = side * V[:, 0] > 0
        bag0 = (d < 1.15 * R) & (dot < 0) & sd
        nb_bag = np.bincount(r, weights=bag0[cc].astype(float), minlength=NB) > 0
        rim = nb_bag & ~bag0 & (d < 1.5 * R)
        lab, k = _components(r, cc, bag0)
        touch = set(lab[np.nonzero(np.bincount(r, weights=rim[cc].astype(float), minlength=NB) > 0)[0]].tolist())
        bag = bag0 & np.isin(lab, [t for t in touch if t >= 0])
        th = np.arctan2(P[:, 2], -P[:, 1])          # elevation about the x axis through the eyeball centre
        rho = np.hypot(P[:, 1], P[:, 2])
        ri = np.nonzero(rim)[0]
        u = side * V[ri, 0]
        i0, i1 = ri[np.argmin(u)], ri[np.argmax(u)]
        u0, u1 = side * V[i0, 0], side * V[i1, 0]
        chord = th[i0] + (th[i1] - th[i0]) * (u - u0) / (u1 - u0)
        up = th[ri] >= chord
        up[ri == i0] = up[ri == i1] = True
        lo = ~up
        lo[ri == i0] = lo[ri == i1] = True

        def curve(sel):
            o = np.argsort(u[sel])
            return u[sel][o], th[ri][sel][o], rho[ri][sel][o]
        Uu, Tu, Ru = curve(up)
        Ul, Tl, Rl = curve(lo)
        uv = side * V[:, 0]
        thu, thl = np.interp(uv, Uu, Tu), np.interp(uv, Ul, Tl)
        thc = thl + P_["close_at"] * (thu - thl)
        rhoc = 0.5 * (np.interp(uv, Uu, Ru) + np.interp(uv, Ul, Rl))
        xf = 1 - _smoothstep_np(0.0, P_["x_pad"], np.maximum(u0 - uv, uv - u1))
        isup = th >= 0.5 * (thu + thl)
        lid = sd & ~bag & (d < 2.2 * R)
        rf = 1 - _smoothstep_np(P_["r_fall"][0] * R, P_["r_fall"][1] * R, d)
        eu, el = np.maximum(th - thu, 0), np.maximum(thl - th, 0)
        fu = (1 - _smoothstep_np(0, P_["span_u"], eu)) * rf * xf
        fl = (1 - _smoothstep_np(0, P_["span_l"], el)) * rf * xf
        rot = np.where(isup, -(thu - thc) * fu, (thc - thl) * fl)
        rot[~lid] = 0.0
        f = np.where(isup, fu, fl) * lid
        # the upper margin overlaps the lower one slightly (as real lids do): no two surfaces on one curve
        rot[ri] = thc[ri] - th[ri] + np.where(isup[ri], -P_["overlap"][0], P_["overlap"][0])
        rho_new = rho.copy()
        rho_new[lid] = rho[lid] + f[lid] * (rhoc[lid] - rho[lid]) * (1 - _smoothstep_np(0, 0.25, np.where(isup, eu, el)[lid]))
        th_new = th + rot
        out = {}
        for i in np.nonzero(lid & (np.abs(rot) > 1e-9))[0]:
            out[i] = c + np.array([P[i, 0], -rho_new[i] * np.cos(th_new[i]), rho_new[i] * np.sin(th_new[i])])
        Rc = R * (1 + P_["lid_t"])
        ring = np.where(rim, 0, -1)
        sgn = np.zeros(NB)
        sgn[ri] = np.where(isup[ri], -1.0, 1.0)
        K = P_["rings"]
        for k in range(1, K + 1):
            cand = np.nonzero(bag & (ring < 0) & (np.bincount(r, weights=(ring == k - 1)[cc].astype(float), minlength=NB) > 0))[0]
            for i in cand:
                nbr = cc[r == i]
                nr = nbr[ring[nbr] == k - 1]
                sgn[i] = sgn[nr[np.argmin(np.abs(V[nr, 0] - V[i, 0]))]]
            ring[cand] = k
        a, dd = P_["ring"]
        for i in np.nonzero(bag)[0]:
            k = ring[i]
            if 1 <= k <= K:
                cf = _smoothstep_np(0.0, P_["corner"], min(uv[i] - u0, u1 - uv[i]))
                t_ = thc[i] + sgn[i] * k * a * cf
                dist = Rc + (-sgn[i]) * P_["overlap"][1] - dd * k * k * cf - (0.0002 if cf < 1 else 0.0)
                rr_ = np.sqrt(max(dist ** 2 - P[i, 0] ** 2, 1e-10))
                out[i] = c + np.array([P[i, 0], -rr_ * np.cos(t_), rr_ * np.sin(t_)])
            else:
                out[i] = c + P[i] / d[i] * P_["bag_r"] * R
        W = V.copy()
        for i, p in out.items():
            W[i] = p
        U = np.nonzero(lid & isup & (fu > P_["fill_f"]) & ~rim)[0]
        W = _bifill(W, U, self.adj)
        for it in range(3):
            Q = W[U] - c
            dq = np.linalg.norm(Q, axis=1)
            W[U] = c + Q * (np.maximum(dq, Rc) / dq)[:, None]
            if it < 2:
                W = _bifill(W, U, self.adj)
        L = np.nonzero((lid & (f > 1e-4)) | rim)[0]
        Q = W[L] - c
        dq = np.linalg.norm(Q, axis=1)
        dth = np.abs(np.arctan2(Q[:, 2], -Q[:, 1]) - thc[L])
        b = (1 - _smoothstep_np(0.0, P_["band"], dth)) * xf[L]
        b[rim[L]] = 1.0
        # upper lid on a sphere `overlap` higher at the line, lower lid lower, fading out over the band
        Rl = Rc + np.where(isup[L], 1.0, -1.0) * P_["overlap"][1] * (1 - _smoothstep_np(0.0, P_["band"], dth)) * xf[L]
        W[L] = c + Q * (((1 - b) * dq + b * Rl) / dq)[:, None]
        for i in set(U.tolist()) | set(L.tolist()):
            out[i] = W[i]
        m = np.zeros(NB)
        m[lid] = np.clip(f[lid], 0, 1)
        m[bag] = 1.0
        info["eye"] = {"bag": int(bag.sum()), "margin": int(len(ri)), "lid": int(((m > 1e-3) & ~bag).sum()),
                       "upperLidRotationDeg": round(float(np.degrees((thu - thc)[ri].max())), 1),
                       "lowerLidRotationDeg": round(float(np.degrees((thc - thl)[ri].max())), 1)}
        return out, m

    # ------------------------------------------------------------------ mouth
    def _close_mouth(self, V, F, mir, info):
        P_ = SEAL_MOUTH
        r, cc = self.adj
        esc = self.esc
        top, tip = _face_points(V)
        box = (np.abs(V[:, 0]) < 0.045) & (V[:, 2] < tip[2] - 0.005) & (V[:, 2] > tip[2] - 0.10) \
            & (V[:, 1] > tip[1] + 0.005) & (V[:, 1] < tip[1] + 0.14)
        lab, k = _components(r, cc, box & (esc <= SEAL_ESC_MOUTH))
        bag = lab == int(np.argmax(np.bincount(lab[lab >= 0])))
        rim = ~bag & (np.bincount(r, weights=bag[cc].astype(float), minlength=NB) > 0)
        C = rim & (esc < 0.999) & (np.abs(V[:, 0]) < 0.035) & (V[:, 2] < tip[2] - 0.015) \
            & (V[:, 2] > tip[2] - 0.045) & (V[:, 1] < tip[1] + 0.035)
        ci = np.nonzero(C)[0]
        ax = np.abs(V[:, 0])
        xc = ax[ci].max()
        zm = np.array([V[ci[np.abs(ax[ci] - ax[i]) < 0.002], 2].mean() for i in ci])
        up = V[ci, 2] >= zm

        def evenfit(xx, vv, deg=3):
            cfs = np.linalg.lstsq(np.stack([xx ** (2 * q) for q in range(deg + 1)], 1), vv, rcond=None)[0]
            return lambda x: np.stack([np.asarray(x) ** (2 * q) for q in range(deg + 1)], -1) @ cfs
        zc = evenfit(ax[ci], V[ci, 2])(ax)                       # smooth lip line height
        zu = np.interp
        o = np.argsort(ax[ci[up]])
        zup = (ax[ci[up]][o], V[ci[up], 2][o])
        lips = ~bag & (ax < xc + 0.004) & (V[:, 1] < tip[1] + 0.04)
        xs = np.linspace(0, xc, 24)
        yfl = []
        for x0 in xs:                                           # lower lip front per column
            z0 = zu(x0, *zup)
            l_ = lips & (np.abs(ax - x0) < 0.003) & (V[:, 2] < z0) & (V[:, 2] > z0 - 0.012)
            yfl.append(V[l_, 1].min() if l_.any() else np.nan)
        yfl = np.array(yfl)
        ok = ~np.isnan(yfl)
        ylow = evenfit(xs[ok], yfl[ok])(ax)
        cf = _smoothstep_np(0.0, P_["corner"], xc - ax)
        W = V.copy()
        lf = _smoothstep_np(0.0, P_["lift_corner"], xc - ax)          # the lift fades out more gently than the move
        W[ci, 2] = zc[ci] + P_["lift"] * lf[ci]
        yt = np.minimum(ylow + P_["recess"], V[:, 1])
        W[ci, 1] = cf[ci] * yt[ci] + (1 - cf[ci]) * V[ci, 1]
        b1 = _rings_from(self.adj, ci, bag, 1)
        for i in np.nonzero(b1 == 1)[0]:                         # provisional: bag ring 1 on its contact vertex
            nb = cc[r == i]
            nb = nb[b1[nb] == 0]
            W[i] = W[nb[np.argmin(np.abs(V[nb, 0] - V[i, 0]))]]
        lr = _rings_from(self.adj, ci, ~bag, P_["rings"])
        free = np.nonzero(lr >= 1)[0]
        Wf = _bifill(W, free, self.adj)
        W[free] = cf[free][:, None] * Wf[free] + (1 - cf[free][:, None]) * V[free]
        br = _rings_from(self.adj, ci, bag, 2)
        side = np.zeros(NB)
        side[ci] = np.where(up, -1.0, 1.0)
        for kk in (1, 2):
            for i in np.nonzero(br == kk)[0]:
                nb = cc[r == i]
                nb = nb[br[nb] == kk - 1]
                j = nb[np.argmin(np.abs(V[nb, 0] - V[i, 0]))]
                side[i] = side[j]
                if kk == 1:
                    nj = cc[r == j]
                    nj = nj[lr[nj] == 1]
                    q = nj[np.argmin(np.abs(V[nj, 0] - V[j, 0]))]
                    t = (W[j] - W[q]) / np.linalg.norm(W[j] - W[q])
                    t[1] = abs(t[1])                             # always backwards, never in front of the other lip
                    W[i] = W[j] + P_["tuck"] * t
                else:
                    W[i] = W[j] + np.array([0.0, P_["back"], side[j] * P_["back_dz"]])
        # mouth corners: soften the commissure fold (Laplacian passes, weight falling off from each corner)
        rad, npass = P_["corner_smooth"]
        wsm = np.zeros(NB)
        for sg in (1, -1):
            sc_ = ci[sg * V[ci, 0] > 0]
            pc = V[sc_[np.argmax(np.abs(V[sc_, 0]))]]
            wsm = np.maximum(wsm, np.clip(1 - np.linalg.norm(V - pc, axis=1) / rad, 0, 1) ** 2)
        deg = np.maximum(np.bincount(r, minlength=NB), 1).astype(float)
        sel = wsm > 0
        for _ in range(npass):
            avg = np.stack([np.bincount(r, weights=W[cc, j], minlength=NB) for j in range(3)], 1) / deg[:, None]
            W[sel] += 0.5 * wsm[sel, None] * (avg[sel] - W[sel])
        m = np.zeros(NB)
        m[ci] = cf[ci]
        m[free] = cf[free]
        m[(br == 1) | (br == 2)] = 1.0
        m = np.maximum(m, wsm)
        info["mouth"] = {"bag": int(bag.sum()), "contact": int(len(ci)), "halfWidthCm": round(100 * float(xc), 2),
                         "contactForwardMm": round(1000 * float((V[ci, 1] - W[ci, 1]).max()), 2)}
        return W, m

    # ------------------------------------------------------------------ nostrils, ear canals
    def _fill(self, W, bag, depth, axis):
        r, cc = self.adj
        rim = ~bag & (np.bincount(r, weights=bag[cc].astype(float), minlength=NB) > 0)
        ring = _rings_from(self.adj, np.nonzero(rim)[0], bag, 200)
        K = max(int(ring[bag].max()), 1)
        free = np.nonzero(bag)[0]
        out = _bifill(W, free, self.adj, order=1)
        t = ring[free] / K
        out[free] += depth * (1 - (1 - t) ** 2)[:, None] * np.asarray(axis)[None, :]
        return out, K

    def _cavities(self, V, mir, info):
        r, cc = self.adj
        esc = self.esc
        top, tip = _face_points(V)
        W = V.copy()
        m = np.zeros(NB)
        box = (np.abs(V[:, 0]) < 0.025) & (V[:, 2] < tip[2] + 0.008) & (V[:, 2] > tip[2] - 0.018) \
            & (V[:, 1] > tip[1] - 0.002) & (V[:, 1] < tip[1] + 0.035)
        lab, k = _components(r, cc, box & (esc <= SEAL_CAVITY["nostril"]["esc"]))
        nos = np.zeros(NB, bool)
        for q in range(k):
            if 5 <= (lab == q).sum() < 300:
                nos |= lab == q
        nos |= nos[mir]
        W, K = self._fill(W, nos, SEAL_CAVITY["nostril"]["depth"], (0.0, 0.25, 0.97))
        m[nos] = 1.0
        info["nostril"] = {"vertices": int(nos.sum()), "rings": K}
        lab, k = _components(r, cc, (np.abs(V[:, 0]) > 0.045) & (V[:, 2] > top - 0.2) & (esc <= SEAL_CAVITY["ear"]["esc"]))
        ear = np.zeros(NB, bool)
        for q in range(k):
            if (lab == q).sum() >= 5:
                ear |= lab == q
        ear |= ear[mir]
        for sd in (1, -1):
            e = ear & (sd * V[:, 0] > 0)
            if e.any():
                W2, K = self._fill(W, e, SEAL_CAVITY["ear"]["depth"], (-sd * 0.9, 0.0, 0.0))
                W[e] = W2[e]
        m[ear] = 1.0
        info["earCanal"] = {"vertices": int(ear.sum())}
        return W, m, ear

    # ------------------------------------------------------------------ the map
    def lin(self, X):
        X = np.array(X, dtype=np.float64)
        Hx = self.H @ X[self.bnd]
        mR = self.m[self.R][:, None]
        X[self.R] = (1 - mR) * X[self.R] + mR * Hx
        return X

    def apply(self, Vfull):
        """Basis: full mesh in (pre-scale), body part sealed."""
        out = np.array(Vfull, dtype=np.float64)
        out[:NB] = self.lin(out[:NB]) + self.const
        return out

    def delta(self, D):
        """Key offset field: the same linear map without the constant offset."""
        out = np.array(D, dtype=np.float64)
        out[:NB] = self.lin(out[:NB])
        return out


# =========================================================================== nipples (2026-12-01)
NIPPLE = {"fit": (0.030, 0.058),   # m: the cap is fitted to the surface between these distances from the nipple (the dome's flank)
          "full": 0.55}            # the fitted cap fully replaces the surface within full x fit[0], fading out (C2) at fit[0]


def nipple_cap(body, Vs):
    """Female mannequin chest without nipple / areola (user request 2026-12-01, redone the same day).

    For each breast: a local frame at the nipple vertex (axis = mean normal of the ring), a quadratic
    height field h(u, v) fitted by least squares to the surface ring NIPPLE["fit"] around it, and the
    surface inside the ring replaced by that field (weight 1 near the apex, C2 fade to 0 at the inner
    ring radius). MakeHuman's breast runs into the nipple as a cone over the last 2-3 cm with a dense
    fan of small faces; smoothing or membrane fills (the first two attempts) keep a pointed nub there
    because they work on the mesh, not on the shape. A fitted paraboloid cap is smooth by construction
    whatever the mesh. Applied to the finished Basis and to every finished key shape (not to key
    offsets), so every slider combination is a blend of smooth shapes. Vs: scaled body vertices (NB, 3), m."""
    V = np.array(Vs, dtype=np.float64)
    vn = _vertex_normals(V, body.F)
    i0 = body.fixed_idx["nipple"]
    r1, r2 = NIPPLE["fit"]
    for i in (i0, int(body.mirror[i0])):
        c = V[i].copy()
        rel = V - c
        d = np.linalg.norm(rel, axis=1)
        ring = np.nonzero((d >= r1) & (d <= r2))[0]
        inner = np.nonzero(d < r1)[0]
        a = vn[ring].mean(0)
        a /= np.linalg.norm(a)
        e1 = np.cross([0.0, 0.0, 1.0], a)
        e1 /= np.linalg.norm(e1)
        e2 = np.cross(a, e1)

        def basis(idx):
            u, v = rel[idx] @ e1, rel[idx] @ e2
            return np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], 1)
        coef = np.linalg.lstsq(basis(ring), rel[ring] @ a, rcond=None)[0]
        h = rel[inner] @ a
        w = 1.0 - smootherstep(NIPPLE["full"] * r1, r1, d[inner])
        V[inner] += (w * (basis(inner) @ coef - h))[:, None] * a
    return V


# =========================================================================== head width (round 3, WP8)
def smootherstep(e0, e1, x):
    """C2 ramp (zero first and second derivative at both ends: no visible seam)."""
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * t * (t * (6 * t - 15) + 10)


HEAD_TARGETS = {"incr": "head/head-scale-horiz-incr", "decr": "head/head-scale-horiz-decr"}
# Round 6 / WP13: the head-size keys scale the whole head uniformly about a pivot at the top of the neck
HEAD_SIZE = {"below": 0.010,   # m: the blend starts this far below the jaw plane (menton - nape); nothing below moves
             "above": 0.025,   # m: ... and reaches the full uniform scale this far above it
             "band_k": 0.85,   # head-breadth band ends at band_k x the depth of the ear top below the head top, so
                               # a head scaled down to band_k is still measured above the ears
             "cap": 0.3}       # largest scale change per key (|k - 1|) the calibration may use


class HeadOp:
    """Head breadth calibration of the Basis and the head-size keys (round 3 WP8, reworked round 6 WP13).

    Jaw plane: contains the x axis and passes through the menton (lowest midline chin point) and the nape
    (deepest point of the back-of-neck concavity), i.e. along the jaw line / skull base. Signed distance
    sd above it.
    Basis: MakeHuman's `head/head-scale-horiz-incr` target, x component only (a breadth change; head
    length and height stay), masked by a C2 smootherstep from the jaw plane (0) to the bottom of the
    head-breadth band (1), solved so the Basis head breadth hits the slider basis (MakeHuman's heads are
    narrow: F 13.9 / M 14.8 cm vs ANSUR 14.8 / 15.4; their length and height are close to ANSUR).
    Keys `headWidth_min` / `_max` ("Head size"): a uniform scale of the whole head (width, depth, height,
    ears included) about the pivot P = midpoint of menton and nape (top of the neck, inside it), D = w (V - P),
    w = C2 smootherstep from `below` under the jaw plane (0: the neck does not change) to `above` over it
    (1: the whole jaw, face and skull scale rigidly). Same formula on helper vertices, so joints follow.
    Head breadth is measured between 2 cm below the top and band_k x the ear-top depth (ears excluded at
    every head size the keys reach); stature changes with the head height (keyEffectCm height row)."""

    def __init__(self, body, Vb):
        V = Vb[:NB]
        top = V[:, 2].max()
        dep = top - V[:, 2]
        mid = np.abs(V[:, 0]) < 0.004
        ear = self._ear_protrusion(V, _target_vertices("ears"))
        ear |= ear[body.mirror[:NB]]
        self.ear = ear
        self.ear_top = float(dep[ear].min())
        el = np.nonzero(ear & (V[:, 0] > 0))[0]
        self.ref = int(el[np.argmin(dep[el])])            # top of the left ear: head-breadth band reference
        self.band = (0.02, round(HEAD_SIZE["band_k"] * self.ear_top, 4))
        fr = np.nonzero(mid & (V[:, 1] < 0) & (dep > 0.14) & (dep < 0.28))[0]
        cand = fr[V[fr, 1] < V[fr, 1].min() + 0.03]
        self.menton = int(cand[np.argmax(dep[cand])])
        bk = np.nonzero(mid & (V[:, 1] > 0) & (dep > 0.08) & (dep < 0.24))[0]
        cand = bk[V[bk, 1] < V[bk, 1].min() + 0.002]
        self.nape = int(cand[np.argmin(dep[cand])])
        log("  head: ear top %.2f cm below the top, breadth band %.1f-%.1f cm, menton %.1f cm / nape %.1f cm below the top"
            % (100 * self.ear_top, 100 * self.band[0], 100 * self.band[1], 100 * dep[self.menton], 100 * dep[self.nape]))

    def _plane(self, X):
        """(A, n) of the jaw plane in the coordinates of X (full mesh)."""
        A, B = X[self.menton, 1:], X[self.nape, 1:]
        t = (B - A) / np.linalg.norm(B - A)
        n = np.array([-t[1], t[0]])
        return A, (n if n[1] > 0 else -n)

    def width_field(self, body, X):
        """Basis breadth direction (pre-scale offsets of the full mesh X)."""
        A, n = self._plane(X)
        sd = (X[:, 1:] - A) @ n
        top = X[:NB, 2].max()
        s1 = float(sd[:NB][(top - X[:NB, 2]) <= self.band[1]].min())
        D = np.zeros_like(X)
        D[:, 0] = smootherstep(0.0, s1, sd) * body.T(HEAD_TARGETS["incr"])[:, 0]
        return body.symmetrize(D)

    def calibrate_basis(self, body, pre, s, target):
        V0 = floored(s * pre)
        tape = Tape(body, V0)
        m0 = tape(V0)["headWidth"]
        D = self.width_field(body, pre)

        def f(a):
            return tape(floored(s * (pre + a * D)))["headWidth"]
        a, val = solve_scalar(f, target, x1=0.3, tol=HEAD_TOL[0], lo=-1.0)
        self.basis_info = {"measuredBeforeCm": round(m0, 3), "target": HEAD_TARGETS["incr"] + " (x only)",
                           "weight": round(float(a), 5), "measuredCm": round(val, 3)}
        log("  head basis: MakeHuman head %.2f cm -> %s x %.4f -> %.3f cm (target %.1f)"
            % (m0, HEAD_TARGETS["incr"], a, val, target))
        return pre + a * D

    def rigid_mask(self, X):
        """1 on the head (from HEAD_SIZE['above'] over the jaw plane), C2 ramp to 0 at the plane; full mesh."""
        A, n = self._plane(X)
        return smootherstep(0.0, HEAD_SIZE["above"], (X[:, 1:] - A) @ n)

    def size_field(self, X):
        """Unit head-size direction on the (sealed) Basis X (pre-scale, full mesh): D = w (X - P)."""
        A, n = self._plane(X)
        sd = (X[:, 1:] - A) @ n
        self.pivot = np.r_[0.0, 0.5 * (X[self.menton, 1:] + X[self.nape, 1:])]
        w = smootherstep(-HEAD_SIZE["below"], HEAD_SIZE["above"], sd)
        self.below = sd[:NB] <= -HEAD_SIZE["below"]
        D = w[:, None] * (X - self.pivot)
        return D

    def info(self, Vb):
        return {"method": "round 6 / WP13: head-size keys = uniform scale of the whole head about the pivot (midpoint of "
                          "menton and nape), D = w (V - pivot), w = C2 smootherstep from %.1f cm below the jaw plane (0, the "
                          "neck does not change) to %.1f cm above it (1); the Basis head breadth is calibrated with "
                          "MakeHuman's head-scale-horiz-incr (x only)" % (100 * HEAD_SIZE["below"], 100 * HEAD_SIZE["above"]),
                "label": "Head size (measured as head breadth)",
                "targets": HEAD_TARGETS, "HEAD_SIZE": HEAD_SIZE,
                "measurementBandFromTopCm": [round(100 * x, 2) for x in self.band],
                "earTopFromTopCm": round(100 * self.ear_top, 2),
                "jawPlane": {"menton": to_gltf(Vb[self.menton]), "nape": to_gltf(Vb[self.nape]),
                             "note": "plane through these two points parallel to the x axis"},
                "pivot": to_gltf(np.r_[0.0, 0.5 * (Vb[self.menton, 1:] + Vb[self.nape, 1:])]),
                "bodyVerticesMoved": int((~self.below).sum())}

    @staticmethod
    def _ear_protrusion(V, ears, margin=0.004):
        out = np.zeros(NB, bool)
        for side in (1, -1):
            s = np.nonzero(ears & (side * V[:, 0] > 0))[0]
            P = V[s].copy()
            P[:, 0] *= side
            keep = np.ones(len(s), bool)
            A = np.c_[np.ones(len(s)), P[:, 1], P[:, 2]]
            for _ in range(6):    # plane x = a + b y + c z, refitted to the skull-side 60 %
                coef = np.linalg.lstsq(A[keep], P[keep, 0], rcond=None)[0]
                res = P[:, 0] - A @ coef
                keep = res < np.percentile(res, 60)
            out[s[res > margin]] = True
        return out


# =========================================================================== basis
def modifier(T, rel_incr, rel_decr, a):
    """MakeHuman modifier semantics: value a > 0 -> a * incr, a < 0 -> |a| * decr."""
    return a * T(rel_incr) if a >= 0 else (-a) * T(rel_decr)


BASIS_MODS = {  # id -> list of (incr, decr) target pairs moved together by one value
    "shoulderWidth": [("torso/measure-shoulder-dist-incr", "torso/measure-shoulder-dist-decr")],
    "chest": [("torso/measure-bust-circ-incr", "torso/measure-bust-circ-decr")],
    "waist": [("torso/measure-waist-circ-incr", "torso/measure-waist-circ-decr")],
    "hips": [("torso/measure-hips-circ-incr", "torso/measure-hips-circ-decr")],
    "thigh": [("legs/measure-thigh-circ-incr", "legs/measure-thigh-circ-decr")],
    "upperArm": [("arms/measure-upperarm-circ-incr", "arms/measure-upperarm-circ-decr")],
    "armLength": [("arms/measure-upperarm-length-incr", "arms/measure-upperarm-length-decr"),
                  ("arms/measure-lowerarm-length-incr", "arms/measure-lowerarm-length-decr")],
    "legLength": [("legs/measure-upperleg-height-incr", "legs/measure-upperleg-height-decr"),
                  ("legs/measure-lowerleg-height-incr", "legs/measure-lowerleg-height-decr")],
}


def basis_offset(T, values):
    D = 0.0
    for sid, a in values.items():
        for inc, dec in BASIS_MODS[sid]:
            D = D + modifier(T, inc, dec, a)
    return D


def build_basis(body):
    sex = body.sex
    tgt = {k: v[1] for k, v in RANGES[sex].items()}
    T = body.T

    def compose(macro_V, vals, s):
        V = s * (macro_V + basis_offset(T, vals))
        if body.sex == "female":
            # the nipple cap (build_sex) lowers the bust tape a little: the Basis is solved with it
            V = np.array(V, dtype=np.float64)
            V[:NB] = nipple_cap(body, V[:NB])
        return floored(V)

    # --- 1. macro weight / muscle grid: pick the one that needs the smallest measure targets
    V0 = floored(body.macro_V(macro_info(sex)))
    tape = Tape(body, V0)
    m0 = tape(V0)
    J = {}
    for sid in BODY_IDS:
        for sign in (1.0, -1.0):
            V = floored(body.macro_V(macro_info(sex)) + basis_offset(T, {sid: 0.5 * sign}))
            J[(sid, sign)] = {k: (v - m0[k]) / 0.5 for k, v in tape(V).items()}
    best = None
    # weight is kept <= 0.75 so MakeHuman's own fat shape keeps head-room for the _max keys
    for w in (0.5, 0.55, 0.6, 0.65, 0.7, 0.75):
        for mu in (0.3, 0.4, 0.5):
            Vm = body.macro_V(macro_info(sex, weight=w, muscle=mu))
            mm = tape(floored(Vm))
            s = tgt["height"] / mm["height"]
            # linear estimate of the measure-target values needed (scale applied to circs)
            need = {k: tgt[k] / s - mm[k] for k in BODY_IDS}
            vals = {}
            for sid in BODY_IDS:
                sign = 1.0 if need[sid] >= 0 else -1.0
                vals[sid] = need[sid] / J[(sid, sign)][sid]
            cost = sum(v * v for v in vals.values())
            log("  basis grid %s weight=%.1f muscle=%.1f cost=%.2f" % (sex, w, mu, cost))
            if best is None or cost < best[0]:
                best = (cost, w, mu)
    _, w, mu = best
    log("basis macro %s: weight=%.2f muscle=%.2f" % (sex, w, mu))
    Vm = body.macro_V(macro_info(sex, weight=w, muscle=mu))

    # --- 2. Newton on (scale, 8 modifier values) with landmarks re-found each iteration
    params = ["height"] + BODY_IDS
    x = np.zeros(len(params))
    x[0] = 1.0
    for it in range(12):
        vals = dict(zip(BODY_IDS, x[1:]))
        V = compose(Vm, vals, x[0])
        tape = Tape(body, V)
        m = tape(V)
        r = np.array([m[k] - tgt[k] for k in params])
        log("  basis it %d max|err| %.3f cm  %s" % (it, np.abs(r).max(),
            " ".join("%s=%.2f" % (k, m[k]) for k in params)))
        if np.abs(r).max() < BASIS_TOL:
            break
        Jm = np.zeros((len(params), len(params)))
        for j in range(len(params)):
            h = 0.01 if j == 0 else 0.05
            xp = x.copy()
            xp[j] += h if (j == 0 or x[j] >= 0) else -h
            step = xp[j] - x[j]
            Vp = compose(Vm, dict(zip(BODY_IDS, xp[1:])), xp[0])
            mp = tape(Vp)
            Jm[:, j] = [(mp[k] - m[k]) / step for k in params]
        dx = np.linalg.lstsq(Jm, -r, rcond=None)[0]
        x = x + np.clip(dx, -0.4, 0.4)
    else:
        raise RuntimeError("basis calibration did not converge for %s" % sex)
    vals = dict(zip(BODY_IDS, x[1:]))
    pre = Vm + basis_offset(T, vals)           # pre-scale, un-floored full mesh
    pre = body.symmetrize(pre)
    info = {"macro": {"weight": w, "muscle": mu, "gender": 1.0 if sex == "male" else 0.0,
                      "age": 0.5, "proportions": 0.5, "height": 0.5},
            "scale": float(x[0]), "modifiers": {k: float(v) for k, v in vals.items()}}
    return pre, Vm, info


# =========================================================================== keys
def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def region_masks(body, V, tape):
    """Smooth masks (body vertices) that localise MakeHuman's macro fat / thin shape.

    Trunk (chest / waist / hips): a smooth partition of unity in height (normalised Gaussians
    on the landmark heights) (so all-min / all-max add up to one coherent thin / fat trunk) times the rig-weight
    trunk region with the shoulder caps faded out. The chest mask favours the front (breasts)
    over the upper back (no 'backpack'). Rings / ledges are avoided by diffusing the masked
    displacement field afterwards (MACRO_SMOOTH), not by the masks themselves.
    Thigh: geometric (the top of the thigh is half in the pelvis rig weights): 1 at the
    thigh landmark, fading out by the navel above and tapering (cubic for fat, linear for
    thin) through the knee to the ankle. Upper arm: along the arm axis, shoulder to mid forearm, widened around
    the deltoid / armpit."""
    z0 = V[:NB, 2].min()
    z = V[:NB, 2] - z0
    H = tape.L["heights"]
    zc, zw, zh, zt = H["chest"], H["waist"], H["hips"], H["thigh"]
    # soft partition: normalised Gaussians on the landmark heights (chest flat above the nipple,
    # hips flat below the buttock apex); wider transitions than linear blending
    sig = 0.75 * 0.5 * (zc - zh)
    gc = np.exp(-0.5 * (np.minimum(z - zc, 0) / sig) ** 2)
    gw = np.exp(-0.5 * ((z - zw) / sig) ** 2)
    gh = np.exp(-0.5 * (np.maximum(z - zh, 0) / sig) ** 2)
    tot = gc + gw + gh
    bc, bw, bh = gc / tot, gw / tot, gh / tot
    R = body.regions
    J = tape.J
    S, E, W = J["shoulder"], J["elbow"], J["wrist"]
    P = V[:NB].copy()
    P[:, 0] = np.abs(P[:, 0])                     # both sides via |x|
    shoulder_fade = 0.35 + 0.65 * smoothstep(0.03, 0.14, np.linalg.norm(P - S, axis=1))
    torso = R["torso"] * shoulder_fade
    # front/back: signed depth relative to the trunk centre at the same height
    trunk = R["torso"] > 0.5
    bins = np.round(z / 0.02).astype(int)
    yc = np.zeros(bins.max() + 1)
    for b in np.unique(bins[trunk]):
        sel = trunk & (bins == b)
        yc[b] = 0.5 * (V[:NB][sel, 1].min() + V[:NB][sel, 1].max())
    front = smoothstep(0.06, -0.06, V[:NB, 1] - yc[bins])
    za = J["ankle"][2] - z0
    above = 1 - smoothstep(zt, zw, z)
    bt = np.where(z <= zt, smoothstep(za, zt, z) ** 3, above) * (1 - R["arm"])
    # thin legs are thin all the way down (a cubic taper left a step at the knee)
    btt = np.where(z <= zt, smoothstep(za - 0.05, zt, z), above) * (1 - R["arm"])
    d = (E - S) / np.linalg.norm(E - S)
    t = (P - S) @ d
    lse, lew = np.linalg.norm(E - S), np.linalg.norm(W - E)
    ba = smoothstep(-0.07, 0.04, t) * (1 - smoothstep(lse - 0.03, lse + 0.6 * lew, t))
    # arm region: rig arm weights, widened by proximity to the upper-arm axis so the
    # deltoid / armpit follow the upper arm instead of leaving a 'puffed sleeve' step
    tc = np.clip(t, 0, lse)
    dist = np.linalg.norm(P - (S + tc[:, None] * d), axis=1)
    arm = np.maximum(R["arm"], 1 - smoothstep(0.05, 0.11, dist))
    # female: favour the breasts over the upper back; male: a barrel chest grows all round
    fb = (0.4 + 0.6 * front) if body.sex == "female" else np.ones_like(front)
    m = {"chest": torso * bc * fb, "waist": torso * bw, "hips": torso * bh,
         "thigh": bt, "thighThin": btt, "upperArm": arm * ba}
    # WP10: chest growth goes to the front (breasts / pectorals), the sides get a share, the back none
    sd = CHEST["side"][body.sex]
    m["chestFront"] = torso * bc * (sd + (1 - sd) * front ** CHEST["front_pow"])
    dn = CHEST["down"].get(body.sex, 0.0)
    if dn:
        # WP12 (female ribcage key): the fullness continues into the upper belly (no ledge under the bust)
        m["chestFront"] = torso * (bc + dn * bw) * (sd + (1 - sd) * front ** CHEST["front_pow"])
    out = {k: body.smooth(v, 4) for k, v in m.items()}
    # WP10 back guard: 1 on the posterior trunk from the waist up (lower back, lats, scapulae, spine
    # line, upper back, up to the neck base; ramping in over guard_below under the waist), 0 at the sides / front / arms; chest key fields lose
    # their front-back (y) component there, so the back keeps its Basis profile
    post = smoothstep(CHEST["guard_y"][0], CHEST["guard_y"][1], V[:NB, 1] - yc[bins])
    vert = smoothstep(zw - CHEST["guard_below"], zw, z)
    gm = body.smooth(post * vert * (1 - CHEST["guard_arm"] * R["arm"]) * (1 - CHEST["guard_arm"] * R["head"]), CHEST["guard_smooth"])
    out["backGuard"] = smoothstep(0.0, CHEST["guard_sat"], gm)     # saturate: fully 1 on the back
    return out


def key_recipes(body, w, mu, masks, helper_mask, breast=None):
    """Per key: list of (name, full-mesh offset, cap). The key is the minimum-norm
    combination sum(a_i d_i) with sum((a_i / cap_i)^2) minimal that hits the target.
    Sculpted MakeHuman targets have cap 1 (MakeHuman's own slider range); 'fat' / 'thin' are
    MakeHuman's macro weight/muscle shapes from the Basis macro to weight 1 & muscle 0 (fat)
    or weight 0 (thin), masked to the key's region; cap 1 = never beyond MakeHuman's range."""
    T = body.T
    sex = body.sex
    Vb = body.macro_V(macro_info(sex, weight=w, muscle=mu))
    fat = body.macro_V(macro_info(sex, weight=1.0, muscle=0.0)) - Vb
    thin = body.macro_V(macro_info(sex, weight=0.0, muscle=mu)) - Vb
    big_cup = body.macro_V(macro_info(sex, weight=w, muscle=mu, cupsize=1.0)) - Vb
    small_cup = body.macro_V(macro_info(sex, weight=w, muscle=mu, cupsize=0.0)) - Vb

    def masked(shape, region, iters=MACRO_SMOOTH):
        """Macro shape x region mask, then the displacement field itself is diffused over the
        mesh so the mask edge cannot leave a ledge where the fat shape is thick.
        WP6: helpers / joint cubes keep MakeHuman's own macro offset (what MPFB would move them
        by), attenuated by the diffused mask around each joint (skin-weight ring), so the rig
        refit sees the same shape change as the body; body vertices are unaffected."""
        D = np.zeros_like(shape)
        D[:NB] = body.smooth(shape[:NB] * masks[region][:, None], iters)
        D[NB:] = shape[NB:] * helper_mask(body.smooth(masks[region], iters))[NB:, None]
        return D

    def t(rel, cap=1.0):
        return (rel, T.lr(rel) if "/l-" in rel else T(rel), cap)

    R = {
        "shoulderWidth_max": [t("torso/measure-shoulder-dist-incr"), t("torso/torso-vshape-incr"),
                              t("arms/l-upperarm-shoulder-muscle-incr"), t("torso/torso-scale-horiz-incr", 0.5)],
        "shoulderWidth_min": [t("torso/measure-shoulder-dist-decr"), t("torso/torso-vshape-decr"),
                              t("arms/l-upperarm-shoulder-muscle-decr"), t("torso/torso-scale-horiz-decr", 0.5)],
        # WP10: no torso-scale-depth (it deepened the whole ribcage, back included: a hump);
        # front-masked fat; every chest component passes the back guard (guard(), below)
        "chest_max": [t("torso/measure-bust-circ-incr", 0.5), t("torso/measure-underbust-circ-incr"),
                      t("torso/torso-scale-depth-incr"), t("torso/torso-scale-horiz-incr", 0.5),
                      ("fat[chestFront]", masked(fat, "chestFront", CHEST["smooth"][sex]), CHEST["fat_cap"])],
        "chest_min": [t("torso/measure-bust-circ-decr"), t("torso/measure-underbust-circ-decr"),
                      t("torso/torso-scale-depth-decr", 0.6), ("thin[chestFront]", masked(thin, "chestFront", CHEST["smooth"][sex]), CHEST["fat_cap"])],
        "waist_max": [t("torso/measure-waist-circ-incr"), t("stomach/stomach-pregnant-incr", 0.7),
                      ("fat[waist]", masked(fat, "waist"), MACRO_CAP)],
        "waist_min": [t("torso/measure-waist-circ-decr"), t("stomach/stomach-pregnant-decr", 0.7),
                      ("thin[waist]", masked(thin, "waist"), MACRO_CAP)],
        "hips_max": [t("torso/measure-hips-circ-incr", 0.8), t("buttocks/buttocks-volume-incr", 0.8),
                     ("fat[hips]", masked(fat, "hips"), MACRO_CAP)],
        "hips_min": [t("torso/measure-hips-circ-decr"), t("buttocks/buttocks-volume-decr"),
                     ("thin[hips]", masked(thin, "hips"), MACRO_CAP)],
        "thigh_max": [t("legs/measure-thigh-circ-incr", 0.4),
                      ("fat[thigh]", masked(fat, "thigh"), MACRO_CAP)],
        "thigh_min": [t("legs/measure-thigh-circ-decr", 0.6), ("thin[thigh]", masked(thin, "thighThin"), MACRO_CAP)],
        "upperArm_max": [t("arms/measure-upperarm-circ-incr", 0.6), t("arms/l-upperarm-fat-incr", 0.6),
                         ("fat[upperArm]", masked(fat, "upperArm"), MACRO_CAP)],
        "upperArm_min": [t("arms/measure-upperarm-circ-decr"), t("arms/l-upperarm-fat-decr"),
                         ("thin[upperArm]", masked(thin, "upperArm"), MACRO_CAP)],
        "armLength_max": [t("arms/measure-upperarm-length-incr", 1.5), t("arms/measure-lowerarm-length-incr", 1.5)],
        "armLength_min": [t("arms/measure-upperarm-length-decr", 1.5), t("arms/measure-lowerarm-length-decr", 1.5)],
        "legLength_max": [t("legs/measure-upperleg-height-incr", 1.5), t("legs/measure-lowerleg-height-incr", 1.5)],
        "legLength_min": [t("legs/measure-upperleg-height-decr", 1.5), t("legs/measure-lowerleg-height-decr", 1.5)],
    }
    if sex == "female" and breast is not None:
        # WP12: breasts have their own keys; the chest keys are the ribcage / torso control (no cup
        # size, breast growth mostly removed by BreastOp.relief in build_keys.final)
        for k in ("chest_max", "chest_min"):
            R[k] = [(n, d, CHEST["fem_caps"].get(n, c)) for n, d, c in R[k] if n not in CHEST["fem_drop"]]
        # WP14: the female ribcage key is a designed width / depth field (MakeHuman's fat and torso targets made a
        # barrel over the waist, a crease under the breasts and flank bulges); chest_min keeps the WP12 recipe
        R["chest_max"] = [("ribcage [WP14 width + depth]", breast.Drib, BREAST["rib"]["cap"])]
        # WP14: designed breast fields (breast_max calibrated on its projection in build_keys)
        R["breast_max"] = [("breast design max [WP14, P %.1f cm]" % (100 * breast.par["max"]["P"]), breast.Dmax, 1.0)]
        R["breast_min"] = [("breast design min [WP14]", breast.Dmin, 1.0)]
    elif sex == "female":
        R["chest_max"].append(("cupsize=1", big_cup, CHEST["cup_cap"]))
        R["chest_min"].append(("cupsize=0", small_cup, 1.0))
    else:
        # WP10 male: bust-circ and torso depth pointed the front into a cone at the nipples once
        # the back no longer takes a share; broad fat + under-bust + width only
        R["chest_max"] = [c for c in R["chest_max"] if not c[0].startswith(("torso/measure-bust-circ", "torso/torso-scale-depth"))]
    return R


def chest_guard(D, G, sex):
    """WP10 back guard of the chest keys: on the upper back (mask G) the front-back (y) part of the
    key's offset is soft-clipped to +-limit (L tanh(d / L)): the back may fill out a little, evenly,
    but cannot grow a hump; elsewhere the field is unchanged. Applied to the whole key field (so
    the calibration measures it). Helpers (joint cubes) are left as they are."""
    D = np.array(D, dtype=np.float64)
    L = CHEST["back_limit"][sex]
    dy = D[:NB, 1]
    D[:NB, 1] = (1 - G) * dy + G * L * np.tanh(dy / L)
    return D


def ribcage_field(body, Vb, tape, s, p):
    """WP14 female chest_max direction field (pre-scale units, peak ~0.1 m): see BREAST["rib"]."""
    V = Vb[:NB]
    z = V[:, 2] - V[:, 2].min()
    H = tape.L["heights"]
    zw, zc, zU, zsh = H["waist"], H["chest"], H["underbust"], tape.L["shoulderZ"]
    trunk = body.regions["torso"] > 0.5
    bins = np.round(z / 0.02).astype(int)
    yc = np.zeros(bins.max() + 2)
    for b in np.unique(bins[trunk]):
        sel = trunk & (bins == b)
        yc[b] = 0.5 * (V[sel, 1].min() + V[sel, 1].max())
    rel = V[:, 1] - body.smooth(yc[bins], 6)
    th = np.arctan2(np.abs(V[:, 0]), -rel)                      # 0 front, pi back
    sx = np.sin(th) ** p["px"] * (1 - p["back"] * smoothstep(0.5 * np.pi, np.pi, th))
    fy = np.clip(np.cos(th), 0, 1) ** p["py"]
    Tl = smootherstep(zw + p["lo0"], zc + p["lo1"], z) * (1 - smootherstep(zc + p["up0"], zsh + p["up1"], z))
    Tf = smootherstep(zw + p["lo0"], zU + p["flo1"], z) * (1 - smootherstep(zc + p["fup0"], zsh + p["fup1"], z))
    t = body.smooth(body.regions["torso"], p["trunk_smooth"])     # the arm root follows a little (no step at the armpit)
    D = np.zeros((body.n, 3))
    D[:NB, 0] = 0.1 * np.sign(V[:, 0]) * sx * Tl * t
    D[:NB, 1] = -0.1 * p["fr"] * fy * Tf * t
    D[:NB] = body.smooth(D[:NB], p["smooth"]) / s
    return D


class BreastOp:
    """Round 5 / WP12, round 6 / WP14 (female): breast keys and the chest keys' breast relief.

    WP14 design (all on the scaled, floored Basis, metres):
    - Frame: cylinder coordinates about a vertical axis on the midplane `axis_behind` behind the nipple:
      theta (0 = front, + = body's left), a = theta * arc_r, z. Projection direction field
      E = horizontal at kdir * theta (smooth across the midline, ~20 deg outward at the nipple).
    - Chest wall under the Basis breast (zone = MakeHuman cup-target region): a polynomial r(theta, z)
      (even in theta) fitted on the chest around the breasts, plus the harmonic fill of its residual, so
      it is exact on the zone boundary. h0 = Basis height above it along E; B = h0 with the areola filled
      (the nipple / areola relief h0 - B is kept by every key).
    - Design height H (per breast, mirrored, summed): footprint ellipse about (a_c, b_c) with radii
      medial / lateral / up / down (upper pole leaning medially by `tilt`), profile (1 - rho^m)^n with
      n, m blended from the upper-pole values (soft C1 blend into the chest) to the fold-side values
      (round lower pole, defined fold) by the direction cosine; optional drape (valley between the upper
      poles filled with a smoothed copy above the cleavage), soft max with B (never below the Basis).
    - Key field D = (H - B) E, sag = -sag * H^2 / P in z, times the support (C2 ramp from the underbust
      tape, arm guard, front), lightly smoothed inside the support, symmetrised. breast_max: P is
      calibrated (secant) on the real breast measurement; breast_min: the min design scaled by the key
      solve. Helpers / joint cubes: 0.
    - Relief (female chest keys, WP12): D -> D - (1 - relief) M (D - H(D)), H = harmonic fill of D over
      the breast region from its surroundings: the breasts ride on the ribcage."""

    def __init__(self, body, Vb, tape, w, mu, s=1.0):
        V = Vb[:NB]
        L = tape.L
        z = V[:, 2] - V[:, 2].min()
        nip = V[body.fixed_idx["nipple"]]
        self.zU, self.zF = L["heights"]["underbust"], L["breastFoldZ"]
        self.body, self.s = body, s
        cup = body.macro_V(macro_info("female", weight=w, muscle=mu, cupsize=1.0)) - \
            body.macro_V(macro_info("female", weight=w, muscle=mu, cupsize=0.0))
        mag = np.linalg.norm(cup[:NB], axis=1)
        p = np.percentile(mag[mag > 1e-5], 99)
        # WP12 relief region (chest keys)
        m = smoothstep(BREAST["mag"][0], BREAST["mag"][1], mag / p)
        m *= smoothstep(nip[1] + BREAST["front"][0], nip[1] + BREAST["front"][1], V[:, 1])
        m = np.clip(body.smooth(m, BREAST["mask_smooth"]), 0, 1)
        mr = smoothstep(0.0, BREAST["relief_sat"], body.smooth(m, BREAST["relief_grow"]))
        self.Mr = 0.5 * (mr + mr[body.mirror[:NB]])
        self.Mr[self.Mr < 1e-3] = 0.0
        self.Rr, self.bndr, self.Hr = self._harmonic(body, self.Mr)
        # ---- WP14 frame
        mir = body.mirror[:NB]
        r, c = body.adj
        yA = nip[1] + BREAST["axis_behind"]
        th = np.arctan2(V[:, 0], -(V[:, 1] - yA))
        self.th, self.z, self.a = th, z, th * BREAST["arc_r"]
        self.zn, self.an = nip[2] - V[:, 2].min(), float(np.arctan2(abs(nip[0]), -(nip[1] - yA))) * BREAST["arc_r"]
        kd = BREAST["kdir"]
        self.E = np.stack([np.sin(kd * th), -np.cos(kd * th), np.zeros(NB)], 1)
        front = V[:, 1] < yA + 0.02
        zone = (mag / p > BREAST["zone_thr"]) & front & (z > self.zF - 0.004)
        for _ in range(BREAST["zone_grow"]):
            zone |= (np.bincount(r, weights=zone[c].astype(float), minlength=NB) > 0) & front & (z > self.zF - 0.004)
        zone |= zone[mir]
        free = np.nonzero(zone)[0]
        rad = np.hypot(V[:, 0], V[:, 1] - yA)
        self.rad = rad
        win = front & (np.abs(th) < 1.35) & (z > self.zU - 0.05) & (z < self.zn + BREAST["wall_top"]) & \
            (body.regions["arm"] < 0.3) & ~zone
        zz, dg = (z - self.zn) / 0.12, BREAST["wall_deg"]
        terms = [(i, j) for i in range(0, dg + 1, 2) for j in range(dg + 1) if i + j <= dg]
        Pm = np.stack([th ** i * zz ** j for i, j in terms], 1)
        coef = np.linalg.lstsq(Pm[win], rad[win], rcond=None)[0]
        rpoly = Pm @ coef
        res = (rad - rpoly)[:, None]
        rw = np.where(zone, rpoly + _bifill(np.repeat(res, 3, 1), free, body.adj, 1)[:, 0], rad)
        h0 = (rad - rw) / np.cos(th - kd * th)
        areola = np.nonzero(np.minimum(np.linalg.norm(V - nip, axis=1),
                                       np.linalg.norm(V - nip * [-1, 1, 1], axis=1)) < BREAST["areola_r"])[0]
        B = _bifill(np.repeat(h0[:, None], 3, 1), areola, body.adj, 2)[:, 0]
        B[~zone] = 0.0
        self.B, self.zone = B, zone
        # support
        st = L["underbustStrip"]["edges"]
        self.zS = float(V[st.ravel(), 2].max() - V[:, 2].min())     # top of the tape's mesh edges
        vert = smootherstep(self.zS + BREAST["ramp"][0], self.zS + BREAST["ramp"][1], z)
        g0, g1, gn = BREAST["arm_guard"]
        ag = 1 - smoothstep(g0, g1, body.smooth(body.regions["arm"], gn))
        fr = smoothstep(yA + 0.03, yA - 0.01, V[:, 1]) * (np.abs(th) < 1.5)
        fr = body.smooth(fr, 3) * (V[:, 1] < yA + 0.03)
        sup = vert * ag * fr
        self.sup = 0.5 * (sup + sup[mir])
        self.M = np.where(self.sup > 1e-4, self.sup, 0.0)      # breast keys move nothing where M == 0
        self.par = {k: dict(BREAST[k]) for k in ("max", "min")}
        self.Drib = ribcage_field(body, Vb, tape, s, BREAST["rib"])
        self.Dmax = self.field(self.par["max"])
        self.Dmin = self.field(self.par["min"])
        self.M = np.where((np.abs(self.Dmax[:NB]).sum(1) + np.abs(self.Dmin[:NB]).sum(1)) > 0, self.M, 0.0)
        self.h0nip = float(h0[body.fixed_idx["nipple"]])
        log("  breast (WP14): fold %.1f cm, underbust tape %.1f cm, nipple %.1f cm; Basis breast %.1f cm over the "
            "fitted wall (zone %d vertices); key support %d vertices"
            % (100 * self.zF, 100 * self.zU, 100 * self.zn, 100 * self.h0nip, len(free), int((self.M > 0).sum())))

    def design(self, p):
        """Height field (m) along E, both breasts."""
        a, z = self.a, self.z
        H = np.zeros(NB)
        self.Tz, self.Ta = np.zeros(NB), np.zeros(NB)
        bc = self.zn + p["db"]
        Rd = p["Rd"] if p["Rd"] > 0 else bc - self.zS + p["Rd"]      # Rd <= 0: footprint bottom on the fixed fold row
        for sgn in (1, -1):
            dv = z - bc
            ac = sgn * (self.an + p["da"]) - sgn * p["tilt"] * np.maximum(dv, 0)
            du = (a - ac) * sgn                                       # + = lateral
            u = du / np.where(du > 0, p["Rl"], p["Rm"])
            v = dv / np.where(dv > 0, p["Ru"], Rd)
            rho = np.sqrt(u * u + v * v)
            cosv = np.where(rho > 1e-9, v / np.maximum(rho, 1e-9), 0.0)
            low = smoothstep(p["low"][0], p["low"][1], cosv)
            up = np.clip(1 - rho ** p["m_up"], 0, 1) ** p["n_up"]
            if p.get("angle"):
                # fold side = an ellipsoid sampled by polar angle: a vertex at footprint radius rho moves out
                # to sin(rho pi / 2) and gets the height cos(rho pi / 2): the underside is a round curve
                # into the fold with rows spread over it (uniform rows in z gave a flat shelf)
                rr = np.minimum(rho, 1.0)
                lowp = np.cos(0.5 * np.pi * rr) ** p["q_low"]
                k = np.where((rho > 1e-9) & (rho < 1), (rr + low * (np.sin(0.5 * np.pi * rr) - rr)) / np.maximum(rho, 1e-9) - 1, 0.0)
                self.Tz += k * dv * (dv < 0)
                self.Ta += k * (a - ac) * (dv < 0)
                prof = (1 - low) * up + low * lowp
            else:
                n = p["n_up"] + (p["n_low"] - p["n_up"]) * low
                m = p["m_up"] + (p["m_low"] - p["m_up"]) * low
                prof = np.clip(1 - rho ** m, 0, 1) ** n
            H += p["P"] * prof
        if p.get("H_smooth"):
            H = self.body.smooth(H, p["H_smooth"])          # rounds the footprint edge (no crease on the upper chest)
        if p.get("drape", 0):
            Hs = self.body.smooth(H, p["drape_it"])
            fw = smoothstep(bc + p["drape_z"][0], bc + p["drape_z"][1], z) * smoothstep(0.9 * self.an, 0.0, np.abs(a))
            H = H + p["drape"] * fw * np.maximum(0, Hs - H)
        if p.get("keep_basis"):
            e = BREAST["keep_eps"]
            H = 0.5 * (H + self.B + np.sqrt((H - self.B) ** 2 + e * e)) - 0.5 * e
        return H

    def field(self, p):
        """Full-mesh offset field (pre-scale units, like the MakeHuman targets) of the design p."""
        body = self.body
        H = self.design(p)
        D = (H - self.B)[:, None] * self.E
        D[:, 2] -= p["sag"] * H * H / max(p["P"], 1e-6)
        if p.get("angle"):
            D[:, 2] += self.Tz
            dth = self.Ta / BREAST["arc_r"]
            D[:, 0] += self.rad * np.cos(self.th) * dth
            D[:, 1] += self.rad * np.sin(self.th) * dth
        D *= self.sup[:, None]
        D = body.smooth(D, BREAST["post_smooth"]) * (self.M > 0)[:, None]
        D = 0.5 * (D + D[body.mirror[:NB]] * np.array([-1.0, 1.0, 1.0]))
        out = np.zeros((body.n, 3))
        out[:NB] = D / self.s
        return out

    def calibrate(self, meas, target, tol=0.05):
        """breast_max: secant on the projection P so that meas(field) = target (cm)."""
        p = self.par["max"]
        f = lambda x: meas(self.field({**p, "P": x})) - target  # noqa: E731
        x0, x1 = 0.8 * p["P"], p["P"]
        f0, f1 = f(x0), f(x1)
        for _ in range(10):
            if abs(f1) < tol or abs(f1 - f0) < 1e-9:
                break
            x0, f0, x1 = x1, f1, x1 - f1 * (x1 - x0) / (f1 - f0)
            f1 = f(x1)
        p["P"] = float(x1)
        self.Dmax = self.field(p)
        assert (np.abs(self.Dmax[:NB]).sum(1)[self.M == 0] == 0).all()
        log("  breast (WP14): breast_max projection P = %.2f cm (breast %.2f cm)" % (100 * x1, f1 + target))

    @staticmethod
    def _harmonic(body, mask):
        """Harmonic (uniform Laplacian) fill operator over {mask > 0}, Dirichlet data on its outside
        neighbours: returns (region indices, boundary indices, H) with x_region = H @ x_boundary."""
        R = np.nonzero(mask > 0)[0]
        pos = -np.ones(NB, int)
        pos[R] = np.arange(len(R))
        r, c = body.adj
        sel = pos[r] >= 0
        bnd = np.unique(c[sel & (pos[c] < 0)])
        bpos = -np.ones(NB, int)
        bpos[bnd] = np.arange(len(bnd))
        A = np.zeros((len(R), len(R)))
        Bm = np.zeros((len(R), len(bnd)))
        for a, b in zip(r[sel], c[sel]):
            A[pos[a], pos[a]] += 1
            if pos[b] >= 0:
                A[pos[a], pos[b]] -= 1
            else:
                Bm[pos[a], bpos[b]] += 1
        return R, bnd, np.linalg.solve(A, Bm)

    def relief(self, D, ext="max"):
        D = np.array(D, dtype=np.float64)
        Hd = self.Hr @ D[self.bndr]
        diff = D[self.Rr] - Hd
        D[self.Rr] -= (1 - BREAST["relief"][ext]) * self.Mr[self.Rr, None] * diff
        return D


def breast_isolation(body, Vb, key_V, tape, breast, back):
    """WP12 report: per breast key, max vertex move outside the mask (cm), back-surface move
    ([backward, forward] cm, the WP10 back-surface set) and the change of underbust / waist /
    shoulderWidth / upperArm (cm)."""
    base = tape(Vb)
    ub0 = 100 * M.underbust_circumference(Vb[:NB], tape.L["underbustStrip"])
    out = {}
    for k in ("breast_min", "breast_max"):
        V = key_V[k]
        mv = np.linalg.norm(V[:NB] - Vb[:NB], axis=1)
        m = tape(V)
        ub = 100 * M.underbust_circumference(V[:NB], tape.L["underbustStrip"])
        out[k] = {"maxMoveCm": round(100 * float(mv.max()), 2),
                  "maxMoveOutsideMaskCm": round(100 * float(mv[breast.M == 0].max()), 5),
                  "maxHelperMoveCm": round(100 * float(np.linalg.norm(V[NB:] - Vb[NB:], axis=1).max()), 5),
                  "backMoveCm": back[k],
                  "effectCm": {"underbust": round(ub - ub0, 3),
                               **{q: round(float(m[q] - base[q]), 3) for q in ("waist", "shoulderWidth", "upperArm", "hips", "height")}}}
    return out


def solve_scalar(f, target, x1=1.0, tol=KEY_TOL, lo=0.0, hi=None):
    """Secant search for f(x) = target, starting from 0 (f(0) known) and x1."""
    f0 = f(0.0)
    xa, fa = 0.0, f0
    xb, fb = x1, f(x1)
    for _ in range(12):
        if abs(fb - target) < tol:
            return xb, fb
        if abs(fb - fa) < 1e-9:
            break
        xn = xb + (target - fb) * (xb - xa) / (fb - fa)
        xn = max(lo, xn)
        if hi is not None:
            xn = min(hi, xn)
        xa, fa = xb, fb
        xb, fb = xn, f(xn)
    return xb, fb


def mix_with_caps(comps, need, resid, tol=KEY_TOL):
    """Minimum-norm weights a_i (sum (a_i/cap_i)^2 minimal) with sum a_i g_i = need, with an
    active set that pins components at their cap; if every component is pinned, all are
    scaled together beyond their caps (reported as maxCapUse > 1). The linear estimate is then
    corrected by a secant search on the true measurement (resid(weights) -> cm error)."""
    caps = np.array([c for n, d, c, g in comps])
    g = np.array([g for n, d, c, g in comps])

    def solve(need):
        free = np.ones(len(comps), bool)
        a = np.zeros(len(comps))
        for _ in range(len(comps) + 1):
            rest = need - (a[~free] * g[~free]).sum()
            u = caps[free] ** 2 * g[free]
            a[free] = u * rest / (u * g[free]).sum() if free.any() else 0
            over = free & (np.abs(a) > caps)
            if not over.any():
                return a
            a[over] = np.sign(a[over]) * caps[over]
            free &= ~over
            if not free.any():
                return a * need / (a * g).sum()
        return a

    # secant on the requested change so the true (non-linear) measurement hits the target
    x0, r0 = need, resid(solve(need))
    if abs(r0) < tol:
        return solve(need)
    x1 = need - r0
    r1 = resid(solve(x1))
    for _ in range(10):
        if abs(r1) < tol or abs(r1 - r0) < 1e-9:
            break
        x0, r0, x1 = x1, r1, x1 - r1 * (x1 - x0) / (r1 - r0)
        r1 = resid(solve(x1))
    return solve(x1)


def thigh_contact(Vb, V, crotch_z, x0=0.012, xmin=0.003):
    """Keep the inner thighs from crossing the midline: below the crotch, the distance of a
    vertex from the x = 0 plane (on its own side) is softly compressed into [xmin, x0]. The map is
    applied to Basis and key alike and only the difference is used, so untouched vertices stay
    untouched (thighs may touch, but they flatten against each other instead of passing through)."""
    def f(P, side):
        P = P.copy()
        u = side * P[:, 0]
        m = u < x0
        k = x0 - xmin
        P[m, 0] = side[m] * (x0 - k * np.tanh((x0 - u[m]) / k))
        return P
    sel = np.nonzero((Vb[:NB, 2] < crotch_z) & (np.abs(Vb[:NB, 0]) > 0.0005))[0]
    side = np.sign(Vb[sel, 0])
    out = V.copy()
    out[sel] = Vb[sel] + f(V[sel], side) - f(Vb[sel], side)
    return out


def build_keys(body, pre, s, w, mu, face=None, head=None, only=None, nip=None):
    """Returns {key: final full-mesh positions (floored)} and per-key info. `pre` is the final Basis
    (round 6: head breadth calibrated, then sealed). With `face` (SealOp), every key offset field goes
    through the seal's linear map (SealOp.delta), so no key can reopen an eye or the mouth. With
    `head`, the head-size keys are the uniform head scale (HeadOp.size_field) on the sealed Basis."""
    Vb = floored(s * pre)
    tape = Tape(body, Vb)
    base = tape(Vb)
    masks = region_masks(body, Vb, tape)
    rows = RIG.transfer_rows(Vb, body.groups, RIG.weights())
    breast = BreastOp(body, Vb, tape, w, mu, s) if body.sex == "female" else None

    def helper_mask(m):
        """Body-vertex scalar field -> value at each joint helper vertex (skin-weight ring)."""
        return RIG.transfer(rows, np.repeat(m[:, None], 3, 1), len(Vb))[:, 0]
    if breast is not None and (only is None or "breast_max" in only):
        # WP14: calibrate the designed breast_max on its projection (the key solve then only fine-tunes)
        crotch0 = base["legLength"] / 100.0
        breast.calibrate(lambda D: tape(thigh_contact(Vb, floored(s * (pre + (face.delta(D) if face is not None else D))),
                                                      crotch0))["breast"], RANGES["female"]["breast"][2])
    recipes = key_recipes(body, w, mu, masks, helper_mask, breast)
    if head is not None:
        hm = head.rigid_mask(pre)
        head_core = np.nonzero(hm >= 0.999)[0]
        U = head.size_field(pre)
        recipes["headWidth_min"] = [("uniform head scale down [pivot, jaw-plane blend]", -U, HEAD_SIZE["cap"])]
        recipes["headWidth_max"] = [("uniform head scale up [pivot, jaw-plane blend]", U, HEAD_SIZE["cap"])]
    crotch = base["legLength"] / 100.0
    keys, info = {}, {}
    for kname in (only or key_names_of(body.sex)):
        sid, ext = kname.rsplit("_", 1)
        target = RANGES[body.sex][sid][0 if ext == "min" else 2]
        need = target - base[sid]

        def final(D):
            if sid == "chest":
                if breast is not None:
                    D = breast.relief(D, ext)
                D = chest_guard(D, masks["backGuard"], body.sex)
            if head is not None and sid != "headWidth":
                # WP13: body keys keep the head rigid: above the jaw plane only their rigid translation
                # of the head survives (leg keys lift it); fat fields diffused up the neck stop at the jaw
                rig_ = np.median(D[head_core], 0)
                D = D - hm[:, None] * (D - rig_)
            if face is not None and sid != "headWidth":
                D = face.delta(D)
            Vk_ = thigh_contact(Vb, floored(s * (pre + D)), crotch)
            if nip and sid != "headWidth":
                Vk_ = np.array(Vk_, dtype=np.float64)
                Vk_[:NB] = nipple_cap(body, Vk_[:NB])   # every finished key shape gets the same smooth apex
            return Vk_

        def meas(D):
            return tape(final(D))[sid]

        # sensitivities at half cap, then the minimum-norm mix a_i ~ cap_i^2 * g_i
        comps = []
        for name, d, cap in recipes[kname]:
            d = body.symmetrize(d)
            if sid in LENGTH_SMOOTH:
                # MakeHuman's segment-length targets leave a crease where they hand over from
                # 'moved' to 'fixed' once pushed past ~1; diffusing the (mostly constant)
                # field removes it without changing the rigid parts
                d = d.copy()
                if sid == "legLength":
                    # keep only MakeHuman's vertical stretch profile: the targets' sideways
                    # components make the shortened thigh bulge and end in a step at the knee
                    d[:, :2] = 0.0
                d[:NB] = body.smooth(d[:NB], LENGTH_SMOOTH[sid])
            g = (meas(0.5 * cap * d) - base[sid]) / (0.5 * cap)
            if g * need > 1e-3:
                comps.append((name, d, cap, g))
        weights = mix_with_caps(comps, need, lambda wts: meas(sum(x * d for (n, d, c, g), x in zip(comps, wts))) - target,
                                tol=HEAD_TOL[1] if sid == "headWidth" else KEY_TOL)
        D = body.symmetrize(sum(x * d for (n, d, c, g), x in zip(comps, weights)))
        Vk = final(D)
        weights = {n: x for (n, d, c, g), x in zip(comps, weights)}
        keys[kname] = Vk
        allm = tape(Vk)
        info[kname] = {"target": target, "measured": float(allm[sid]),
                       "crossTalk": {k: round(float(allm[k] - base[k]), 2) for k in ids_of(body.sex)},
                       "weights": {n: round(float(x), 4) for n, x in weights.items()},
                       "maxCapUse": float(max(abs(weights[n]) / cap for n, d, cap, g in comps))}
        log("  %-18s target %6.1f measured %7.2f  %s" % (
            kname, target, info[kname]["measured"],
            " ".join("%s=%.2f" % (n.split("/")[-1], x) for n, x in weights.items())))
    return keys, info, tape, base, pre, breast


# =========================================================================== Blender object
def make_object(body, Vb, key_V):
    """Turn the MPFB human into the export mesh: bake, fit MPFB's built-in rig + skin weights to
    the final Basis (round 3, WP6), delete helpers + joint cubes (MPFB's ExportService), write the
    Basis and the 16 shape keys, material, smooth shading. Returns (mesh object, armature)."""
    from bl_ext.blender_org.mpfb.services.exportservice import ExportService
    obj = body.obj
    for mod in list(obj.modifiers):
        obj.modifiers.remove(mod)
    if obj.data.shape_keys:
        TargetService.bake_targets(obj)
    me = obj.data
    # WP6: the full mesh (helpers + joint cubes) at the final Basis, so MPFB's rig fit reads the
    # joint cubes where they are for this body
    me.vertices.foreach_set("co", Vb.ravel())
    me.update()
    arm = HumanService.add_builtin_rig(obj, RG.RIG_NAME, import_weights=True)
    arm.name = arm.data.name = "Armature"
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    ExportService._delete_vertex_group(obj, "HelperGeometry")
    ExportService._delete_vertex_group(obj, "JointCubes")
    assert len(me.vertices) == NB, "expected %d body vertices, got %d" % (NB, len(me.vertices))
    bones = {b.name for b in arm.data.bones}
    for vg in list(obj.vertex_groups):           # keep only the bone weight groups
        if vg.name not in bones:
            obj.vertex_groups.remove(vg)
    assert len(obj.vertex_groups) == len(bones)
    for name in [a.name for a in me.attributes if not a.name.startswith(".") and a.name not in ("position",)]:
        try:
            me.attributes.remove(me.attributes[name])
        except Exception:  # noqa: BLE001  (built-in attributes cannot be removed)
            pass
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    me.vertices.foreach_set("co", Vb[:NB].ravel())
    obj.name = "Mannequin"
    me.name = "Mannequin"
    obj.location = (0, 0, 0)
    obj.shape_key_add(name="Basis", from_mix=False)
    for k in key_names_of(body.sex):
        kb = obj.shape_key_add(name=k, from_mix=False)
        kb.data.foreach_set("co", key_V[k][:NB].ravel())
        kb.slider_min, kb.slider_max = 0.0, 1.25
        kb.value = 0.0          # new keys start at 1.0 in Blender 5.x; glTF default weights = 0
    for p in me.polygons:
        p.use_smooth = True
    me.materials.clear()
    me.materials.append(make_material())
    # properties MPFB stored on the object would end up in glTF extras; drop them
    for o in (obj, arm):
        for k in list(o.keys()):
            del o[k]
    return obj, arm


def make_material():
    mat = bpy.data.materials.get("MannequinMat") or bpy.data.materials.new("MannequinMat")
    if mat.node_tree is None:
        mat.use_nodes = True
    lin = [(c / 255.0) / 12.92 if c / 255.0 <= 0.04045 else ((c / 255.0 + 0.055) / 1.055) ** 2.4
           for c in MAT_SRGB]
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*lin, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.75
    bsdf.inputs["Metallic"].default_value = 0.0
    mat.diffuse_color = (*lin, 1.0)
    mat.roughness = 0.75
    mat.metallic = 0.0
    return mat


def export_glb(obj, arm, path):
    """Skinned GLB (Blender's exporter writes mesh, morphs, JOINTS_0/WEIGHTS_0); the joint nodes
    are then rewritten to the world-aligned convention by rig.finalize_skin."""
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    arm.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True,
        export_apply=False, export_yup=True,
        export_morph=True, export_morph_normal=True, export_morph_tangent=False,
        export_try_sparse_sk=True,
        export_normals=True, export_texcoords=False, export_materials="EXPORT",
        export_animations=False, export_skins=True, export_extras=False,
        export_influence_nb=4, export_all_influences=False, export_def_bones=False,
        export_rest_position_armature=True,
        export_draco_mesh_compression_enable=False,
    )


# =========================================================================== renders
def setup_render_scene(height_px=1200):
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_WORKBENCH"
    sh = sc.display.shading
    sh.light = "STUDIO"
    sh.studio_light = "outdoor.sl" if "outdoor.sl" in [l.name for l in bpy.context.preferences.studio_lights] else sh.studio_light
    sh.color_type = "SINGLE"
    sh.single_color = (0.80, 0.80, 0.78)
    sh.show_specular_highlight = True
    # mild screen-space curvature shading: shows dents / ridges without turning every
    # HM08 edge loop into a dark line (strong world-space cavity did that on the forearms)
    sh.show_cavity = True
    sh.cavity_type = "SCREEN"
    sh.curvature_ridge_factor = 0.6
    sh.curvature_valley_factor = 0.6
    sh.show_shadows = False
    world = bpy.data.worlds.new("Backdrop")
    world.color = (0.30, 0.31, 0.34)
    sc.world = world
    sc.display.render_aa = "16"
    sc.render.resolution_y = height_px
    sc.render.resolution_x = int(height_px * 1.45)
    sc.render.resolution_percentage = 100
    sc.render.film_transparent = False
    sc.view_settings.view_transform = "Standard"
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGB"
    sc.render.image_settings.compression = 15
    cam_data = bpy.data.cameras.new("Cam")
    cam_data.type = "ORTHO"
    cam = bpy.data.objects.new("Cam", cam_data)
    sc.collection.objects.link(cam)
    sc.camera = cam
    return cam


class Renderer:
    """Front / side (left profile) / back views of the mesh in one image (linked duplicates
    share the mesh, so shape-key values apply to all three)."""

    def __init__(self, obj):
        self.obj = obj
        self.cam = setup_render_scene()
        self.views = []
        sc = bpy.context.scene
        for i, rz in enumerate((0.0, -np.pi / 2, np.pi)):
            o = obj if i == 0 else bpy.data.objects.new("view%d" % i, obj.data)
            if i:
                sc.collection.objects.link(o)
            o.rotation_euler = (0, 0, rz)
            self.views.append(o)

    def render(self, weights, path, stature_m=None):
        """Render the three views; the layout is fitted to the morphed (and scaled) mesh."""
        kb = self.obj.data.shape_keys.key_blocks
        for k in kb[1:]:
            k.value = weights.get(k.name, 0.0)
        bpy.context.view_layer.update()
        dg = bpy.context.evaluated_depsgraph_get()
        me = self.obj.evaluated_get(dg).to_mesh()
        co = np.empty(len(me.vertices) * 3)
        me.vertices.foreach_get("co", co)
        self.obj.evaluated_get(dg).to_mesh_clear()
        co = co.reshape(-1, 3) * np.array(self.views[0].scale)
        width = co[:, 0].max() - co[:, 0].min()
        depth = co[:, 1].max() - co[:, 1].min()
        height = co[:, 2].max()
        gap = 0.12
        slots = [width, depth, width]
        total = sum(slots) + 2 * gap
        centres = [0.5 * (co[:, 0].max() + co[:, 0].min()), 0.5 * (co[:, 1].max() + co[:, 1].min()),
                   -0.5 * (co[:, 0].max() + co[:, 0].min())]   # view-space centre after rotation
        x = -total / 2
        for o, w, c in zip(self.views, slots, centres):
            o.location = (x + w / 2 - c, 0, 0)
            x += w + gap
        aspect = bpy.context.scene.render.resolution_x / bpy.context.scene.render.resolution_y
        H = max(2.08, height * 1.08, total * 1.04 / aspect)
        cam = self.cam
        cam.data.ortho_scale = H * aspect
        cam.location = (0, -10, H / 2 - 0.03)
        cam.rotation_euler = (np.pi / 2, 0, 0)
        bpy.context.scene.render.filepath = path
        bpy.ops.render.render(write_still=True)


class HeadCam:
    """Round 6 / WP13 head review renders (EEVEE, own scene, orthographic). Two light set-ups:
    'viewer' = the web viewer's lights (src/scene.js: key from the front right high, weak fill from the
    left, rim from behind; glTF -> Blender (x, -z, y)), fixed in the world; 'raking' = a strong grazing key
    from the upper side of each view (relative to the camera) and a faint fill, which shows dents and seams.
    View (yaw, pitch) in degrees: yaw 0 = front, -90 = the body's right profile; pitch > 0 from above."""

    VIEWER = [((2.6, -1.9, 3.2), 3.2), ((-2.8, -1.4, 1.6), 0.5), ((-0.8, 3.2, 2.8), 1.2)]

    def __init__(self, polys):
        self.polys = polys
        sc = bpy.data.scenes.new("WP13Head")
        sc.render.engine = "BLENDER_EEVEE"
        try:
            sc.eevee.taa_render_samples = 64
        except AttributeError:
            pass
        sc.view_settings.view_transform = "Standard"
        sc.render.image_settings.file_format = "PNG"
        sc.render.image_settings.color_mode = "RGB"
        w = bpy.data.worlds.new("WP13World")
        w.use_nodes = True
        w.node_tree.nodes["Background"].inputs[0].default_value = (0.32, 0.32, 0.31, 1)
        w.node_tree.nodes["Background"].inputs[1].default_value = 0.6
        sc.world = w
        cd = bpy.data.cameras.new("WP13Cam")
        cd.type = "ORTHO"
        self.cam = bpy.data.objects.new("WP13Cam", cd)
        sc.collection.objects.link(self.cam)
        sc.camera = self.cam
        self.sc = sc
        self.lights = []

    def _lights(self, mode, camdir):
        import mathutils
        for o in self.lights:
            bpy.data.objects.remove(o)
        self.lights = []
        if mode == "viewer":
            L = self.VIEWER
        else:
            right = np.cross(camdir, [0.0, 0.0, 1.0])
            right /= np.linalg.norm(right)
            L = [(tuple(-0.35 * camdir + 0.85 * right + 0.55 * np.array([0, 0, 1.0])), 4.0),
                 (tuple(-0.2 * camdir - 0.6 * right - 0.3 * np.array([0, 0, 1.0])), 0.25)]
        for i, (pos, e) in enumerate(L):
            ld = bpy.data.lights.new("WP13L%d" % i, "SUN")
            ld.energy = e
            ld.angle = np.radians(8)
            ld.use_shadow = False
            o = bpy.data.objects.new("WP13L%d" % i, ld)
            self.sc.collection.objects.link(o)
            o.rotation_euler = mathutils.Vector([-x for x in pos]).to_track_quat("-Z", "Y").to_euler()
            self.lights.append(o)

    def tiles(self, V, views, center, size, px, mode):
        """Render V (body vertices, Blender metres) from each view; returns a list of (px, px, 4) arrays
        (rows from the top)."""
        import mathutils
        me = bpy.data.meshes.new("wp13head")
        me.from_pydata([tuple(v) for v in V], [], [tuple(p) for p in self.polys])
        for p in me.polygons:
            p.use_smooth = True
        me.materials.append(make_material())
        o = bpy.data.objects.new("wp13head", me)
        self.sc.collection.objects.link(o)
        self.sc.render.resolution_x = self.sc.render.resolution_y = px
        self.cam.data.ortho_scale = size
        out = []
        tmp = os.path.join(bpy.app.tempdir or "/tmp", "wp13_tile.png")
        for yaw, pitch in views:
            t, p = np.radians(yaw), np.radians(pitch)
            d = np.array([np.sin(t) * np.cos(p), -np.cos(t) * np.cos(p), np.sin(p)])
            self.cam.location = tuple(np.asarray(center) + 3 * d)
            self.cam.rotation_euler = mathutils.Vector(tuple(-d)).to_track_quat("-Z", "Y").to_euler()
            self._lights(mode, -d)
            bpy.context.view_layer.update()
            self.sc.render.filepath = tmp
            bpy.ops.render.render(write_still=True, scene=self.sc.name)
            img = bpy.data.images.load(tmp, check_existing=False)
            out.append(np.array(img.pixels[:]).reshape(px, px, 4)[::-1].copy())
            bpy.data.images.remove(img)
        os.remove(tmp)
        bpy.data.objects.remove(o)
        bpy.data.meshes.remove(me)
        return out

    @staticmethod
    def save(rows, path, gap=6):
        """rows: list of lists of tiles (rows from the top); stitched with dark gaps."""
        sep = np.array([0.12, 0.12, 0.13, 1.0])
        lines = []
        for row in rows:
            parts = []
            for t in row:
                parts += [t, np.ones((t.shape[0], gap, 4)) * sep]
            lines.append(np.concatenate(parts[:-1], 1))
        Wd = max(l.shape[1] for l in lines)
        lines = [np.concatenate([l, np.ones((l.shape[0], Wd - l.shape[1], 4)) * sep], 1) for l in lines]
        parts = []
        for l in lines:
            parts += [l, np.ones((gap, Wd, 4)) * sep]
        _save_rgba(np.concatenate(parts[:-1], 0), path)

    def remove(self):
        for o in self.lights:
            bpy.data.objects.remove(o)
        bpy.data.scenes.remove(self.sc)


HEAD_VIEWS = [(0, 0), (-35, 0), (-90, 0), (-30, -30), (-20, 55), (-140, 5)]   # front, 3/4, profile, from below, from above, back-3/4


def head_center(V):
    top = V[:, 2].max()
    h = V[V[:, 2] > top - 0.26]
    return np.array([0.0, 0.5 * (h[:, 1].min() + h[:, 1].max()), top - 0.12])


def render_head_reviews(obj, body, sex, docs, face, head, stature, dleg):
    """WP13 head reviews: <sex>-head.png (viewer light) and <sex>-head-raking.png, six views at 900 px;
    <sex>-face-details.png (eye, mouth, nose incl. from below, ear; viewer light, 700 px);
    <sex>-head-variants.png (front / 3/4 / profile at head size min / Basis / max, all-min, all-max and the
    heavy / slim presets with their root scale; 600 px)."""
    hc = HeadCam([list(p.vertices) for p in obj.data.polygons])
    V = _key_positions(obj, {})
    top = V[:, 2].max()
    size = 0.30 * (top / 1.63) ** 0.5
    for mode, suffix in (("viewer", ""), ("raking", "-raking")):
        t = hc.tiles(V, HEAD_VIEWS, head_center(V), size, 900, mode)
        hc.save([t[:3], t[3:]], os.path.join(docs, "%s-head%s.png" % (sex, suffix)))
    # details
    _, tip = _face_points(V)
    mir = body.mirror[:NB]
    eye_c = np.array(face.info["eyeball"]["centre"]) + np.array([0.0, 0.0, V[:, 2].min()])
    rows = [hc.tiles(V, [(25, 0), (40, 25), (10, -20)], (eye_c[0] - 0.003, eye_c[1] - 0.01, eye_c[2]), 0.055, 700, "viewer"),
            hc.tiles(V, [(0, 0), (-30, -15), (-70, 0)], (0.008, tip[1] + 0.01, tip[2] - 0.027), 0.05, 700, "viewer"),
            hc.tiles(V, [(0, -10), (-15, -55), (0, -80)], (0.0, tip[1] + 0.012, tip[2] - 0.004), 0.06, 700, "viewer")]
    ec = V[face.ear_canal & (V[:, 0] < 0)].mean(0) if (face.ear_canal & (V[:, 0] < 0)).any() else V[head.ear & (V[:, 0] < 0)].mean(0)
    rows.append(hc.tiles(V, [(-90, 0), (-60, 0), (-120, 10)], ec, 0.09, 700, "viewer"))
    hc.save(rows, os.path.join(docs, "%s-face-details.png" % sex))
    # variants
    mins = {k: 1.0 for k in BODY_KEYS if k.endswith("_min")}
    maxs = {k: 1.0 for k in BODY_KEYS if k.endswith("_max")}
    cases = [("headWidth_min", {"headWidth_min": 1.0}, 1.0), ("Basis", {}, 1.0), ("headWidth_max", {"headWidth_max": 1.0}, 1.0),
             ("all-min", mins, 1.0), ("all-max", maxs, 1.0)]
    for name in ("short-heavy", "tall-thin"):
        sc_, w = viewer_scale(sex, PRESETS[sex][name], stature, dleg)
        cases.append((name, w, sc_))
    rows = []
    for label, w, sc_ in cases:
        Vk = _key_positions(obj, w) * sc_
        rows.append(hc.tiles(Vk, [(0, 0), (-35, 0), (-90, 0)], head_center(Vk), size * 1.1, 600, "viewer"))
    hc.save(rows, os.path.join(docs, "%s-head-variants.png" % sex))
    hc.remove()
    log("  head reviews (WP13): %s-head.png, -head-raking.png, -face-details.png, -head-variants.png (rows: %s)"
        % (sex, ", ".join(c[0] for c in cases)))


def back_displacement(body, Vb, key_V, L, keys=("chest_max", "chest_min", "waist_max", "waist_min", "hips_max")):
    """WP10 check: back-surface vertices = trunk (not arm) vertices with |x| < 12 cm between the
    waist landmark and 3 cm above the shoulder joint, behind the middle of their 3 cm slice + 2 cm.
    Returns {key: [max backward (Blender +y = glTF -z) move, max forward move]} in cm."""
    V = Vb[:NB]
    z = V[:, 2] - V[:, 2].min()
    zw, shz = L["heights"]["waist"], L["shoulderZ"]
    band = (z > zw) & (z < shz + 0.03) & (np.abs(V[:, 0]) < 0.12) & (body.regions["arm"] < 0.3)
    back = np.zeros(NB, bool)
    for zz in np.arange(zw, shz + 0.03, 0.01):
        sl = band & (np.abs(z - zz) < 0.005)
        wide = band & (np.abs(z - zz) < 0.015)
        if sl.sum() >= 5:
            back |= sl & (V[:, 1] > 0.5 * (V[wide, 1].min() + V[wide, 1].max()) + 0.02)
    out = {}
    for k in keys:
        dy = key_V[k][:NB][back, 1] - V[back, 1]
        out[k] = [round(100 * float(dy.max()), 2), round(100 * float(-dy.min()), 2)]
    return out


def _key_positions(obj, weights):
    kb = obj.data.shape_keys.key_blocks
    n = len(obj.data.vertices)
    B0 = np.empty(n * 3)
    kb["Basis"].data.foreach_get("co", B0)
    V = B0.reshape(-1, 3).copy()
    for k, w in weights.items():
        K = np.empty(n * 3)
        kb[k].data.foreach_get("co", K)
        V += w * (K.reshape(-1, 3) - B0.reshape(-1, 3))
    return V


def render_torso_sheets(obj, F, arm, cases, path_profile, path_views, px=(560, 840), yaws=(0, 40, 90, 140), size=0.62, zc=0.72):
    """WP10 chest review. (1) Pure side views (from the body's left, orthographic, same scale) of
    the torso with the arms removed (faces of vertices with rig arm weight > 0.35), the Basis
    silhouette drawn in red on every panel; (2) torso close-ups of the same cases from the front,
    three-quarter front, side and three-quarter back with the arms. Workbench, separate scene."""
    import math
    import mathutils
    sc0 = bpy.context.window.scene if bpy.context.window else bpy.context.scene
    sc = bpy.data.scenes.new("WP10Torso")
    sc.render.engine = "BLENDER_WORKBENCH"
    sh = sc.display.shading
    sh.light, sh.color_type, sh.single_color = "STUDIO", "SINGLE", (0.8, 0.8, 0.78)
    sh.show_cavity, sh.cavity_type = True, "SCREEN"
    sh.curvature_ridge_factor = sh.curvature_valley_factor = 0.5
    w = bpy.data.worlds.new("WP10TorsoWorld")
    w.color = (0.30, 0.31, 0.34)
    sc.world = w
    sc.display.render_aa = "8"
    sc.view_settings.view_transform = "Standard"
    sc.render.film_transparent = True
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    cd = bpy.data.cameras.new("WP10Cam")
    cd.type = "ORTHO"
    cam = bpy.data.objects.new("WP10Cam", cd)
    sc.collection.objects.link(cam)
    sc.camera = cam
    keepF = F[(arm[F] < 0.35).all(1)]
    Vs = [(lab, _key_positions(obj, wts)) for lab, wts in cases]
    Vb = Vs[0][1]
    top = Vb[:, 2].max()
    tmp = (path_profile or path_views) + ".tmp.png"

    def shot(V, faces, loc, rot, scale, rx, ry):
        me = bpy.data.meshes.new("wp10")
        me.from_pydata([tuple(v) for v in V], [], [tuple(f) for f in faces])
        for p in me.polygons:
            p.use_smooth = True
        o = bpy.data.objects.new("wp10", me)
        sc.collection.objects.link(o)
        cam.location, cam.rotation_euler = loc, rot
        cd.ortho_scale = scale
        sc.render.resolution_x, sc.render.resolution_y = rx, ry
        sc.render.filepath = tmp
        bpy.ops.render.render(write_still=True, scene=sc.name)
        bpy.data.objects.remove(o)
        bpy.data.meshes.remove(me)
        img = bpy.data.images.load(tmp, check_existing=False)
        A = np.array(img.pixels[:]).reshape(ry, rx, 4)[::-1].copy()
        bpy.data.images.remove(img)
        return A
    # (1) side profiles
    z0, z1 = 0.45 * top, 0.93 * top
    if path_profile is None:
        Vs_profile = []
    else:
        Vs_profile = Vs
    ymid = 0.5 * (Vb[:, 1].min() + Vb[:, 1].max())
    rx, ry = px
    tiles = [shot(V, keepF, (3.0, ymid, 0.5 * (z0 + z1)), (math.pi / 2, 0, math.pi / 2), z1 - z0, rx, ry) for _, V in Vs_profile]
    if tiles:
        m0 = tiles[0][:, :, 3] > 0.5
        edge = m0 & ~(np.roll(m0, 1, 0) & np.roll(m0, -1, 0) & np.roll(m0, 1, 1) & np.roll(m0, -1, 1))
        edge |= np.roll(edge, 1, 1)
    bg = np.array([0.30, 0.31, 0.34])
    out = []
    for t in tiles:
        rgb = t[:, :, :3] * t[:, :, 3:4] + bg * (1 - t[:, :, 3:4])
        rgb[edge] = (0.9, 0.12, 0.08)
        out.append(np.dstack([rgb, np.ones(rgb.shape[:2])]))
    if out:
        _save_rgba(np.concatenate(out, 1), path_profile)
    # (2) torso close-ups with arms
    rows = []
    for _, V in Vs:
        c = np.array([0.0, 0.5 * (V[:, 1].min() + V[:, 1].max()), zc * top])
        tl = []
        for yaw in yaws:
            t = math.radians(yaw)
            d = np.array([math.sin(t), -math.cos(t), 0.0])
            rot = mathutils.Vector(tuple(-d)).to_track_quat("-Z", "Y").to_euler()
            A = shot(V, F, tuple(c + 4 * d), rot, size * top / 1.63, 480, 480)
            tl.append(np.dstack([A[:, :, :3] * A[:, :, 3:4] + bg * (1 - A[:, :, 3:4]), np.ones(A.shape[:2])]))
        rows.append(np.concatenate(tl, 1))
    _save_rgba(np.concatenate(rows, 0), path_views)
    os.remove(tmp)
    bpy.data.scenes.remove(sc)


def _save_rgba(A, path):
    """A: (rows from the top, cols, 4) float image."""
    big = A[::-1]
    im = bpy.data.images.new("wp10sheet", big.shape[1], big.shape[0], alpha=False)
    im.pixels.foreach_set(big.ravel().astype(np.float32))
    im.filepath_raw = path
    im.file_format = "PNG"
    im.save()
    bpy.data.images.remove(im)


# =========================================================================== skeleton (round 3)
def skeleton_data(body, Vb, key_V, arm):
    """Rest joint heads + per-key joint displacements (PLAN.md section 12, WP6).

    Joints are MPFB's own strategies (rig.mixamo.json: CUBE = mean of a joint-cube group, MEAN =
    mean of listed vertices) evaluated on the FULL morphed HM08 mesh, as MPFB does when it refits
    a rig to a reshaped human. Each key's full-mesh positions come from the key build: sculpted
    MakeHuman targets (segment lengths, shoulder distance, v-shape, ...) carry their own joint-cube
    offsets, the region-masked macro fat/thin fields carry MakeHuman's macro cube offsets
    attenuated by the mask (key_recipes.masked), and the floor shift of the leg keys is included.
    Returns glTF-space data."""
    g = body.groups
    H0 = RIG.heads(Vb, g)
    hb = np.array([np.array(arm.data.bones[n].head_local) for n in RIG.full])
    err = np.abs(hb - H0).max()
    assert err < 1e-5, "numpy joint strategies differ from MPFB's rig fit (%.2e m)" % err
    log("  rig: MPFB %s, %d bones, numpy strategies == MPFB fit (max %.1e m)" % (RG.RIG_NAME, len(RIG.full), err))
    rows = RIG.transfer_rows(Vb, g, RIG.weights())
    deltas = {}
    for k in key_names_of(body.sex):
        deltas[k] = RG.to_gl(RIG.heads(key_V[k], g) - H0)
        # cross-check: the same joints from body vertices only (ring transfer of the whole key)
        Dk = key_V[k] - Vb
        Dr = Dk.copy()
        Dr[NB:] = 0
        Dr += RIG.transfer(rows, Dk[:NB], len(Dk))
        ring = RG.to_gl(RIG.heads(Vb + Dr, g) - H0)
        e = np.linalg.norm(ring - deltas[k], axis=1)
        mx = np.linalg.norm(deltas[k], axis=1)
        log("  %-18s joint delta max %.2f cm (%s); body-only ring estimate differs mean %.2f max %.2f cm (%s)"
            % (k, 100 * mx.max(), RIG.names[int(np.argmax(mx))], 100 * e.mean(), 100 * e.max(), RIG.names[int(np.argmax(e))]))
    H0g = RG.to_gl(H0)
    bones = [{"name": n, "parent": RIG.names[p] if p >= 0 else None,
              "head": [round(float(x), 5) for x in H0g[j]]} for j, (n, p) in enumerate(zip(RIG.names, RIG.parent))]
    skel = {
        "rig": "MPFB2 built-in rig '%s' + weights.%s.json (CC0), %d bones incl. fingers" % (RG.RIG_NAME, RG.RIG_NAME, len(RIG.names)),
        "frames": "world-aligned: every joint's rest rotation is identity; joint rest translation = head - parent head "
                  "(root Hips: its head); inverse bind matrix = translate(-head). Clip rotations are local rotations "
                  "in these frames (see blender/README.md, 'Skeleton')",
        "units": "glTF coordinates: metres, Y up, body faces +Z, +X = body's left; heads at Basis, root scale 1",
        "bones": bones,
        "keyJointDeltas": {k: [[round(float(x), 5) for x in d] for d in deltas[k]] for k in key_names_of(body.sex)},
        "keyJointDeltasNote": "per key (contract order), the displacement of every bone head (bones order) at key weight 1; "
                              "head(w) = head + sum_k w_k * delta_k. Leg keys include the floor shift (soles stay at y = 0)",
    }
    return H0g, deltas, skel


# =========================================================================== main
def to_gltf(p):  # Blender (x, y, z) -> glTF (x, z, -y)
    return [round(float(p[0]), 5), round(float(p[2]), 5), round(float(-p[1]), 5)]


PRESETS = {  # realistic people (cm); height via root scale in the viewer, see presets()
    "female": {
        "short-heavy": {"height": 154, "shoulderWidth": 47, "chest": 112, "waist": 108, "hips": 118, "thigh": 70, "upperArm": 36, "armLength": 52, "legLength": 70},
        "tall-thin": {"height": 180, "shoulderWidth": 42, "chest": 82, "waist": 66, "hips": 90, "thigh": 50, "upperArm": 24, "armLength": 60, "legLength": 87},
        "athletic": {"height": 168, "shoulderWidth": 49, "chest": 96, "waist": 72, "hips": 98, "thigh": 58, "upperArm": 30, "armLength": 56, "legLength": 80},
    },
    "male": {
        "short-heavy": {"height": 166, "shoulderWidth": 53, "chest": 122, "waist": 120, "hips": 117, "thigh": 70, "upperArm": 41, "armLength": 57, "legLength": 76},
        "tall-thin": {"height": 193, "shoulderWidth": 48, "chest": 92, "waist": 78, "hips": 94, "thigh": 52, "upperArm": 29, "armLength": 68, "legLength": 95},
        "athletic": {"height": 182, "shoulderWidth": 58, "chest": 114, "waist": 84, "hips": 102, "thigh": 64, "upperArm": 42, "armLength": 62, "legLength": 87},
    },
}


BREAST_COMBOS = [("small ribcage + large breasts", 80, 27), ("large ribcage + small breasts", 115, 9),
                 ("both large", 112, 25), ("both small", 78, 8.5)]   # WP12 review: (label, chest, breast) cm


def solve_pair(sex, kinfo, base, tc, tb):
    """WP12 review: morph weights as the viewer solves them (src/solver.js, root scale 1): every
    measurement at its Basis value except chest = tc and breast = tb; the chest row ignores the breast
    keys' effect and the breast row every other key's (bodies.json solve.ignoreEffects); leg-length
    rows only count for legLength. Returns {key: weight}."""
    ids = ids_of(sex)[1:]
    E = {}
    for k, v in kinfo.items():
        own = k.rsplit("_", 1)[0]
        E[k] = {m: (0.0 if (own == "legLength" and m != "legLength") or (m == "chest" and own == "breast")
                    or (m == "breast" and own != "breast") else v["crossTalk"][m]) for m in ids}
    d = np.array([(tc if m == "chest" else tb if m == "breast" else base[m]) - base[m] for m in ids])
    sign = np.where(d < 0, -1, 1)
    for _ in range(8):
        A = np.array([[E["%s_%s" % (j, "min" if sign[q] < 0 else "max")][m] for q, j in enumerate(ids)] for m in ids])
        u = np.linalg.solve(A, d)
        if (u >= -1e-9).all():
            break
        sign = np.where(u < 0, -sign, sign)
    u = np.clip(u, 0, 1.25)
    return {"%s_%s" % (j, "min" if sign[q] < 0 else "max"): float(u[q]) for q, j in enumerate(ids) if u[q] > 1e-6}


def slider_weights(sex, values, s=1.0):
    """PLAN.md section 4 mapping: slider value (at root scale s) -> morph weights."""
    w = {}
    for sid in BODY_IDS:
        lo, b, hi = RANGES[sex][sid]
        v = values[sid] / s
        if v < b:
            w[sid + "_min"] = min(1.25, (b - v) / (b - lo))
        else:
            w[sid + "_max"] = min(1.25, (v - b) / (hi - b))
    return w


def viewer_scale(sex, values, base_stature, dleg):
    """The viewer's fixed-point iteration for the root scale (section 4)."""
    s = values["height"] / base_stature
    for _ in range(6):
        w = slider_weights(sex, values, s)
        st = base_stature + w.get("legLength_min", 0) * dleg["min"] + w.get("legLength_max", 0) * dleg["max"]
        s = values["height"] / st
    return s, slider_weights(sex, values, s)


def build_sex(sex, a, report):
    t_sex = time.time()
    body = Body(sex)
    pre, Vm, binfo = build_basis(body)
    s = binfo["scale"]
    log("basis", sex, json.dumps(binfo))
    # round 6 / WP13: MakeHuman face targets (FACE_TARGETS) on the Basis
    ft = sum(wt * body.T(rel) for rel, wt in FACE_TARGETS[sex].items())
    pre = pre + body.symmetrize(ft) if FACE_TARGETS[sex] else pre
    top0 = pre[:NB, 2].max()
    # round 3 / WP8, round 6 / WP13: head. Breadth band + jaw plane on the MakeHuman Basis, the Basis head
    # breadth calibrated (x only), then the face sealed (SealOp) on the calibrated head
    head = HeadOp(body, floored(s * pre))
    body.fixed_idx["headBand"] = list(head.band)
    body.fixed_idx["headRef"] = head.ref
    pre = head.calibrate_basis(body, pre, s, RANGES[sex]["headWidth"][1])
    hcal = head.basis_info
    face = SealOp(body, pre, s)                 # round 6: sculpted-face mannequin head (sealed eyes / mouth / nostrils / ears)
    pre = face.apply(pre)
    nip = None
    if sex == "female":                         # 2026-12-01: no nipple / areola relief on the female mannequin
        nip = True
        before = s * pre[:NB]
        pre = np.array(pre, dtype=np.float64)
        pre[:NB] = nipple_cap(body, before) / s
        log("  nipple cap: max move %.2f cm" % (100 * np.linalg.norm(s * pre[:NB] - before, axis=1).max()))
    assert abs(pre[:NB, 2].max() - top0) < 1e-9, "head steps moved the top of the head"
    dep = pre[:NB, 2].max() - pre[:NB, 2]
    side = np.abs(pre[:NB, 0]) * s > 0.05                     # the sides of the skull, where the breadth is taken
    assert face.moved[(dep * s <= head.band[1] + 0.002) & side].max() < 1e-9, "sealing reaches the head-breadth band"
    keys, kinfo, tape, base, pre, breast = build_keys(body, pre, s, binfo["macro"]["weight"], binfo["macro"]["muscle"], face, head, nip=nip)
    Vb = floored(s * pre)
    hinfo = head.info(Vb)
    hinfo["basis"] = hcal
    for k in ("headWidth_min", "headWidth_max"):
        Dk = keys[k][:NB] - Vb[:NB]
        mv = np.linalg.norm(Dk, axis=1)
        hinfo.setdefault("keys", {})[k] = {
            "scale": round(1.0 + (1 if k.endswith("max") else -1) * float(kinfo[k]["weights"][next(iter(kinfo[k]["weights"]))]), 4),
            "maxMoveBelowBlendM": float(mv[head.below].max()), "maxMoveCm": round(100 * float(mv.max()), 3),
            "statureCm": round(float(kinfo[k]["crossTalk"]["height"]), 3)}
        log("  %s: head scale %.4f, max move %.2f cm, below the blend %.1e m, stature %+.2f cm"
            % (k, hinfo["keys"][k]["scale"], 100 * mv.max(), mv[head.below].max(), kinfo[k]["crossTalk"]["height"]))
    key_V = keys
    stature = base["height"]
    back_cm = back_displacement(body, Vb, key_V, tape.L, keys=("chest_max", "chest_min", "waist_max", "waist_min", "hips_max")
                                + (("breast_min", "breast_max") if breast is not None else ()))
    log("  back (WP10): max backward move of the back surface (waist .. shoulders), cm: %s" % back_cm)
    assert back_cm["chest_max"][0] <= 1.5, "chest_max grows a hump"
    wp12 = None
    if breast is not None:
        iso = breast_isolation(body, Vb, key_V, tape, breast, back_cm)
        log("  breast (WP12) isolation: %s" % json.dumps(iso))
        for k, v in iso.items():
            assert v["maxMoveOutsideMaskCm"] < 1e-6 and v["maxHelperMoveCm"] < 1e-6, "%s moves outside the breasts" % k
            assert max(abs(x) for x in v["effectCm"].values()) < 0.2, "%s changes other measurements: %s" % (k, v)
            assert max(abs(x) for x in v["backMoveCm"]) < 1e-6, "%s moves the back" % k
        wp12 = {"isolation": iso, "BREAST": BREAST, "range": RANGES[sex]["breast"],
                "underbustHeightCm": round(100 * tape.L["heights"]["underbust"], 2),
                "breastFoldHeightCm": round(100 * tape.L["breastFoldZ"], 2),
                "maskVertices": int((breast.M > 0).sum()), "reliefVertices": int(len(breast.Rr)),
                "wp14": {"maxProjectionCm": round(100 * breast.par["max"]["P"], 2),
                         "basisBreastHeightCm": round(100 * breast.h0nip, 2)},
                "chestRange": "female chest max lowered 135 -> 125 cm (WP12; ribcage-only bust, see blender/README.md)",
                "note": "breast = bust at the current nipple height - underbust (tape on the Basis underbust skin line, "
                        "1.5 cm below the inframammary fold); breast keys move only vertices inside the breast mask; "
                        "female chest keys are the ribcage / torso control"}
    dleg = {"min": tape(key_V["legLength_min"])["height"] - stature,
            "max": tape(key_V["legLength_max"])["height"] - stature}
    # contract checks (fail loudly)
    for sid in ids_of(sex):
        assert abs(base[sid] - RANGES[sex][sid][1]) <= (0.1 if sid == "headWidth" else 1.0), "%s basis %s off: %.2f vs %.2f" % (sex, sid, base[sid], RANGES[sex][sid][1])
    for k, inf in kinfo.items():
        assert abs(inf["measured"] - inf["target"]) <= (0.2 if k.startswith("headWidth") else 1.5), \
            "%s key %s off: %s" % (sex, k, inf)
    for k in ("headWidth_min", "headWidth_max"):
        assert hinfo["keys"][k]["maxMoveBelowBlendM"] < 1e-12, "%s moves the neck" % k
        others = {q: v for q, v in kinfo[k]["crossTalk"].items() if q not in ("height", "headWidth")}
        assert max(abs(v) for v in others.values()) < 0.05, "%s changes body measurements: %s" % (k, others)
    for k, V in key_V.items():
        assert abs(V[:NB, 2].min()) < 1e-6
    obj, arm = make_object(body, Vb, key_V)
    path = os.path.join(a.outdir, "%s.glb" % sex)
    export_glb(obj, arm, path)
    H0g, jdeltas, skel = skeleton_data(body, Vb, key_V, arm)
    RG.finalize_skin(path, RIG, H0g)
    log("exported", path, "%.2f MB" % (os.path.getsize(path) / 1e6))

    L = tape.L
    sliders = []
    for sid, label in slider_labels(sex):
        lo, b, hi = RANGES[sex][sid]
        sl = {"id": sid, "label": label, "unit": "cm", "min": lo, "default": b, "max": hi}
        if sid == "breast":
            sl["panelAfter"] = "chest"      # WP12: shown right after Chest in the panel (slider order = solver order)
        if sid == "height":
            sl["kind"] = "scale"
            sl["calibration"] = {"measuredDefault": round(base[sid], 2)}
        else:
            sl.update(kind="morph", morphMin=sid + "_min", morphMax=sid + "_max")
            sl["calibration"] = {"measuredMin": round(kinfo[sid + "_min"]["measured"], 2),
                                 "measuredDefault": round(base[sid], 2),
                                 "measuredMax": round(kinfo[sid + "_max"]["measured"], 2)}
        sliders.append(sl)
    entry = {
        "model": "%s.glb" % sex,
        "baseStatureCm": round(stature, 2),
        "legStatureDeltaCm": {"min": round(dleg["min"], 2), "max": round(dleg["max"], 2)},
        "vertexCount": NB,
        "sliders": sliders,
        "landmarks": {
            "note": "glTF coordinates (Y up, metres, body faces +Z); heights in cm above the soles",
            "heightsCm": {k: round(100 * v, 2) for k, v in L["heights"].items()},
            "shoulderJointHeightCm": round(100 * L["shoulderZ"], 2),
            "upperArmPlane": {"origin": to_gltf(L["upperArmOrigin"]), "normal": to_gltf(L["upperArmNormal"])},
            "points": {k: to_gltf(v) for k, v in L["points"].items()},
            "headBandFromTopCm": [round(100 * x, 2) for x in L["headBand"]],
            "headBandRef": {"point": to_gltf(L["headRefPoint"]), "depthCm": round(100 * L["headRef"][1], 3),
                            "note": "round 6 / WP13: the band depths scale with this vertex's depth below the top of the head "
                                    "(top of the left ear) divided by depthCm, so the band follows the head-size keys"},
            **({"breastFoldHeightCm": round(100 * L["breastFoldZ"], 2),
                "underbustNote": "WP12: the underbust tape lies on the Basis skin line at heightsCm.underbust (torso loop), "
                                 "breast = torso loop at the nipple's current height - that tape"} if "underbust" in L["heights"] else {}),
        },
        "build": {"mpfb": "MPFB2 build 20261010, HM08 base mesh", "basis": binfo,
                  "face": {"method": "round 6 / WP13 sculpted-face mannequin head: the MakeHuman head with eyes closed, "
                                     "lips sealed, nostril and ear-canal dimples (SealOp); one linear map on every key offset",
                           "SEAL_EYE": SEAL_EYE, "SEAL_MOUTH": SEAL_MOUTH, "SEAL_CAVITY": SEAL_CAVITY,
                           "treatedVertices": int((face.m > 1e-6).sum()), **face.info},
                  "keyRecipes": {k: v["weights"] for k, v in kinfo.items()},
                  "keyEffectCm": {k: v["crossTalk"] for k, v in kinfo.items()},
                  "headWidth": hinfo,
                  "wp10": {"backMoveCm": back_cm,
                           "backMoveNote": "max [backward, forward] move of the back surface (waist .. shoulders, "
                                           "|x| < 12 cm, posterior) at key weight 1",
                           "CHEST": CHEST}},
        "skeleton": skel,
    }
    # head-size keys may be driven past the usual 1.25 weight cap: the height-keeping root scale shrinks the
    # head again, so the slider maximum needs a larger key weight (orchestrator fix after WP13)
    entry["solve"] = {"maxWeight": {"headWidth": 1.6, "shoulderWidth": 1.4}}
    if wp12 is not None:
        entry["build"]["wp12"] = wp12
        # WP12 solver semantics: the Chest slider is the ribcage (bust with the breasts at their Basis
        # size); the breast keys' effect on the chest measurement is ignored when solving, and the
        # panel shows the full bust as a derived read-out from the linear model with all effects
        entry["solve"] = {"maxWeight": {"headWidth": 1.6, "shoulderWidth": 1.4},
                          "ignoreEffects": {"chest": ["breast_min", "breast_max"],
                                            "breast": [k for k in key_names_of(sex) if not k.startswith("breast_")]},
                          "note": "when solving, the listed keys' effect on the measurement is set to 0: Breasts never "
                                  "changes the ribcage and Chest is not fought by the breasts; the trunk keys' effect on "
                                  "the cup difference (waist_max raises the underbust by 33 cm at weight 1, more than the "
                                  "bust) is not compensated, so the Breasts slider is the cup difference the breast keys "
                                  "give on the Basis torso (WP12, see blender/README.md)"}
        entry["derived"] = [{"id": "bust", "label": "Bust", "unit": "cm", "of": "chest", "effects": "all",
                             "note": "full bust circumference = chest measurement predicted with every key effect, "
                                     "including the breast keys (not ignoring any)"}]
    report[sex] = {"base": base, "keys": kinfo}

    os.makedirs(a.docs, exist_ok=True)
    if a.wp8_renders_only:
        r = Renderer(obj)
        for k in ("headWidth_min", "headWidth_max"):
            r.render({k: 1.0}, os.path.join(a.docs, "%s-%s.png" % (sex, k)), stature / 100 * 1.12)
        render_head_reviews(obj, body, sex, a.docs, face, head, stature, dleg)
    elif not a.no_render and not a.no_wp1_renders:
        r = Renderer(obj)
        st = stature / 100
        r.render({}, os.path.join(a.docs, "%s-basis.png" % sex), st)
        r.render({k: 1.0 for k in BODY_KEYS if k.endswith("_min")}, os.path.join(a.docs, "%s-all-min.png" % sex), st)
        r.render({k: 1.0 for k in BODY_KEYS if k.endswith("_max")}, os.path.join(a.docs, "%s-all-max.png" % sex), st * 1.12)
        if not a.no_key_renders:
            for k in key_names_of(sex):
                r.render({k: 1.0}, os.path.join(a.docs, "%s-%s.png" % (sex, k)), st * 1.12)
        for name, vals in PRESETS[sex].items():
            sc, w = viewer_scale(sex, vals, stature, dleg)
            for o in r.views:
                o.scale = (sc, sc, sc)
            r.render(w, os.path.join(a.docs, "%s-preset-%s.png" % (sex, name)), st * 1.2)
            for o in r.views:
                o.scale = (1, 1, 1)
        # WP10: chest side profiles / torso close-ups. The preset with its circumference morph
        # weights at root scale 1, without the length keys (so the Basis outline is comparable)
        _, wsh = viewer_scale(sex, PRESETS[sex]["short-heavy"], stature, dleg)
        wsh = {k: v for k, v in wsh.items() if not k.startswith(("legLength", "armLength"))}   # torso aligned
        render_torso_sheets(obj, body.F, body.regions["arm"],
                            [("Basis", {}), ("chest_max", {"chest_max": 1.0}), ("chest_min", {"chest_min": 1.0}),
                             ("short-heavy", wsh), ("waist_max", {"waist_max": 1.0}), ("hips_max", {"hips_max": 1.0})],
                            os.path.join(a.docs, "%s-chest-profile.png" % sex), os.path.join(a.docs, "%s-chest-views.png" % sex))
        if breast is not None:
            # WP12: breast range (torso close-ups) and the chest x breast combinations, solved like the
            # viewer (chest row ignores the breast keys' effect, breast row uses every effect)
            render_torso_sheets(obj, body.F, body.regions["arm"],
                                [("breast_min", {"breast_min": 1.0}), ("Basis", {}), ("mid", {"breast_max": 0.5}),
                                 ("breast_max", {"breast_max": 1.0})],
                                None, os.path.join(a.docs, "%s-breast-views.png" % sex), yaws=(0, 40, 90), size=0.42, zc=0.71)
            combos = [(lab, solve_pair(sex, kinfo, base, tc, tb)) for lab, tc, tb in BREAST_COMBOS]
            log("  breast (WP12) combos: %s" % [(lab, {k: round(x, 3) for k, x in w.items()}) for lab, w in combos])
            render_torso_sheets(obj, body.F, body.regions["arm"], [("Basis", {})] + combos,
                                os.path.join(a.docs, "%s-breast-chest-combos-profile.png" % sex),
                                os.path.join(a.docs, "%s-breast-chest-combos.png" % sex), yaws=(0, 40, 90), size=0.62)
        mins = {k: 1.0 for k in BODY_KEYS if k.endswith("_min")}
        maxs = {k: 1.0 for k in BODY_KEYS if k.endswith("_max")}
        render_head_reviews(obj, body, sex, a.docs, face, head, stature, dleg)
        log("renders done", sex)
    anim_path = os.path.join(a.outdir, "animations.glb")
    if sex == "female" and not a.no_anim:
        # one shared clip file, retargeted / authored on the female Basis skeleton
        clips = RG.moveset_clips(arm, RIG, H0g, log, MOVESET_BUILD, MOVESET_WALK)
        sk = RG.read_skinned(path)
        # WP9: hands, exact mirror symmetry, arm clearance, run arms, arm raise (rig.clean_clips)
        sym = RG.clean_clips(RIG, H0g, clips, lambda name, c: RG.fix_toes(RIG, H0g, sk, c, log, name))
        log("  clip symmetry error (right vs mirrored left, deg): %s" % {k: float("%.1e" % v) for k, v in sym.items()})
        assert max(sym.values()) < 1e-3, "clips are not mirror-symmetric"
        for name in RG.CLIPS:
            c = clips[name]
            steps = [max(RG.rot_angle(c["R"][f, j], c["R"][f + 1, j]) for j in range(len(RIG.names)))
                     for f in range(len(c["R"]) - 1)]
            log("  %-8s %3d keys %.2f s; max joint step per frame: median %.1f, max %.1f deg, last->first %.1f deg"
                % (name, len(c["R"]), (len(c["R"]) - 1) / RG.FPS, float(np.median(steps)), max(steps), steps[-1]))
        extras = {"fps": RG.FPS, "restSkeleton": "female Basis (bodies.json -> bodies.female.skeleton)",
                  "hipsRest": [round(float(x), 5) for x in H0g[0]],
                  "hipsTranslation": "absolute Hips position of this skeleton; apply as offset (value - hipsRest) "
                                     "scaled by bodyHipsRestY / hipsRest[1]",
                  "clips": {n: {"keys": len(clips[n]["R"]), "duration": round((len(clips[n]["R"]) - 1) / RG.FPS, 4),
                                "loop": n != "armRaise", "source": clips[n]["source"]} for n in RG.CLIPS},
                  "credits": "idle/walk/run: Moveset Free by NoMicro Studio, https://moveset3d.com/ (CC BY 4.0); "
                             "rig: MakeHuman / MPFB2 (CC0)"}
        RG.write_animations_glb(anim_path, RIG, H0g, clips, extras)
        log("wrote", anim_path, "%.2f MB" % (os.path.getsize(anim_path) / 1e6))
    if not a.no_render and not a.wp8_renders_only and os.path.exists(anim_path):
        entry["skeleton"]["reviewStats"] = RG.review(sex, path, anim_path, RIG, jdeltas, BODY_KEYS, a.docs, log)
    log("%s done in %.1f s" % (sex, time.time() - t_sex))
    return entry


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--outdir", default="public/mannequin")
    ap.add_argument("--docs", default="docs/review")
    ap.add_argument("--sex", default="both", choices=["both", "female", "male"])
    ap.add_argument("--no-render", action="store_true")
    ap.add_argument("--no-key-renders", action="store_true")
    ap.add_argument("--no-wp1-renders", action="store_true", help="skip the WP1/WP5 body renders (WP6 reviews still run)")
    ap.add_argument("--no-anim", action="store_true", help="do not rebuild animations.glb")
    ap.add_argument("--wp8-renders-only", action="store_true",
                    help="only the head-width review renders (full body + head close-ups), no WP6 reviews")
    a = ap.parse_args(argv)
    absp = lambda p: p if os.path.isabs(p) else os.path.join(ROOT, p)  # noqa: E731
    a.outdir, a.docs = absp(a.outdir), absp(a.docs)
    os.makedirs(a.outdir, exist_ok=True)
    report = {}
    bodies_path = os.path.join(a.outdir, "bodies.json")
    out = {"version": 2, "bodies": {}}
    if a.sex != "both" and os.path.exists(bodies_path):
        with open(bodies_path) as f:
            out = json.load(f)
    for sex in (["female", "male"] if a.sex == "both" else [a.sex]):
        out["bodies"][sex] = build_sex(sex, a, report)
    out["bodies"] = {k: out["bodies"][k] for k in ("female", "male") if k in out["bodies"]}
    with open(bodies_path, "w") as f:
        json.dump(out, f, indent=1)
    log("wrote", bodies_path)
    for sex, r in report.items():
        print("CALIBRATION %s" % sex)
        for sid in ids_of(sex):
            print("  Basis %-14s target %6.1f measured %7.2f" % (sid, RANGES[sex][sid][1], r["base"][sid]))
        for k in key_names_of(sex):
            print("  %-20s target %6.1f measured %7.2f" % (k, r["keys"][k]["target"], r["keys"][k]["measured"]))
    log("BUILD OK")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(1)
