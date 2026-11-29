# Blender: MakeHuman bodies (WP1, round 2)

Builds `public/mannequin/female.glb`, `male.glb`, `bodies.json` and the review renders in
`docs/review/` from code (PLAN.md sections 4-6). Round 1 (procedural SDF body, rejected) is archived
in `docs/round1/blender/`.

## Run

From the project root (quote the path, it contains `:`):

```bash
/Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_bodies.py -- \
  --outdir public/mannequin --docs docs/review          # ~4 min for both sexes incl. all renders
python3 blender/check_glb.py public/mannequin           # contract check, exit 0 = pass
/Applications/Blender.app/Contents/MacOS/Blender -b -P blender/measure.py -- \
  --glb public/mannequin/female.glb --bodies public/mannequin/bodies.json --sex female   # re-measure a GLB
```

Flags: `--sex female|male` (build one body and merge it into an existing bodies.json),
`--no-render`, `--no-key-renders` (only basis / all-min / all-max / presets),
`--no-wp1-renders` (skip the WP1/WP5 body renders, keep the WP6 clip / rig reviews),
`--no-anim` (do not rebuild `animations.glb`; it is baked while the female body is built),
`--wp8-renders-only` (only the head-size full-body renders + the WP13 head reviews, ~1:40 min with
`--no-anim`). Any
exception exits 1. The build asserts the contract tolerances itself (Basis ±1.0 cm, keys ±1.5 cm,
soles at 0). Full build with all renders: ~4:30 min with `--no-anim` (WP13; `animations.glb` kept
byte-identical, as in WP10 / WP12); with `--no-wp1-renders` ~2 min.

Files:
- `build_bodies.py`: the pipeline below.
- `rig.py` (round 3, WP6): rig definition / joint strategies, GLB skin rewrite, Moveset clip
  baking, the authored arm raise, `animations.glb` writer, numpy skinning (same maths as three.js)
  and the WP6 review renders. See "Skeleton, joint offsets and clips" below.
- `measure.py`: numpy tape measure (slicing, convex-hull circumferences, landmarks) + a CLI that
  imports a GLB and re-measures the Basis and all 16 morphs against bodies.json.
- `check_glb.py`: plain-Python validator of both GLBs and bodies.json (v2 contract; per-sex morph /
  slider lists since WP12: female 20 morphs / 11 sliders, male 18 / 10).

## Construction

1. **MakeHuman body via MPFB2.** `HumanService.create_human(mask_helpers=False,
   feet_on_ground=False, scale=0.1, macro_detail_dict=...)` creates the HM08 base mesh with the
   macro targets (gender 0/1, age 0.5 = exactly "young" (25 y), proportions 0.5, height 0.5, cup
   0.5, firmness 0.5, races 1/3 each). All further MakeHuman targets are evaluated in numpy on the
   *full* 19,158-vertex mesh (body + helpers + joint cubes), using MPFB's own
   `TargetService.calculate_target_stack_from_macro_info_dict` for macro combinations. The build
   asserts that the numpy macro stack reproduces MPFB's baked shape-key mix (max error < 1e-5 m;
   measured 9e-8 m), which also verifies the target conventions below.
2. **Basis.** A grid over macro weight (0.50-0.75) x muscle (0.3-0.5) picks the macro that needs
   the smallest measure-target values (both sexes: weight 0.75, muscle 0.3; weight is capped at
   0.75 so MakeHuman's fat shape keeps head-room for the `_max` keys). Then a Newton solve on
   (uniform scale, 8 measure-modifier values) hits all 9 basis targets (< 0.25 cm, actual < 0.05).
   The modifiers use MakeHuman semantics (value > 0 -> `-incr` target, < 0 -> `-decr`). Result is
   mirrored with `hm08.mirror` and floored. Values are in `bodies.json -> build.basis`.
3. **Keys.** Each key is a mix of components with caps. The mix is the minimum-norm solution
   (minimise sum (a_i / cap_i)^2 subject to hitting the target, with an active set pinning
   components at their cap and, only if all are pinned, scaling all beyond), corrected by a secant
   search on the real (non-linear) tape measurement. Components:
   - sculpted MakeHuman targets (cap 1 = MakeHuman's own slider range unless noted);
   - `fat[region]` / `thin[region]`: MakeHuman's macro shape from the Basis macro to
     weight 1 & muscle 0 (fat) or weight 0 (thin), multiplied by a smooth region mask and then
     **diffused over the mesh** (80 Laplacian iterations). The diffusion is what removes rings,
     tyres and ledges: masking a thick displacement field always leaves a step at the mask edge,
     smoothing the field itself does not. It halves the peak, hence cap 2 (`MACRO_CAP`).
   - female `cupsize=1/0`: MakeHuman's breast macro (cup size) at the Basis weight/muscle.
4. **Masks** (`region_masks`): trunk chest/waist/hips are a soft partition of unity in height
   (normalised Gaussians on nipple / navel / buttock heights, chest flat above, hips flat below)
   times the rig-weight trunk region (MPFB `weights.default.json`, minus arm/leg/head bones,
   shoulder caps faded); the female chest favours the front (breasts) over the upper back. Thigh:
   geometric (everything below the navel except arms/hands), 1 at the thigh landmark, fading out
   towards the navel, tapering to the ankle (cubic for fat, linear for thin). Upper arm: along the
   shoulder->elbow axis from the shoulder to mid forearm, widened around the deltoid / armpit.
5. **Lengths.** Arm and leg keys use the upper + lower segment targets together. Their fields are
   diffused (arm 10, leg 60 iterations) and the leg field keeps only its vertical component: the
   targets' sideways components made a shortened thigh bulge and end in a step at the knee. The
   key is re-floored, so the soles stay at z = 0 (glTF y = 0) and the stature change at weight 1
   is recorded as `legStatureDeltaCm`.
6. **Thigh contact.** Below the crotch, the distance of a vertex from the x = 0 plane is softly
   compressed into [3, 12] mm on its own side (`thigh_contact`, applied to Basis and key alike and
   only the difference used), so fat inner thighs flatten against each other instead of passing
   through.
7. **Export.** The MPFB object is baked, helpers and joint cubes are deleted with MPFB's
   `ExportService._delete_vertex_group("HelperGeometry" / "JointCubes")` (body = HM08 vertices
   0..13379, order preserved, asserted), vertex groups/UVs/attributes removed, Basis and 16 keys
   written, material `MannequinMat`, GLB exported (Y up, morph normals, sparse positions).

8. **Mannequin face (round 3, WP5, `FaceOp`) - SUPERSEDED in round 6 by WP13 (`SealOp`, see
   "WP13" below; FaceOp, the WP9 designed head and the WP10 nose / ear are gone).** Applied to the Basis right after the Basis solve,
   before the keys. Same vertex count and order; nothing below the upper neck moves (verified:
   basis + all 16 keys identical to round 2 more than 25 cm below the top of the head, top of the
   head asserted unchanged, so stature is exact).
   - *Regions.* Cavities are found by ray escape (64 rays per head vertex, Blender BVH): ~2 % or
     fewer rays leave = inside. HM08 has three closed bags: inner mouth with palate (~480 verts,
     reaching 9 cm back), two eye-socket bags (~315 each), plus small ear canals. The nostrils are
     shallow dimples, picked as downward-facing, partly occluded vertices under the nose tip. Eye /
     mouth / nostril regions = the bag plus every vertex within `core_r` (13 / 17 / 6 mm) of the
     bag's rim (its opening; growing from the deep bag made the mouth fill swallow the cheeks).
     Ears: MakeHuman's `targets/ears/*` vertex set is the ear *plus* the side of the head, so the ear
     is the part standing > 4 mm off a plane refitted to the skull side, grown to its convex hull
     seen from the side (a convex outline is what keeps the fill below fold-free).
   - *Fill.* Harmonic (Dirichlet) fill of all regions with the surroundings fixed: each region
     vertex becomes a convex combination of its neighbours (Tutte), so a bag or an ear collapses
     onto a fold-free membrane across its opening. Uniform weights crowd the deep rings into a
     point (tiny triangles, specks in the shading); directed weights `spread`^(depth step) = 1.2
     spread them (1.35+ started to fold the mouth).
   - *Fairing.* `argmin |L x|^2 + FACE_TENSION * membrane + data`: L uses 1/edge-length weights
     measured on the filled mesh (a uniform Laplacian dents unevenly sampled patches; the first
     attempt, uniform bi-Laplacian straight on the original mesh, grew horns from the ears);
     regions are free, a soft mask (1 within 10 mm of the eye/mouth/nose regions, 0 beyond 45 mm;
     ears 40 mm) is held to the filled shape with data weight `FACE_SMOOTH` (0.02) ramping to fixed
     at the mask edge, so there is no seam. Pure bi-Laplacian made a snout over the mouth, more
     membrane (0.1+) a sunken mouth; `FACE_TENSION` = 0.04 plus a broad 4 mm outward fill over the
     mouth (flat to 12 mm, gone at 40 mm) gives a neutral mouth area.
   - *Ears* get a 5 mm dome (`(1 - t^2)^2`, radius 1.3 x the ear's size) along the smoothed normal.
   - *Keys.* Fill + fairing is one fixed linear, affine-equivariant map M (built once on the Basis,
     symmetrised with `hm08.mirror`). Basis' = M(Basis) + offsets, and every key offset field D
     goes through M too (inside `build_keys.final`, so the calibration measures the real key):
     key deltas cannot re-introduce eyes, lips or ears at all-min / all-max.
   - Checked: no flipped or degenerate faces in the head (face normals vs. a smoothed normal field),
     close-ups in `docs/review/<sex>-head[-all-max|-all-min].png` (EEVEE, key + rim light; front,
     three-quarter, side). Tuning: `FACE_SMOOTH` smaller = softer face; `FACE_TENSION` higher =
     flatter fills; `FACE` dict for radii and the ear / mouth offsets.

## WP13 (round 6): sculpted-face mannequin head, head size

User decision: "sculpted face mannequin but make sure it looks good, like the jawlines, t zone,
cheekbones and stuff are all alright". The designed / abstract face of rounds 3-4 (FaceOp: harmonic
cavity fill, thin-plate proxy face, parametric nose, relief ear) is removed. The head is now the
**MakeHuman head** of each sex with only the openings sealed. Code: `SealOp`, `HeadOp`, `HeadCam` /
`render_head_reviews` in `build_bodies.py`; constants `SEAL_EYE`, `SEAL_MOUTH`, `SEAL_CAVITY`,
`FACE_TARGETS`, `HEAD_SIZE`.

Order in `build_sex`: Basis solve -> `FACE_TARGETS` -> `HeadOp` (jaw plane, breadth band) -> Basis head
breadth calibration (x only) -> `SealOp` on the calibrated Basis -> keys.

### Face targets (`FACE_TARGETS`)
MakeHuman's own targets, added to the Basis before sealing: `mouth/mouth-angles-up` 0.55 (both; the
HM08 default mouth corners turn down and read as a frown once the lips are closed; 1.0 made a wavy
lip line) and `chin/chin-prominent-incr` 0.3 (female; the default female chin recedes in profile).

### Sealing (`SealOp`), on the scaled Basis, mirrored with `hm08.mirror`
- **Eyes.** Eyeball sphere = least-squares sphere of MakeHuman's `helper-l-eye` (R 1.52 cm F /
  1.60 cm M). Socket bag = inward-facing vertices (normal . (v - c) < 0) within 1.15 R that touch the
  lid margin; the margin = the loop of outward vertices next to the bag (28 per eye), split into
  upper / lower by the chord between the eye corners. Both lids rotate about the eyeball's
  horizontal (x) axis like a blink, so the margins meet on a closure line 30 % up from the lower
  margin (`close_at`; upper lid ~22 deg F / ~18 deg M); the rotation falls off with elevation beyond
  the margin (`span_u` 0.75 / `span_l` 0.45 rad), with distance from the eyeball (1.3-1.75 R) and
  beyond the corners. The rotated upper-lid fold skin is crumpled, so the upper lid is refilled
  bi-harmonically (uniform weights) between the margin and the orbit and pushed out to the closed-lid
  sphere (1.06 R) where it would dip into the eyeball. Within 0.25 rad of the line both lids blend
  onto that sphere; the upper margin sits 0.01 rad past the line and 0.06 mm above the lower lid
  (`overlap`: two surfaces on one curve z-fought into a stitched line). Bag rings 1-3 continue each
  lid past the line just under the other lid (k x 0.02 rad, k^2 x 0.2 mm deeper), so the margin's
  vertex normal is the lid's (a bag folded straight back gave a bright / dark double line); deeper bag
  vertices sit inside the eyeball volume (0.85 R).
