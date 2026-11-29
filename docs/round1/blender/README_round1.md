# Blender mannequin build (WP1)

Builds `public/mannequin/mannequin.glb` + `mannequin.json` and the review renders
`docs/mannequin-{basis,all-min,all-max}.png` entirely from code (PLAN.md sections 4, 5, 7).

## Run

From the project root (quote the path: it contains `:`):

```bash
/Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_mannequin.py -- \
  --out public/mannequin/mannequin.glb --manifest public/mannequin/mannequin.json
python3 blender/check_glb.py            # contract check, exit 0 = pass
/Applications/Blender.app/Contents/MacOS/Blender -b -P blender/measure.py -- \
  --glb public/mannequin/mannequin.glb --manifest public/mannequin/mannequin.json   # re-measure the GLB
```

The build takes about 4 s on an M-series Mac and is idempotent: it starts from factory settings and
overwrites its outputs. Relative paths are resolved against the project root. Extra flags:
`--docs DIR` (render directory, default `docs`), `--no-render`, `--per-key-renders DIR` (debug:
one front+side render per shape key). Any exception exits with code 1.

Files:
- `build_mannequin.py`: the pipeline below.
- `measure.py`: pure-numpy measurements (`circumference_at`, `upper_arm_circumference`,
  `shoulder_width`, `stature`, `inseam`, `arm_length`, `measure_all`). It also runs standalone in
  Blender, imports the GLB, and checks every morph against the manifest.
- `check_glb.py`: plain-Python GLB/manifest validator (no third-party packages).

## Construction path: procedural SDF (MPFB2 not used)

MPFB2 is installed in this Blender, but the procedural result was good enough, so the asset uses
no MakeHuman data.

1. **SDF body** (numpy, 5 mm grid, about 7.7 M samples): a lofted superellipse torso (keyframed
   half-width / half-depth / centre / exponent per height, Gaussian-smoothed), plus round cones
   (exact SDF) and ellipsoids for neck, egg head, trapezius, deltoids, arms, mitten hands, legs,
   calves and feet. Parts are joined with polynomial smooth-min. The two legs are unioned into
   their own field first and then blended into the body as a whole (k = 3.5 cm), so the thighs
   do not web together and the crotch height stays under control. Soles are cut flat at z = 0.
2. **Polygonise** with the OpenVDB Python module bundled with Blender (`FloatGrid.copyFromArray`
   + `convertToQuads`). This gives about 93k vertices.
3. **Voxel remesh** in Blender (`Mesh.remesh_voxel_size`, about 11 mm), chosen so the result has
   17k–20.5k vertices (19,088 now). Then 25 Taubin smoothing passes (numpy, volume-preserving),
   then a bmesh triangulation.
4. **Basis calibration.** The design lands within about 5 % of the default column. The Basis is
   then nudged with the same regional deformations the morphs use (leg-length shift, neck-length
   shift for stature, rigid shoulder shift, torso / thigh / arm radial scaling). It runs as
   Gauss-Seidel rounds of secant solves until every metric is within 0.15 cm, and the script
   asserts ±1.5 cm.
5. **Region weights** (also written as vertex groups `chest`, `waist`, `hips`, `thigh`,
   `upperArm`, `armLength`, `legLength`, `shoulderWidth`, `arms` for inspection):
   - Arm mask: a point counts as arm when it is closer to the arm surface (radius profile along
     the axis) than to the torso loft surface. The transition is soft (±1.5 cm) and fades out
     above the shoulder joint.
   - Chest / waist / hips form a smooth **partition of unity** between the landmark heights.
     Each key is exactly 0 at the other keys' measurement heights, and combined extremes
     interpolate instead of forming rings.