- **Mouth.** Inner-mouth bag = ray escape <= 0.12 (64 rays) in a box behind the lips; the contact
  rows = lip vertices next to the bag (38), upper / lower by height. The lip line is a smooth even
  polynomial in x (degree 6) through the contact, raised by 2.5 mm (`lift`, fading over 12 mm before
  the corners: a steep rise near the corner caught light as a hook) and moved forward to the lower
  lip's front (smooth fit of the most forward lower-lip point per column; the HM08 lips met 5-7 mm
  behind the lip fronts and the lower lip's top showed as a lit ledge = "parted lips"). Three lip
  rings are refilled bi-harmonically between the line and the lip fronts. Bag ring 1 continues each
  lip 0.2 mm *backwards* along its own surface (exactly coincident vertices are avoided: Blender gives
  a degenerate face a +z normal, which lit the line), ring 2 1.5 mm behind. Mouth corners: 15
  Laplacian passes within 8 mm (softens the commissure fold).
- **Nostrils.** Vertices under the nose tip with ray escape <= 0.75 (F 231 / M 226, both sides) are
  replaced by a harmonic (convex-combination, fold-free) membrane across the opening, then pushed
  up into the nose by 2 mm x (1 - (1 - k/K)^2) (k = ring from the rim): a shallow dimple, alar shape
  untouched. (Bi-harmonic fills of the irregular nostril rim crumpled.)
- **Ear canals.** Escape <= 0.15 components on the side of the head: the same membrane, 3 mm bowl.
  The ears themselves are MakeHuman's.
- **Keys.** One fixed linear map on every key offset (not the head-size keys): on the treated
  vertices (weight m: 1 for bags / contact / dimples, the lid rotation weight on the lids)
  D -> (1 - m) D + m H(D), H = harmonic fill of D over the treated region from its untreated
  neighbours. Basis' = lin(Basis) + const exactly. In addition (`HeadOp.rigid_mask`) every body key
  keeps the head rigid: above the jaw plane (C2 ramp over 2.5 cm) only the key's rigid translation of
  the head survives (leg keys lift it); the female chest keys' 400-pass fat diffusion used to move the
  back of the skull by up to 1 cm.
- Checked in the build: top of the head unchanged, nothing in the head-breadth band moves (sides of
  the skull), keys reach their targets; below the head (top - 30 cm) the GLB morphs differ from WP12
  by <= 0.35 mm (arm length keys; all others <= 0.06 mm), Basis by 0 (F) / 0.16 mm (M).

### Head size (`HeadOp`, keys `headWidth_min` / `_max`, label "Head size")
- **Measurement** unchanged in definition (max x extent of 1 mm horizontal slices between d0 = 2 cm
  and d1 = 0.85 x ear-top depth below the head top), but the band now **scales with the head**:
  both depths are multiplied by r = (current depth of the top of the left ear) / (its Basis depth)
  (`landmarks.headBandRef` in bodies.json, `headRef` in measure.py). With a fixed band a scaled-down
  male head was measured lower on the skull, where it is wider, and the 13 cm key needed a 0.71 scale.
- **Basis**: MakeHuman's heads are narrow (F 13.89 / M 14.72 cm vs ANSUR 14.78 / 15.43) but their
  length and height match ANSUR (F 18.8 / 12.7 cm vs 19.0 / 12.7), so the Basis breadth is still
  calibrated with `head-scale-horiz-incr`, x only (F 0.32, M 0.24), masked from the jaw plane to the band.
- **Keys**: uniform scale of the whole head (width, depth, height, ears) about the pivot = midpoint of
  menton and nape: D = w (V - pivot), w = C2 smootherstep from 1 cm below the jaw plane (0: the neck
  does not change; asserted exactly 0) to 2.5 cm above it (1: jaw, face and skull scale rigidly, so
  the seal holds exactly). Same formula on helpers (joint deltas: Head 0.1 cm).
- **Range change (contract):** female 13 / 14.8 / **16.5** (was 17), male **13.5** / 15.4 / **17.5** (was
  13 / 18) = ANSUR p01 - 0.5 / p99 + 0.5 cm on the 0.5 cm slider grid. Scales: F 0.878 / 1.115,
  M 0.877 / 1.136. 18 cm on a male is a 1.17 "bobble head", 13 cm a 0.84 "pin head".
- **Stature**: the head height changes, recorded in `keyEffectCm.headWidth_*.height` (F -2.22 / +2.10,
  M -2.43 / +2.69 cm), which the viewer's measurement-true height solve already uses.

### Rig (no face bones)
Face vertices are 100 % `Head` from 3 cm above the jaw plane (both sexes); the Neck blend is only
under the jaw and at the skull base (Head weight >= 0.65 F / 0.79 M within 1-3 cm above the plane).
Lips, lids and jaw therefore move rigidly with the head in every clip.

### Review renders (`render_head_reviews`, EEVEE, own scene)
`<sex>-head.png` (web viewer lights from src/scene.js) and `<sex>-head-raking.png` (grazing key per
view): front, 3/4, profile, 3/4 from below, from above, back-3/4 at 900 px;
`<sex>-face-details.png`: eye, mouth, nose (front, below), ear; `<sex>-head-variants.png`: front / 3/4 /
profile at head size min / Basis / max, all-min, all-max, short-heavy and tall-thin presets.
`<sex>-head-anim.png` (rig.py): idle at the largest head turn, walk, armRaise top (900 px).

## WP9 (round 3): designed head, shoulder rhythm, hands

Replaces the WP5 face fairing (step 8 above describes WP5; the region detection and the harmonic
cavity fill are still used, the fairing is gone) and the WP6 arm raise / finger curl. Constants:
`HEAD_DESIGN` in `build_bodies.py`, `SHOULDER_SMOOTH` and `CLIP_FIX` in `rig.py`.

### Head (`FaceOp`, user decision "cleaner abstract head") - superseded by WP13
The front of the face is not smoothed but **replaced by a designed surface**:
1. *Zone.* Eye / mouth / nostril cavities (WP5 ray-escape detection) + a 3 cm ball around the nose
   tip + the front of the chin (3.6 cm ball, only vertices the centre sees head-on), grown by
   `feat_in` 1.2 cm (fully replaced, m = 1) and ramping to 0 at `feat_out` 4 cm; ears (hull) as in
   WP5. The ramp fades out where the projection centre sees the surface at a grazing angle
   (`graze`), so the chin underside is never slid sideways.
2. *Proxy surface.* Projection centre on the midplane at eye height (`centre_dz`), mid-depth of the
   skull. The surface is a thin-plate spline of **q = 1/r** over (azimuth, elevation) with a
   polynomial part linear in the direction vector, fitted to every untouched or partly blended
   head vertex that faces the centre (`ring_dot`, `ring_m`, smoothing growing with m). 1/r with a
   linear-in-direction term reproduces planes and spheres exactly; fitting r itself bulged the
   lower face into a muzzle.
3. *Layout.* Vertices of the replaced zone are laid out again by one harmonic (Tutte) map in
   angle space (boundary = partly blended vertices; the WP5 cavity bags collapse into small dots
   of well-shaped triangles), each then placed exactly on the surface along its direction;
   partly blended vertices move along their direction by m (r_fit - r). A fold check repairs any
   flipped triangle by relaxing directions (none needed on either body). Per-cavity layouts
   squeezed the nostrils into sliver slits (dark marks under the nose).
4. *Nostril dots off the nose.* A smooth Gaussian warp of the angle layout (`nostril_warp` 1.2 cm
   sideways / 0.4 cm down, radius 2.2 cm; fold-free while shift < 1.16 x radius) moves the two
   crowded nostril dots off the nose onto the flat face; on the curved nose their irregular
   sampling showed as blotches even with subdivision.
5. *Designed nose.* A soft wedge pushed forward and 0.5 rad down (`nose_tilt`, a smooth field, not
   per-vertex normals): profile smoothstep from the root (1.2 cm above the eye centres) to the tip
   (6 mm above the original tip, 8 mm high), then a quartic fall-off of 0.65 x root-tip into the
   upper-lip plane (zero slope at both ends: no underside edge, notch or overhang); cross-section
   (1 - (x/w)^2)^2, half width 9 mm at the root, 22 mm at the tip (narrower tips showed streaks on the flanks under curvature shading).
6. *Neck / jaw underside.* Taubin smoothing (lambda 0.5 / mu -0.53, 40 iterations, no shrinkage)
   in a band from just above the chin point to the neck base (`neck_band`), outside the replaced
   face above the chin: removes the sternocleidomastoid ridges and the jaw-line crease under the chin.
7. *Ears* keep the WP5 5 mm dome.
- The map is affine: apply(Basis) = lin(Basis) + const, and every key offset field goes through
  lin() (WP5 cavity fill, then the same harmonic map as the layout over the whole replaced zone,
  radial projection linearised at the Basis: d r_fit = r_fit^2 A (d r / r^2), neck smoothing).
  Without the zone-wide harmonic step the head-width keys tore the collapsed cavity dots apart
  (thin slit lines at the eyes, a lip crease) because the WP5 fill and the new layout disagree. Keys cannot re-introduce features; head-width keys scale the designed head.
- Checked in the build: 0 flipped triangles in the head; stature exact (top of the head asserted
  unchanged); WP8 head-width calibration and the "neck unchanged" rule (post ramp) still pass.
- Head close-ups `docs/review/<sex>-head*.png` now have two rows: bottom = warm key front-left,
  top = high raking key from above (the light that showed the old notch under the nose).

### Skin weights (`rig.smooth_shoulder_weights`, applied in `finalize_skin`)
Per side, the weights of {Spine1, Spine2, Neck, Shoulder, Arm} are rebalanced by masked Laplacian
smoothing (60 iterations, mask 1 within 7 cm of the Arm joint, 0 beyond 20 cm, x > -2 cm on that
side); every vertex keeps the total weight it gives that set, so all other bones' weights are
unchanged; top-4 renormalised as before. Widens the shoulder / clavicle / spine blend so the raised
arm bends over a wider zone: no armpit fold, no pinched deltoid, no crease along the top of the arm.

### Clips (`rig.clean_clips`, all in world-aligned frames)
1. **Hands:** the pack's finger curl and wrist bend are removed. Hand (wrist) local rotation =
   identity; fingers get one fixed relaxed shape from the rest hand: index / ring / pinky closed
   80 % of their rest spread towards the middle finger (the HM08 rest hand is splayed), joints
   1/2/3 flexed 3 / 4 / 3 deg about the middle finger's rest curl axis, thumb as at rest. Right hand
   = exact mirror.
2. **Symmetry (cause fixed by construction):** MPFB's mixamo rig is not roll-symmetric and Moveset
   derived each side from its own bone rolls, so left and right differed by up to 7.7 deg (fingers),
   4.5 deg (arms), 18 deg (toes). Now walk / run satisfy right(t) = MIR left(t + T/2) MIR for every
   Left/Right pair (left first averaged with the shifted mirrored right; centre bones and the hips
   translation averaged with their shifted mirror, exact because 2 x T/2 is one cycle); idle arm
   chains are mirror copies at the same time (its weight shift in spine / legs kept); armRaise is
   built on a fully symmetrised idle. Asserted in the build (< 1e-3 deg; measured ~6e-6).
3. **Palms towards the thighs:** the rest hand is pronated (palm backwards when hanging), so the
   forearm is supinated 75 deg about its own axis, half at the ForeArm joint, half at the Hand joint
   (no candy-wrapper at either).
4. **Arms out:** upper arms abducted 4 deg more in idle / walk (run: see 5). Measured hand-to-thigh
   clearance (basis bodies, all frames): idle 5.4 / 9.5 cm, walk 4.7 / 8.6 cm, armRaise 5.9 / 10.0
   cm (F / M).
5. **Run:** upper-arm and forearm motion scaled to 60 % about their cycle mean, upper arm rotated
   10 deg outwards about its axis (the bent forearm points forward, not across the chest), arms out
   6 deg; hand-to-torso distance >= 14.6 cm (F) / 19.3 cm (M) during the run.
6. Toe / floor fix (`fix_toes`) as before, then walk / run re-mirrored from the left side.
0. (first) **Neck / Head:** Moveset's retarget left the Neck pitched ~23 deg one way and the Head ~23
   deg back in every clip (MakeHuman's neck axis differs from Moveset's): the head looked right but
   the neck mesh was S-bent into tendon-like ridges in every animated frame. The net Neck x Head
   rotation is kept and split evenly between the two joints (idle head turn <= 11 deg net).
   Also: Blender pose matrices carry a tiny scale / skew and are orthonormalised first (a 0.1 %
   scale alone reads as a 4 deg rotation difference).
7. **armRaise** (`arm_raise_clip`): 3.6 s, rest 0.3 s, lift to 1.8 s, hold to 2.4 s, lower to 3.4 s,
   smootherstep easing. Arms elevated in the scapular plane (25 deg forward of the frontal plane)
   from the hang to 32 deg off vertical (a "Y"); the clavicles (`*Shoulder`) take 30 deg of that,
   joining progressively (u^1.6) with 8 deg protraction; Spine1 + Spine2 extend 4 deg in total. No
   axial twist of the upper arm.
- WP9 review renders (numpy-skinned from the exported data, Workbench, same light as the clip
  sheets): `<sex>-head-anim.png`, `<sex>-shoulder-armRaise.png` (top row: top of the raise, front /
  3/4 / back / side; bottom row: halfway), `<sex>-hands.png` (rows idle / walk / armRaise top; per row:
  right and left hand from the front, then each from the outside). Hand-to-thigh clearance per clip
  in `bodies.json -> skeleton.reviewStats.<clip>.handClearanceCm`.

## WP10 (round 4): nose, ear, chest recipe

Constants: `NOSE`, `EAR`, `CHEST` in `build_bodies.py` (also copied to `bodies.json ->
bodies.<sex>.build.wp10` with the measured back moves). Female values; the male nose / ear are
scaled by the head size (top of head -> nose tip, 15.0 / 13.2 cm = 1.14).

### Face layout (what made a defined nose possible)
The WP9 replaced face was laid out by a *uniform* harmonic map in (azimuth, elevation): it sheared
the triangles of the nose area into long diagonal slivers (~4 mm apart), which shaded as frayed
streaks on any nose with real side planes. WP10 uses **Floater mean-value weights measured on the
filled 3D mesh V1** (`_mvc_weights`, a shape-preserving parametrisation): the replaced face keeps
the HM08 triangle shapes and sizes, so the nose region is sampled densely (~1.5 mm) with
well-shaped triangles. Rows blend back to the uniform weights within 12-30 mm of the mouth bag and
below the subnasale (`mvc_mouth`, `mvc_below`): there the mean-value layout turned the crowded lip
membrane into slivers (a dark "mouth" crease) and dented the male chin. Every row is still a convex
combination (fold-free); the fold check found nothing to repair. Tried and dropped: an analytic
gather warp towards the nose, a density-equalising (cartogram) flow and radial equalisation of
the eye / nostril dots (folds or specks), not filling the nostril dimples (frayed nose sides).