6. **Shape keys** (Blender shape keys relative to Basis, 16, in contract order). Each amount
   `p` is found by a secant search on the measured value (1–2 iterations):
   - `chest`, `waist`, `hips`: radial scaling around the torso centre line `(0, yc(z))`. For
     `_max` the growth is anisotropic: lateral 0.55 / 0.75 / 0.85 and front-back 1.15 / 1.10 /
     1.05 per unit, so the torso does not swallow the hanging arms. `_min` is isotropic.
   - `thigh`: radial scaling around each thigh axis (hip joint to knee). The inner side grows at
     45 % and is clamped so it never crosses x = 0.004 m. The midline is held fixed.
   - `upperArm`: radial scaling around each arm axis at mid-biceps. The side facing the body
     grows at 35 % for `_max`.
   - `shoulderWidth`: lateral translation. Above the armpit every vertex uses one monotone ramp
     in |x|, which cannot fold. Below it the arms and upper torso flanks translate. For `_min`
     the arm translation fades to 35 % at the elbow, so narrow shoulders do not drive the arms
     into the chest.
   - `armLength`: translation along the arm axis with a C1 ramp from the shoulder joint (0) to
     the wrist (1). The hand is rigid.
   - `legLength`: +z translation with a C1 ramp from just above the ankle (0) to the crotch (1).
     Everything above the crotch (and the arms) moves fully. Feet stay on the floor.
7. **Export** the GLB, write the manifest and render with Workbench (front and side in one
   image, using a linked duplicate rotated 90°).

## Measurement definitions (measure.py)

All measurements are taken on the Blender mesh (Z up, metres). Circumferences use the **convex hull
perimeter** of the slice loop, which is what a tape measure reads.

| metric | definition |
|---|---|
| stature | z extent |
| shoulderWidth | x extent of vertices within [shoulder-joint z − 2 cm, + 6 cm] (bideltoid band) |
| chest | horizontal torso loop at 0.722 × stature |
| waist | horizontal torso loop at the narrowest Basis torso height, searched in 0.585–0.655 × stature (0.62 now) |
| hips | horizontal torso loop at 0.522 × stature |
| thigh | horizontal loop of one thigh, 4 cm below the Basis crotch |
| upperArm | loop of one arm in the plane perpendicular to the arm axis at mid-biceps (12.75 cm down the axis) |
| armLength | shoulder-joint centre to the centroid of the Basis wrist vertex ring (that ring follows any morph) |
| legLength (inseam) | lowest point of the x = 0 slice (crotch) to the floor |

Measurement heights are fixed on the Basis and stored in the manifest under `landmarks`
(`heightsCm`, `fractions`, shoulder joints and arm directions in glTF coordinates). Each key is
measured alone at weight 1, as PLAN.md requires.

## Blender / exporter quirks hit

- **Normal deltas of morph targets are exported dense.** `export_try_sparse_sk` only makes the
  POSITION deltas sparse. At 35k vertices the GLB was 9.9 MB, mostly 16 dense normal accessors.
  The vertex budget was therefore set to about 19k, which gives 5.57 MB (contract < 6 MB). If the
  budget has to grow, post-process the normal accessors into sparse ones.
- `export_apply=True` is harmless here because the mesh has no modifiers when exporting: remesh,
  smoothing and triangulation are all applied before any shape key exists. With live generative
  modifiers the exporter would drop the shape keys.
- Morph names arrive in `mesh.extras.targetNames`. `check_glb.py` verifies them.
- The base colour is written in **linear** space (0.6939, 0.6939, 0.6724). It displays as sRGB
  #D9D9D6.
- `bpy.ops.object.voxel_remesh()` works headless once the object is active and selected. The
  output vertex count is about 1.45 × area / voxel².
- `Material.use_nodes` is deprecated in 5.x (the node tree already exists). It is only set when
  `node_tree` is None.
- Under `-P`, a script imported as a module still has `bpy`. That made it easy to debug the
  weights from a scratch script with `import build_mannequin`.
- The MPFB extension logs `[INFO]` lines on startup. Use `--factory-startup` for quieter logs;
  the build does not depend on any add-on.

## Known limitations

- At all-max the belly and hips form a soft overhang and the bust is large. That is plausible for
  125/120/130 cm but not pretty. Faint horizontal shading bands from the profile keyframes show up
  under 1.5–1.7× radial growth.
- At shoulderWidth_min (36 cm) the A-pose armpit is tight. There is a soft contact crease where
  the upper arm meets the chest side.
- Combining shoulderWidth_min with chest_max can make the arm and torso intersect slightly. All
  contract extremes (all-min, all-max) are fine.
- legLength stretches thigh and shin together (ankle-to-crotch ramp), rather than shin only.