### Nose (`FaceOp._design_nose`) - superseded by WP13
A radial offset of the fair face along the ray from the projection centre (eye height, mid skull),
so the underside is a real underside fanned by the rays, not a vertical cliff. Midline profile in
height: root 8 mm above the eye centres (Δr 0) -> tip at the original HM08 pronasale height,
Δr = H t^1.25 (H = 15 mm F / 17 mm M), then (1 - u²)² over a 13 mm (F) underside into the upper-lip
plane (zero slope at the subnasale: no notch); the profile is Gaussian-rounded (σ 5 mm, tip and
root). Cross-section (1 - (x/w)²)², support half width 9 / 11 / 14 / 20 / 14 mm at root, mid
dorsum, tip, alar base, subnasale: a rounded ridge with two clear side planes and soft feet.
Then 5 uniform Laplacian passes of the height field over the mesh (mesh-adaptive anti-aliasing:
smooths more where triangles are bigger). Nostril dots (the WP5 bags) are carried 16 mm sideways
/ 8 mm down off the wider nose (`nostril_warp`). Root -> tip 4.1 cm (F) / 4.9 cm (M).

### Ear (`FaceOp._wp10_layout`, `_design_ear`) - superseded by WP13
1. *Layout.* WP5 collapsed each ear (flap, canal, back of the flap: ~350 vertices) into a dense dot
   of concentric rings in the middle of the ear patch. A radial equalisation about the dot
   (`_equalize`: polar angle kept, radius -> F(ρ) = sqrt(N(ρ)/N(1)), N = smoothed vertex count, ρ
   normalised by a star-shaped boundary radius from the patch outline, `_star_radius`) spreads them
   evenly over the patch; F is strictly increasing with F(0) = 0, F(1) = 1, so it is a
   homeomorphism (no folds) and the identity outside the patch.
2. *Shape.* A relief along the smoothed normal in a frame at the patch centre (2.5 mm lower),
   long axis leaning back 15°: outline 4.5 x 2.7 cm (half axes `A`, `B`, wider at the top),
   shell 2.2 mm at the attached front rising to 9 mm at the free back edge, a helix rim (+2.2 mm,
   just inside the outline, from the front of the top over the back down to the lobe, not along
   the attached front), a concha bowl (-4 mm, lower front, fading out towards the lobe) and a C2
   edge between outline radius 0.86 and 1.10; 3 Laplacian passes. No inner detail, no hole.
3. The WP8 head-breadth band is still derived from the WP5 dome (computed, not applied), so it
   keeps excluding the ears; the new ear stays below it (band bottom 9.7 cm below the top; ear
   offset above it 0). Head-width calibration unchanged (Basis widened with -incr 0.342 F /
   0.273 M, keys 13.00 / 17.00 and 13.00 / 18.00).

### Chest keys (front-loaded, back guard)
`torso-scale-depth` and `fat[chest]` (female mask 0.4 + 0.6 front, male all round) deepened the
whole ribcage: at chest_max the back surface moved 8.8 cm (F) / 6.1 cm (M) backwards, a rounded
upper back. Now:
- `fat[chestFront]` = macro fat x chest band x (side + (1 - side) front), side 0.6 F / 0.7 M,
  diffused 80 (F) / 400 (M) iterations (male: broad fullness instead of a cone at the nipples),
  cap 3; `thin[chestFront]` the same for chest_min.
- female chest_max: bust-circ (cap .5), underbust-circ, torso-scale-depth, torso-scale-horiz
  (cap .5), fat[chestFront], cup size 1 (cap 0.4: a full bust, not balloons); male chest_max:
  underbust-circ, torso-scale-horiz (cap .5), fat[chestFront] (bust-circ and depth pointed the
  male front into a cone). chest_min: bust-circ, underbust-circ, depth (cap .6), thin[chestFront]
  (+ cup size 0, female). Female chest_max has every component at its cap and is scaled x1.72
  (cup size 0.69, fat 5.2).
- **Back guard** (`chest_guard`, inside the key's `final()` so the calibration measures it): on
  the posterior trunk from 8 cm below the waist landmark up to the neck (mask `backGuard`:
  behind the trunk centre, half weight on arm / neck rig regions, smoothed, saturated), the
  front-back (y) component of the key field is soft-clipped to ±L tanh(d / L), L = 1.0 cm F /
  1.2 cm M: the back can fill out slightly and evenly, never a hump.
- Measured (`build.wp10.backMoveCm`, back surface = trunk, not arm, |x| < 12 cm, waist ..
  shoulder + 3 cm, behind the slice middle + 2 cm): chest_max backward 1.00 cm F / 1.22 cm M (was
  8.75 / 6.06); chest_min forward 1.0 / 1.2 (was 2.5 / 3.8). waist_max (9.4 / 7.4 cm, lower back
  at the waist) and hips_max (3.4 / 3.0) are unchanged: lower-back fullness that goes with a
  bigger waist / buttocks, not the upper-back hump.
- Reviews: `docs/review/<sex>-chest-profile.png` (pure side views, arms removed, same scale,
  Basis silhouette in red: Basis, chest_max, chest_min, short-heavy preset (circumference weights,
  no length keys), waist_max, hips_max) and `<sex>-chest-views.png` (the same cases, front /
  3/4 / side / 3/4 back with the arms); `<sex>-nose.png`, `<sex>-ear.png` zoomed close-ups.

## WP12 (round 5): female breast slider, ribcage chest keys

Constants: `BREAST`, `BREAST_RANGE`, `CHEST["down" | "fem_drop" | "fem_caps"]` in `build_bodies.py`
(copied to `bodies.json -> bodies.female.build.wp12`); code: `BreastOp`, `breast_isolation`,
`solve_pair` (review combos) in `build_bodies.py`, `breast_fold`, `torso_strip`,
`underbust_circumference` in `measure.py`. Female only; the male body is built exactly as before.

### Measurement `breast` (cm) = bust - underbust
- **Fold / underbust.** On the Basis the mesh is sliced with the vertical plane through the nipple
  (x = nipple x); following the front profile down from the nipple, the breast underside recedes
  until the inframammary fold, then the ribcage comes forward again: the fold is the first local
  maximum of y 2-14 cm below the nipple (`breast_fold`; 8.0 cm below the nipple on the female Basis,
  111.3 cm above the floor). The underbust tape is 1.5 cm lower (`UNDERBUST_BELOW_FOLD`,
  `landmarks.heightsCm.underbust` 109.8 cm).
- **Tape on the skin line.** A fixed horizontal slice at that height would cut through a large,
  low breast (cup-size 1 lowers the lower pole 10+ cm) and read the breast as underbust (breast
  measured -12 cm at weight 2). So the underbust tape is the Basis torso loop at that height stored as
  mesh edges + crossing parameters (`underbustStrip`), evaluated on the morphed mesh (the tape
  follows the skin it lies on); convex hull in the horizontal plane.
- **Bust** is the torso loop at the nipple vertex's *current* height (a fuller breast is measured at
  its nipple, like a real tape). The `chest` measurement is unchanged (fixed Basis nipple height),
  so a lower, fuller breast_max changes `chest` less than `breast` (8.5 vs 12.6 cm).
- Basis 15.33 cm. Slider **8 / 15.3 / 28 cm** (nearly flat / Basis / large but believable).

### Breast keys (morphs 18, 19)
- Mask (`BreastOp.M`): |MakeHuman cup-size macro difference (cup 1 - cup 0 at the Basis weight /
  muscle)| / its 99th percentile through smoothstep(0.02, 0.30), times a front ramp (0 from 10 cm
  behind the nipple), 6 smoothing passes, times a C2 height ramp that is exactly 0 up to 6 mm above
  the underbust tape and 1 at fold + 4 cm (a shorter ramp left stretched light facets under the
  breast), left/right averaged: 472 vertices.
- `breast_max` = [macro(cupsize 1, firmness 0.85) - Basis macro + 1.0 x `breast/breast-point-decr`
  + 0.5 x `breast/breast-volume-vert-down`] (`max_shape`: a rounder tip and a fuller lower pole;
  without them the profile was a cone), 30 smoothing passes, times the mask, downward component x 0.5
  (`droop`: a big low breast would otherwise sink into a ribcage / belly that chest_max or waist_max
  push forward; 0.8 left stretched facets under it), weight 2.00 (secant-calibrated to 27.96 cm).
  Firmness 0.5 drooped too much; firmness 1.0 + `breast-volume-vert-up` was pointed.
- `breast_min` = min-norm mix of macro(cupsize 0) (cap 1) and "flatten" (cap 0.6) = mask x
  (harmonic membrane over the breast region spanned by its surroundings - Basis), weights 0.18 / 0.32;
  cupsize 0 alone needed x3.5 and dug craters around the areolas.
- Helpers / joint cubes are not moved: joint deltas 0.
- Isolation (checked and asserted in the build, `build.wp12.isolation`): max vertex move outside the
  mask 0.0, helpers 0.0, back surface 0.0 / 0.0 cm, underbust -0.007 / +0.003 cm, waist, hips,
  shoulderWidth, upperArm, height 0.00 cm (min / max).
- Effect on `chest` (fixed height): breast_min -7.0, breast_max +8.5 cm. Max vertex move 3.2 / 7.6 cm.

### Female chest keys = ribcage / upper torso
- `torso/measure-bust-circ-incr|decr` (breast-shaped) and cup size are no longer in the female chest
  keys; `measure-underbust-circ-incr` cap 1 -> 1.5; `fat[chestFront]` side share 0.6 -> 0.85, 80 ->
  400 diffusion passes (as the male) and its mask continues into the upper belly (`down` 0.5 x the
  waist band): with less it made a ledge under the bust.
- `BreastOp.relief` (inside the key's `final()`, before the WP10 back guard): over the breast mask
  without its height cut-off (grown 6 passes, 490 vertices) the field is pulled towards the harmonic
  fill of its surroundings, keeping 70 %: the breasts ride on the ribcage and keep only a modest
  share of the ribcage's own growth. Effect on `breast`: chest_max -0.7, chest_min -0.5 cm.
- **Range change: female chest max 135 -> 125 cm.** With the breasts at their Basis size a 135 cm
  bust needs a 120 cm underbust; every recipe tried (relief 0.25-1.0, fat diffusion 80-800, waist
  share 0-1, with / without bust-circ) turned the front into a fat apron with a ledge or ring under
  the breasts. At 125 the key is a broad, deep upper torso. ANSUR female p99 bust is 116 cm, and the
  estimator puts the breasts' share of a large bust into the Breasts slider, so 125 covers every
  estimate (163 cm / 120 kg -> Chest 119.9).
- Recipes (weights): chest_max underbust-circ-incr 2.14, torso-scale-depth-incr 1.43,
  torso-scale-horiz-incr 0.71, fat[chestFront] 4.28; chest_min underbust-circ-decr 1.69,
  torso-scale-depth-decr 1.02, thin[chestFront] 5.08. Back surface: chest_max 1.00 cm backwards
  (limit 1.5), chest_min 1.0 cm forwards (back guard unchanged). Cross-talk of chest_max: waist
  +21.0, hips +5.9, shoulderWidth +5.6 cm (the coupled solve compensates).

### bodies.json (female)
- slider `breast` (last; `"panelAfter": "chest"`), calibration, `keyEffectCm` with a `breast`
  column and rows for the two keys, `skeleton.keyJointDeltas` for them (zeros),
  `solve.ignoreEffects` = `{"chest": ["breast_min", "breast_max"], "breast": [every other key]}`
  and `derived` = `[{"id": "bust", "label": "Bust", "of": "chest", "effects": "all"}]`.
  The `breast` row ignores the other keys because the trunk keys move the underbust tape far more
  than the bust (`waist_max` -24.5, `waist_min` +15.8, `hips_max` -5.2 cm on `breast`): solving them
  out would clamp the breast keys on every heavy or slim body. The Breasts slider is therefore the
  cup difference the breast keys give on the Basis torso.
- Male: no breast slider, 18 morphs, no `solve` / `derived`.

### Review renders
`female-breast_min.png`, `female-breast_max.png` (full body), `female-breast-views.png` (torso
close-ups front / 3-4 / side: min, Basis, mid, max), `female-chest-profile.png` and
`female-chest-views.png` (regenerated), `female-breast-chest-combos.png` (+ `-profile.png`,
Basis outline in red): combinations solved like the viewer (`solve_pair`), every other measurement
at its Basis value.

## Head width (round 3, WP8) - keys and band reworked in WP13 ("Head size")

Tenth slider / measurement `headWidth` (ANSUR `headbreadth`), morphs `headWidth_min`,
`headWidth_max` appended as indices 16, 17 (the 16 round-2 keys keep names and order). Ranges
(cm, from `estimator.json` stats): female 13 / 14.8 / 17, male 13 / 15.4 / 18. Code: `HeadOp` in
`build_bodies.py`, `head_breadth` in `measure.py`.

- **Measurement.** Max x extent of horizontal slices (1 mm apart, points interpolated on edges) of
  the head between 2 cm below the top of the head and the top of the ear bump (`FaceOp` ear region or
  ear dome > 0.5 mm; on the Basis 9.75 cm F / 9.71 cm M below the top). The band is measured from
  the current top of the head (`landmarks.headBandFromTopCm`), so leg keys that lift the head do not
  move it onto the neck. On HM08 the widest skull section is right above the ears.
- **Direction.** MakeHuman `head/head-scale-horiz-incr` / `-decr` (a ~21 % left-right scale of the
  head at weight 1, reaching 25 cm down into the neck), **x component only** (the targets' small y/z
  components are dropped: the top of the head cannot move, stature is exact, head length unchanged).
- **Mask.** A plane containing the x axis through the menton (lowest midline chin point) and the
  nape (deepest point of the back-of-neck concavity): low under the chin, high at the skull base,
  i.e. along the jaw line. Weight 0 on and below it, a C2 smootherstep up to 1 at the lowest point
  of the measurement band (ramp 5.3 cm F / 6.8 cm M perpendicular to the plane), so the whole skull
  above the ears scales uniformly and cheeks / jaw / ears taper. Same formula on helper vertices.
- **Face op.** The field goes through `FaceOp.delta` like every key. FaceOp's fairing is a global
  solve over the lower face and leaked up to 0.2 mm below the plane, so a second C2 ramp
  (0 at the plane, 1 at 4 cm above, `HEAD_POST_RAMP`; 2 cm before WP9, which left a soft band across the lower face of the designed head at headWidth_max) is applied after it: nothing on or below the
  jaw plane moves (max 2e-18 m, i.e. float noise).
- **Basis.** The faced Basis head (13.99 F / 14.95 M) is widened with the same field
  (`-incr` 0.280 F / 0.152 M) to 14.80 / 15.40. Only head vertices move (Basis vertices changed: all
  within 20.3 cm F / 22.3 cm M of the head top and above the jaw plane). Region masks and helper
  transfer rows of the 16 round-2 keys are taken from the Basis *before* this step, so their offset
  fields are identical (GLB morph data equal to float32 rounding, max 7.5e-9 m).
- **Keys.** `headWidth_min` = decr 0.62 F / 0.82 M, `headWidth_max` = incr 0.76 F / 0.89 M (secant to
  0.02 cm). Effect on all other measurements 0.00 cm, on stature exactly 0; joint deltas 0 (the
  head and neck joints sit on x = 0). Effect of the 16 round-2 keys on head width: 0.00 cm.
- **Review renders:** `docs/review/<sex>-headWidth_{min,max}.png`, `<sex>-head-headWidth_{min,max}.png`.
  The all-min / all-max / preset / rig-pose reviews still use the 16 body keys only.
- Side effect: `keyEffectCm.legLength_min.shoulderWidth` changed (F -30.37 -> -29.59, M -35.35 -> -34.98):
  with the legs shortened, the fixed shoulder band reaches the head, which is now wider; that leg
  row entry was already documented as a landmark artefact.

## Skeleton, joint offsets and clips (round 3, WP6)

The viewer (WP7) depends on everything in this section.

### Rig and skin
- **Rig: MPFB2's built-in `mixamo` rig** (`data/rigs/standard/rig.mixamo.json`) with
  `weights.mixamo.json`, **52 bones** (22 body bones + 30 finger bones). Chosen because Moveset's
  retargeter recognises it natively (`mixamorig:` map in Moveset's `data/rigs.json`, incl. fingers)
  and its weights cover every body vertex (1-5 influences; the exporter keeps the top 4,
  renormalised). Fingers are kept (skin data costs only ~0.3 MB); since WP9 the clips hold a fixed
  relaxed rest hand instead of Moveset's finger curl, and the shoulder weights are smoothed (see "WP9"). `HumanService.add_builtin_rig` fits the rig to the full Basis mesh (helpers and joint
  cubes still present) before the helpers are deleted; the build asserts that our numpy evaluation
  of the joint strategies equals MPFB's fit (7e-8 m).
- Bone names in GLBs / `bodies.json` / `animations.glb` = Mixamo names **without** the
  `mixamorig:` prefix (`Hips, Spine, Spine1, Spine2, Neck, Head, LeftShoulder, LeftArm,
  LeftForeArm, LeftHand, LeftHand{Index,Middle,Pinky,Ring,Thumb}{1,2,3}, Right..., LeftUpLeg,
  LeftLeg, LeftFoot, LeftToeBase, Right...`). Order (= `skin.joints` = `bodies.json` bones =
  `animations.glb` nodes): depth-first from Hips, centre bones before Left before Right. Same for
  both sexes.
- **GLB layout** (`rig.finalize_skin` rewrites Blender's skinned export): node 0 = `Mannequin`
  (mesh + skin 0, no transform), node 1..52 = joints, node 1 = `Hips` (scene roots: 0 and 1).
  Mesh, the 16 morph targets (names / order), material and vertex order are untouched (verified:
  positions and morph positions bit-identical to the round-2/WP5 GLBs). Sizes: female 3.88 MB,
  male 3.85 MB (smaller than before because the exporter now also writes the morph normals
  sparse).

### Axis conventions ("world-aligned joint frames")
- All positions are glTF: metres, **Y up, body faces +Z, +X = the body's left**. Blender (x,y,z)
  -> glTF (x, z, -y); a rotation R -> C R Cᵀ.
- **Every joint's rest rotation is identity.** Joint node `translation` = head − parent head (Hips:
  its head); inverse bind matrix = translate(−head). So a joint's local frame is always parallel to
  the model frame in rest, for every body, and a clip's quaternion for a bone means the same
  physical rotation on any body. Blender bone rolls / bone axes play no role in the exported data.
- Moving joints for a morph (WP7): `head_b(w) = bones[b].head + Σ_k w_k · keyJointDeltas[k][b]`;
  then `bone.position = head_b − head_parent(b)` (Hips: `head_Hips`), rotations stay identity in
  rest, `boneInverses[b] = translate(−head_b)` (computed from the REST heads, not the animated
  pose). Root scale (height) is applied on the model root as before.

### Joint derivation (`bodies.json -> bodies.<sex>.skeleton`)
- `bones`: `[{name, parent, head:[x,y,z]}]` (parent `null` for Hips), heads at Basis, root scale 1.
- `keyJointDeltas`: `{key: [[dx,dy,dz] per bone]}` in contract key order, displacement at weight 1.
- Method = MPFB's: each bone head is the rig's strategy (CUBE = mean of a joint-cube vertex group,
  MEAN = mean of listed vertices) **evaluated on the full 19,158-vertex morphed mesh**. The key
  build already produces full-mesh key positions, so:
  - sculpted MakeHuman targets (segment lengths, shoulder distance, v-shape, torso scale, ...)
    carry their own joint-cube offsets (checked: e.g. `measure-upperleg-height` moves the knee
    and ankle cubes, `measure-waist-circ` moves none);
  - the leg keys keep only the vertical component on helpers too, and their floor shift applies
    to the whole mesh, so **joint deltas include the floor shift** (feet stay on y = 0);
  - the region-masked macro fat/thin fields (`fat[region]`, `thin[region]`) are diffused on body
    vertices only. Their helper / joint-cube part is MakeHuman's own macro offset for those
    vertices (what MPFB would move the cubes by) times the diffused mask sampled at the joint
    through its **skin-weight ring** (w_i = W[i,bone] · W[i,parent]: the band of vertices shared by
    the two bones meeting at the joint; tights/hair helpers used by MEAN strategies: 8 nearest
    body vertices). Body vertices are not changed by this (calibration identical).
  - Cross-check logged per key: joints re-derived from body vertices only (ring centroid of the
    whole key's body offsets) agree within 0.6 cm for leg/arm length and ~1-2 cm for most fat
    keys; the torso joints differ up to 6 cm for chest_max / waist_max because a growing belly or
    bust moves the ring centroid forward while MakeHuman's spine joints stay near the back. The
    MPFB-style values are the ones exported.
- Example (female; male identical for legs): `legLength_max`: Hips +18.0 cm y, LeftUpLeg +18.2,
  knee (LeftLeg) +7.0, ankle (LeftFoot) 0.0, everything above the hips +18.2; `legLength_min`:
  UpLeg −15.6, knee −6.2, ankle 0. `armLength_max`: elbow (LeftForeArm) [+4.2, −4.2, 0], wrist
  (LeftHand) [+5.9, −6.8, +4.3]. `shoulderWidth_max`: LeftArm +4.2 cm x (male +6.1).

### Clips (`public/mannequin/animations.glb`, 0.40 MB)
> **Superseded in round 6 (WP15/16):** the viewer now plays `animations_mixamo.glb` from
> `blender/build_animations.py` (section "WP15/16" below). `build_bodies.py` / `rig.py` still write
> this file and its code is kept; nothing in the viewer reads it any more.

- Skeleton-only GLB: nodes = the 52 joints (same names / order, world-aligned frames, rest =
  **female Basis** heads), scene root = node 0 `Hips`. Animations named exactly `idle`, `walk`,
  `run`, `armRaise`; LINEAR samplers, 30 fps, baked (one key per frame), a `rotation` channel for
  every joint and a `translation` channel only on Hips. Loops: last key = first key (three.js
  `LoopRepeat` is seamless). `asset.extras` holds `hipsRest`, per-clip info and credits.
- Durations: idle 8.00 s (241 keys), walk 1.00 s (31 keys, 2 steps), run 0.733 s (23 keys),
  armRaise 3.60 s (109 keys, not a loop).
- **Hips translation** is the absolute Hips position of the animation skeleton. Apply it as an
  offset: `hips = bodyHipsRest + (track − hipsRest) · (bodyHipsRest.y / hipsRest.y)`, with
  `hipsRest = asset.extras.hipsRest` (= the Hips node translation) and `bodyHipsRest` the current
  morphed body's Hips head. This keeps the vertical bob and sway; the clips stay in place (no root
  travel: walk/run Hips z stays within 0.2 cm).
- Sources:
  - `idle`, `walk`, `run`: **Moveset Free** (procedural; `core.sample_clip` for the `normal`
    state's idle / walk and the library action `run`), retargeted to the MPFB rig in Blender with
    Moveset's own `retarget.Retarget.pose` (travel 0 = in place), sampled at 30 fps; Blender pose
    matrices are converted to world-aligned local rotations (FK of the converted data is asserted
    against Blender's posed heads, < 0.2 mm). Moveset build override `arm_out = 7` deg (arm
    clearance; default 3), walk `toeoff = −14` (default −23).
  - Fixes applied on top of Moveset (all in `rig.py`): (1) MPFB's mixamo rig is not
    roll-symmetric (LeftHand −2.986 vs RightHand 3.120 rad) and Moveset reads the palm axis from
    the hand roll, so the right arm came out twisted 13 deg vs the left; the right bones get the
    mirrored left rolls before baking (residual ~5 deg; WP9 then makes the clips exactly
    symmetric by construction). (2) Moveset's foot puts the ball on the
    ground; the MakeHuman toe joint is 1.8 cm above the sole, so ball / toe targets are raised by
    that height (planted feet were 7 deg toes-down, 1.5 cm in the floor). (3) Push-off: per frame
    extra toe dorsiflexion (≤ 30 deg) and then foot dorsiflexion (≤ 15 deg) by bisection on the
    female mesh so no foot vertex goes below the floor, the extra toe bend released over one more
    frame. Result on the female Basis: lowest point per frame idle +0.1 cm, walk −0.3..+0.2 cm,
    run −0.2 cm in stance; male −0.3 (idle) / −1.2 cm (walk) worst case.
  - `armRaise`: **authored** (`rig.arm_raise_clip`), re-authored in WP9 (shoulder rhythm, "Y" top,
    no upper-arm twist; see "WP9"). The WP6 version (90 deg twist at the shoulder, overhead) was
    rejected.
  - WP9 clean-up of all clips (`rig.clean_clips`, see "WP9"): finger curl / wrist bend removed,
    exact mirror symmetry, Neck / Head pitch artefact removed, palms towards the thighs, arms out.
- Quaternions are `[x, y, z, w]` in the world-aligned frames, no sign flips between keys.

### Review renders (`docs/review/`)
`anim-<clip>-<sex>.png` (6 evenly spaced frames, front three-quarter, floor with shadows),
`rig-pose-<sex>-<case>.png` (cases basis, legLength_max, legLength_min, all-max, all-min; left hip
30 deg + knee 90 deg, right elbow 90 deg, left arm raised 115 deg; front / side / 3-4 + an x-ray
side view with the posed joints in red) and `anim-walk-midstride-all-max-<sex>.png`. All are
skinned in numpy from the exported GLB + animations.glb data with the viewer's maths (joints moved
by the weighted deltas), not by Blender's armature, so they show what the viewer will get.

### Slider -> MakeHuman target mapping (weights actually used, female / male)

| key | components (weight F / M) |
|---|---|
| shoulderWidth_max | measure-shoulder-dist-incr .64/.93, torso-vshape-incr .69/1.00, upperarm-shoulder-muscle-incr (l+r) .57/.36, torso-scale-horiz-incr (cap .5) .22/.32 |
| shoulderWidth_min | measure-shoulder-dist-decr .28/.50, torso-vshape-decr .55/.99, upperarm-shoulder-muscle-decr .47/.14, torso-scale-horiz-decr .17/.31 |
| chest_max (WP10) | F: measure-bust-circ-incr (cap .5) .86, measure-underbust-circ-incr 1.72, torso-scale-depth-incr 1.72, torso-scale-horiz-incr (cap .5) .86, fat[chestFront] (cap 3) 5.16, cupsize=1 (cap .4) .69 (all pinned, scaled x1.72); M: measure-underbust-circ-incr 1.20, torso-scale-horiz-incr .60, fat[chestFront] 3.61; then the back guard |
| chest_min (WP10) | measure-bust-circ-decr .79/1.00, measure-underbust-circ-decr .20/.51, torso-scale-depth-decr .10/.25, thin[chestFront] 1.97/3.00, cupsize=0 (F only) .28; then the back guard |
| waist_max | measure-waist-circ-incr 1.36/1.27, stomach-pregnant-incr (cap .7) .95/.89, fat[waist] 2.71/2.55 |
| waist_min | measure-waist-circ-decr 1.30/1.10, stomach-pregnant-decr .91/.77, thin[waist] 2.61/2.19 |
| hips_max | measure-hips-circ-incr (cap .8) 1.08/1.00, buttocks-volume-incr (cap .8) 1.08/1.00, fat[hips] 2.70/2.51 |
| hips_min | measure-hips-circ-decr 1.13/1.10, buttocks-volume-decr 1.13/1.10, thin[hips] 2.25/2.21 |
| thigh_max | measure-thigh-circ-incr (cap .4) 1.08/.08, fat[thigh] 5.38/1.95 |
| thigh_min | measure-thigh-circ-decr (cap .6) .77/.81, thin[thigh] 2.55/2.70 |
| upperArm_max | measure-upperarm-circ-incr (cap .6) .79/.62, upperarm-fat-incr (l+r, cap .6) .79/.62, fat[upperArm] 2.64/2.06 |
| upperArm_min | measure-upperarm-circ-decr .60/.78, upperarm-fat-decr .43/.47, thin[upperArm] .75/.93 |
| armLength_max/min | measure-upperarm-length-incr .86/.92 + measure-lowerarm-length-incr .79/.86; decr 1.13/1.22 + 1.04/1.13 |
| legLength_max/min | measure-upperleg-height-incr 1.08/1.07 + measure-lowerleg-height-incr .86/.85; decr 1.25/1.32 + 1.05/1.11 |

(All targets under MPFB `data/targets/{torso,arms,legs,stomach,buttocks,breast,macrodetails}`.
The exact numbers per build are in `bodies.json -> build.keyRecipes`.) Weights above the cap mean
every component was pinned and the whole mix was scaled further: the ranges in section 4 go well
beyond MakeHuman's own extremes (e.g. female waist 135 cm, thigh 85 cm at the gluteal fold).

Targets inspected but not used: `upperleg-fat`, `upperleg-scale-*` (cylindrical bulge with a hard
edge at the knee / mid-thigh balloon), `measure-thigh-circ` above ~0.5 (saddle-bag lumps),
`measure-bust-circ` above ~0.5 (lumpy upper back), `measure-napetowaist/waisttohip` (they change
stature), `upperlegs-height-*`/`lowerlegs-height-*` (identical to the `measure-*-height` targets).

### MakeHuman target files (verified)
- `.target.gz`, lines `index dx dy dz`, sparse, indices into the full 19,158-vertex HM08 mesh
  (body 0..13379, then tongue/eyes/teeth/eyelashes/genital/tights/skirt/hair helpers and joint
  cubes). Units: MakeHuman decimetres; MPFB scale 0.1 -> metres.
- Axes: MakeHuman (x, y, z) -> Blender (x, -z, y), i.e. `x, -p[3], p[2]` as in
  `TargetService._target_string_to_shape_key_info`.
- `l-`/`r-` targets exist per side; both are always added (`Targets.lr`). Every key is also
  averaged with its mirror image (`hm08.mirror` is an involution, asserted).

## Measurement definitions (measure.py)

Blender coordinates (Z up, metres, body faces -Y, left = +X); convex-hull perimeters = tape.

| metric | definition |
|---|---|
| height | z extent |
| shoulderWidth | x extent of all vertices in [shoulder-joint z - 1 cm, + 6 cm] (arms included). The band starts just below the joint so the A-pose upper arm does not inflate it; with it MakeHuman's own proportions at weight 0.75 land on the ANSUR means (45.0 F / 51.2 M) |
| chest | horizontal torso loop (the slice component that contains x = 0) at nipple height |
| waist | same at navel (omphalion) height |
| hips | same at the height of the most posterior buttock point |
| thigh | left thigh loop at crotch height - 2.5 cm (the gluteal furrow sits at crotch level +-1 cm on HM08, found from the posterior profile); touching thighs are clipped at x = 0 |
| upperArm | arm loop in the plane through the shoulder->elbow midpoint, normal = that axis |
| armLength | acromion (top of the shoulder above the joint) -> elbow ring centre -> wrist ring centre (two segments, ANSUR acromion-radiale + radiale-stylion along the bent A-pose arm) |
| legLength | crotch height: lowest point of the x = 0 slice above 25 % of stature |

Landmark heights / planes are fixed on the Basis and written to `bodies.json -> landmarks`
(glTF coordinates). Nipple and navel are HM08 vertex indices found once on MakeHuman's default
female (clear apex and dimple) and reused for both sexes (same topology); detecting the nipple
on the male each time made the Basis Newton solve oscillate between two pectoral points. The joint
centres come from MakeHuman's joint helper cubes (`joint-l-shoulder`, `-elbow`, `-hand`).

## Cross-talk (cm change of each measurement at weight 1, female; male similar)

`bodies.json -> build.keyEffectCm` has the full matrix for both sexes. The main off-diagonal
terms: waist_max -> hips +25, hips_max -> waist +15 / thigh +13, thigh_max -> hips +24,
chest_max -> waist +11, shoulderWidth_max -> chest +6 (F) / +13 (M), upperArm_max -> shoulder
+8 (F). They are the price of smooth, broad regions (narrow bands made rings and tyres). The viewer
can decouple them with this matrix (solve the 8 morph weights by least squares) if exact
combined measurements matter. The leg-length rows are not meaningful for the circumferences
(the body moves past the fixed landmark heights); use `legStatureDeltaCm` for stature.

## Renders

Workbench, studio light, single colour, mild screen-space curvature, orthographic, 1740x1200,
front / left side / back side by side, layout fitted to the morphed mesh. `<sex>-basis.png`,
`-all-min`, `-all-max`, one per key, and `-preset-{short-heavy,tall-thin,athletic}.png` (preset
measurements in `PRESETS`, root scale and weights computed exactly like the viewer, section 4).

Head close-ups (round 3): `<sex>-head.png`, `<sex>-head-all-max.png`, `<sex>-head-all-min.png`,
EEVEE, 900 px per panel, front / three-quarter (40 deg) / side; a camera + light rig (warm key front
left, cool rim behind right, weak fill and top light) turns around the head so each panel is lit
the same way relative to the view; panels stitched with numpy.

## Blender / MPFB quirks hit

- New shape keys start with value 1.0 in Blender 5.3 (`shape_key_add`), and the glTF exporter
  writes the key values as the default `weights`. Every key is set to 0 explicitly.
- `create_human(feet_on_ground=True)` applies transforms after the macros; with numpy evaluation
  it is simpler to create with `feet_on_ground=False` and floor manually.
- MPFB macro interpolation uses open intervals: age 0.5 is exactly "young", muscle/weight 0.5 is
  exactly "average"; `cupsize = firmness = 0.5` loads no breast target at all (the
  `averagecup-averagefirmness` combination is skipped by MPFB).
- `ExportService._delete_vertex_group` works headless (edit-mode operator) and keeps the order
  of the remaining vertices, so HM08 body indices stay valid after deleting helpers.
- World-space cavity in Workbench turns every HM08 edge loop (forearm, upper thigh, waist) into
  a dark line; the renders use mild screen-space curvature instead.
- Morph normal deltas are still exported dense (`export_try_sparse_sk` only sparsifies
  positions): 13,380 vertices -> 4.56 MB per GLB.

## Known limitations (see also the review in PLAN.md section 11)

- Large ranges are reached by extrapolating MakeHuman's fat shape (diffused) up to 2.7x
  (female thigh 5.4x) and measure targets up to 1.36. Solo `_max` keys therefore look like one
  extreme feature on an average body (e.g. `female-hips_max.png`, `female-thigh_max.png`: a very
  pear-shaped figure; `male-chest_max.png`: obese chest with moobs). Combined presets look natural.
- `*-legLength_min.png`: the shortened legs show a sharper back-of-knee crease and (male) a faint
  line across the upper thigh; HM08 edge loops emphasised by the vertical compression.
- `*-all-max.png`: MakeHuman's obese back rolls are visible as soft horizontal folds on the back;
  upper arms rest against the breast / torso sides (contact, no visible pass-through).
- Round 3 / WP9 residuals (see PLAN.md WP9 status): faint stretch lines on the upper chest at the
  halfway point of the arm raise; the chin meets the neck in a soft fold when the idle head bows;
  a faint chin-contour arc in three-quarter views; a faint streak at the male temple and slight
  cheek unevenness in profile under the raking light; at the top of the arm raise the fingers keep
  some of the rest hand's metacarpal fan.
- Round 4 / WP10: see PLAN.md section 13 status (nose underside shadow, small faceting at the top
  of the ear's helix in zoomed raking light, male chest_max moobs with a pointed profile and a crease
  under them, female chest_max cross-talk on the waist +26.7 cm).
- Round 3 / WP6 (clips, skin), before WP9: on heavy bodies the
  hanging upper arms sink into the flanks and the thighs merge during walk
  (`anim-walk-midstride-all-max-*.png`) - left to the viewer's body-size-aware offset (WP7).
  The clips are retargeted on the female Basis; on the male the stance foot can sit up to 1.2 cm
  in the floor.

## WP15/16 (round 6): Mixamo clips, upright posture (`blender/build_animations.py`)

Standalone (does not import `build_bodies.py` / `rig.py`; GLB io, FK, skinning and the Workbench
review renderer are copied in). Reads `data/mixamo/*.fbx`, `public/mannequin/bodies.json` (skeleton)
and `public/mannequin/<sex>.glb` (mesh + weights); writes **`public/mannequin/animations_mixamo.glb`**
and `docs/review/anim2-*.png`.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_animations.py -- \
        --out public/mannequin/animations_mixamo.glb --docs docs/review [--cache DIR] [--no-review] [--stats FILE]

~45 s (12 s FBX import; `--cache` stores the imports as npz). Exit 0 includes a read-back check (FK
of the stored data = the authored poses, first key == last key).

### Sources (Mixamo, FBX binary, without skin, 30 fps, in place)
All seven files share one 65-bone `mixamorig:` skeleton (armature scale 0.01, cm; T-pose rest,
Hips 1.043 m, facing glTF +Z) and every file's last frame duplicates its first (closure 0 deg except
run_male 0.59 deg, dance 0.11 deg). idle_female 299 frames (9.93 s, weight shifts, 12 cm hips sway),
idle_male 251 (8.33 s, nearly static), walk_female 30 (0.97 s, catwalk: feet land 4-5 cm across the
midline, 4.8 cm hips sway), walk_male 32 (1.03 s), run_female 23 (0.73 s, hunched with a deep knee
bend, 19 deg trunk lean, 14 cm bob), run_male 26 (0.83 s, chin up, loose open hands crossing in
front of the chest), dance 72 (2.37 s, bouncy bent-knee groove with the forearms held in front of
the chest). No hips drift in any clip.

### Retarget (per bone, per frame; glTF frame)
`D_b(f) = A_b(f) A_b(rest)^T` (world rotation of the Mixamo bone away from its T-pose), our world
rotation `G_b(f) = D_b(f) O_b`, locals `L_b = G_parent^T G_b`. `O_b` maps our rest bone frame onto the
Mixamo one (frames = bone direction head -> child head + a reference axis):
- legs: reference = world X (knee faces forward); arms: reference = the **elbow hinge** (ours from
  the bent A-pose elbow, Mixamo's estimated in the forearm's rest frame from every bent-elbow frame of
  all clips: (0, -1, 0) for the left arm in the T-pose); hand / fingers: reference = the **palm
  normal** (index1 x pinky1 from the wrist). The wrist twist left over in the source rest pose is
  split half to the forearm, half to the hand (it is tiny: 0.3 deg F, 2.6 deg M).
- torso, neck, head, clavicles, feet, toes: `O = I` (orientation bones: both rests stand neutral).
  Direction matching there would shrug the MPFB clavicle (its Shoulder->Arm vector points 33 deg
  down) and pitch the foot 20 deg toes-down (different ankle / ball joint heights).
- Hips = our Hips head + (Mixamo hips - rest) x (our hips height / 1.043).
- Verified per frame (max over all frames, both sides): palm normal vs source 0.6 deg, hand direction
  0.0-0.1 deg, foot forward 0.4 (F) / 1.1-1.7 (M) deg, sole normal 0.0-0.2 deg.

### Fixes (`FIX` constants), in order
1. loop closure ramp over the last 0.5 s (only run_male / dance have residuals); linear hips drift
   removal (0 cm in all clips);
2. **track width** (walk / run): each thigh abducted by one constant angle so a low (stance) ankle is
   >= 3 cm (walk) / 2.5 cm (run) to its own side of the pelvis centre, foot orientation kept: walk_female
   6.2 / 5.4 deg, run_female 2.0 / 8.0 deg, run_male 5.3 / 2.6 deg, walk_male none;
3. **posture** (constant offsets, the source's motion around them kept): mean Spine2 lean, Neck lean
   and Head pitch moved to targets (idle -1.5 / 0 / 0.5 deg, walk -1 / 0 / 1, run 7 / 2 / 3, dance head
   5) - chest correction spread 15/35/50 % over Spine/Spine1/Spine2 (no lumbar swayback);
4. **idle knees**: flexion beyond the rest bend scaled to 25 % with 2-bone IK keeping the ankles
   planted (the Mixamo idles stand on 20-30 deg knees; now ~11 deg on the weight leg, the relaxed leg
   stays softer);
5. **floor contact** on that sex's Basis mesh: per frame the lowest foot vertex = 0 whenever a source
   foot is on the floor (sole proxy < 1 cm), else the scaled source height (run flight);
6. **arm clearance** on the Basis mesh (lateral silhouette, forearm / hand >= 1.5 cm, lower upper arm
   >= -0.5 cm): per-frame shoulder abduction, max-filtered and smoothed, faded out as the arm rises:
   idle_male left 11.3 deg (its source hand hangs 4.4 cm inside the thigh), walk 6-7 deg max, run
   <= 4 deg, dance 14 deg briefly, idle_female 0;
7. **armRaise_<sex>** - since round 8 (WP18) from the user's Mixamo clip, see "WP18" below. The old
   authored raise (rig.py WP9 recipe per side: "Y" in the scapular plane to 32 deg off vertical,
   clavicles 30 deg (u^1.6) + 8 deg protraction, Spine1/2 4 deg, on that sex's cleaned idle) is kept in
   `arm_raise()`; `FIX["raise_source"] = "authored"` restores it byte-identically.

### WP18 (round 8): armRaise from `data/mixamo/arm_raise.fbx`
**Source:** 188 frames (6.23 s, 30 fps), same 65-bone skeleton, a closed loop (first frame == last,
0.0001 deg). Both hands hang at the sides (~14 deg off vertical, loose fists); the **right arm** is
raised straight **forward** (shoulder flexion, elbow almost straight, palm down) to about shoulder
height (peak ~92 deg at 1.43 s, hand at shoulder level), lowered by ~2.6 s; after a pause the **left
arm** does the same, a bit higher (peak ~102 deg at 4.47 s), down by ~5.8 s; rest to the end. The
head follows the raised hand (nods ~19 deg down at the peak), the chest rotates slightly toward it,
hips sway ~1 cm / 3 cm forward; feet planted; no finger motion (static relaxed curl). The source
stance leans forward a little (torso Hips->Neck +4.4 deg F / +7.9 deg M at frame 0, vs the corrected
idles -3.4 / +0.6) - kept, by decision (no posture targets on user-chosen clips).
**Fit only** (`mixamo_arm_raise`): same retarget as the other clips (palm normal vs source 0.6 deg,
feet 0.4 / 1.1 deg); loop closure / drift removal (both 0); floor contact on each sex's Basis mesh
(lowest foot vertex 0.0 cm every frame, hips +0.4..0.6 cm); **penetration guard** `pen_guard` (true
inside test against the torso / breast / hip / thigh surface via a BVH, arm vertices >= half an upper
arm from the shoulder): the hanging upper arm of the slim Mixamo pose sinks into our fuller flanks by
up to 1.9 cm (F right) / 3.2 cm (M right) / 1.7 cm (M left) / 0.8 cm (F left); the smallest extra
abduction that leaves <= 0.5 cm (`FIX["raise_pen_cm"]`), max-filtered / smoothed, faded out as the arm
rises (so the forward raise path is untouched): F 5.1 / 1.0 deg, M 10.8 / 4.9 deg (right / left, max).
No posture, knee, track or clearance styling. The elbow-hinge estimate still uses the seven base
clips only, so the other clips are byte-identical. `asset.extras.clips.armRaise_*`: `loop: true`,
`source` names the FBX; the viewer keeps its 0.8 s hold before repeating (start == end pose, no jump).
Review: `docs/review/anim3-armRaise-<sex>-front.png` / `-side.png` (10 frames incl. both peaks),
`-shoulders.png` (each peak: front / outside / behind / low; rows 3-4 = heavy body from the viewer's
solver, F 163/120, M 176/120), `-hands.png`, `-heavy-front.png` / `-heavy-side.png`; run with
`--review-armraise-only --heavy <json {sex: {influences, h, w}}>`. The `anim2-armRaise-*` images are
the old authored raise.

### File (`animations_mixamo.glb`, 1.06 MB; 0.92 MB before WP18)
Same layout as `animations.glb` (52 joints, female Basis heads, LINEAR, 30 fps, rotation on every
joint, translation on Hips, last key == first key). Clips: `idle_female`, `idle_male`, `walk_female`,
`walk_male`, `run_female`, `run_male`, `dance`, `armRaise_female`, `armRaise_male`. `asset.extras`:
`hipsRest` (female), `restSkeletons.{female,male}` (`hipsRest`, joint translations), `clips.<name>`
(`keys`, `duration`, `loop`, `rest`, `sex`, `source`), `credits`. **Per-sex rest:** clips are authored
on their own sex's Basis skeleton; the stored Hips track is `hipsRest + (T_sex - hipsRest_sex) *
hipsRest.y / hipsRest_sex.y`, so the viewer's usual remap gives `T_sex` exactly on that sex's Basis
body; the viewer's grounding FK uses `restSkeletons[rest]` (see docs/NOTES.md). `dance` is authored on
the female skeleton and remapped onto the male like the old clips.

### Numbers on the Basis bodies (build log)
Lowest foot vertex per frame: 0.0 cm in every stance frame of every clip (run flight up to 0.4 F /
2.4 M cm; dance on the male body -1.0..+0.1 before the viewer's grounding). Stance foot slide
(contact patch speed): idle 0.2 (F) / 0.0 (M) cm/s; walk 153 / 164 cm/s and run 268 / 251 cm/s = the
in-place treadmill speed of the source (inherent, uniform). Hand-to-body (thigh / hips / torso)
minimum: idle 2.8 / 2.2, walk 2.1 / 4.5, run 5.9 / 3.0, dance 2.6 / 1.0 (male, remapped), armRaise
0.9 / 5.1 cm (WP18 Mixamo raise).

### Posture (side view, `anim2-posture-<sex>-side.png`: rest | old idle x2 | new idle x2)
Old Moveset idle at frame 0: trunk lean +4.1 (F) / +7.8 (M) deg forward, neck +31 / +19, head 9.6 deg
nose-down, knees 16 / 10 deg - the slouch the user saw. New idle: trunk -3.6 / +0.5, neck = rest,
head -1.4 / +1.7 deg, knees 18 / 11 (F, relaxed / weight leg), 26 / 9 (M). The **rest mesh itself is
not slouched** (side view upright, head level; rest neck chord 21.5 deg F / 9.4 deg M is just where
MPFB puts the Neck / Head joints).

### Review renders
`anim2-<clip>-<sex>-front.png` / `-side.png` (8 evenly spaced frames; per-sex clips on their own sex,
dance on both), `anim2-hands-<sex>.png` (idle / walk / run / dance rows, 3 frames x both hands from
the outside), `anim2-feet-<sex>.png` (4 frames x both feet, profile), `anim2-posture-<sex>-side.png`,
`anim2-rest-<sex>.png`. Web checks: `docs/review/web-r6-anim-*.jpg`.
