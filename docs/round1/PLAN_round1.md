# MyCloset — Parametric Mannequin: Plan & Build Instructions

Date: 2026-11-28. This file is the single source of truth for this round. Every agent working on
the project reads it first and follows the contracts in it. If something in it must change, change
the file and say so in your report.

## 1. Goal

A web page that shows a 3D **stylized shop mannequin** whose body can be reshaped with **one slider
per body measurement**. Moving a slider deforms only the relevant body part, smoothly, in real time.

Confirmed decisions (2026-11-28):

| Topic | Decision |
|---|---|
| Rendering | Three.js in the browser, Vite dev server |
| Body source | Base mesh built in **Blender 5.3** by script, one shape key (morph target) per slider extreme, exported as GLB |
| Slider set | **Core body-part set** (9 sliders, section 4) |
| Look | Stylized, faceless, smooth shop-mannequin; **one body** (no gender toggle); matte light-grey material |
| Scope | Mannequin + sliders + orbit camera + reset only. **No clothes, no shop site, no height/weight auto-estimate** this round |
| Screen | Desktop |
| Language | Code, comments and docs in English. UI labels in English |

Out of scope (do not build): garments, cloth simulation, product pages, saving avatars, rig/animation,
gender toggle, regression from height/weight, mobile layout.

## 2. Environment & constraints

- macOS. Blender 5.3.0 at `/Applications/Blender.app/Contents/MacOS/Blender`. Node v25, npm 11.
- **The project path contains a `:`** (`새로운패러다임의취업:창업`). This breaks `npx` and `npm run`.
  Always start Vite directly: `node node_modules/vite/bin/vite.js` (see section 6). `npm install` works.
- Work only inside `MyCloset/`. Do not create files outside it (except Blender temp output if needed,
  which goes in the system temp dir).
- No git repo yet. Do not initialise one unless the user asks.
- Everything must be reproducible from scripts: no hand-sculpted `.blend` files as the only source.
  A `.blend` may be saved as a by-product for inspection.

## 3. Architecture

```
Blender (python, headless)                     Browser (Vite + three)
blender/build_mannequin.py  ──► public/mannequin/mannequin.glb  ──► src/mannequin.js (GLTFLoader, morph driver)
                            ──► public/mannequin/mannequin.json ──► src/ui.js (slider panel built from manifest)
blender/measure.py (calibration, used by build)                    src/main.js (scene, camera, lights, floor)
```

- The GLB carries the base mesh plus **two morph targets per non-height slider**: `<id>_min` and
  `<id>_max`, sculpted so the body measures exactly the slider's `min` / `max` cm value.
- The browser maps a slider value `v` to morph weights:
  - `v < default` → weight(`<id>_min`) = (default − v) / (default − min), weight(`<id>_max`) = 0
  - `v ≥ default` → weight(`<id>_max`) = (v − default) / (max − default), weight(`<id>_min`) = 0
- `height` is **not** a morph: it is a uniform scale of the mannequin root, `scale = v / baseHeightCm`.
- Morphs are additive and independent (Blender shape keys relative to Basis). Overlap between regions
  is handled by smooth falloff weights, so combined extremes still look plausible (no spikes, no
  self-intersection at the waist/hip boundary).

## 4. Slider specification (the contract)

Units are centimetres. "Default" is the base mesh (Basis shape) and must measure these values.

| id | Label | min | default | max | Body region deformed | Measurement definition |
|---|---|---|---|---|---|---|
| `height` | Height | 150 | 170 | 195 | whole body (uniform scale) | floor to top of head |
| `shoulderWidth` | Shoulder width | 36 | 44 | 56 | shoulders / upper arms move outward, clavicle area widens | horizontal distance between the outermost points of the two shoulders (bideltoid) |
| `chest` | Chest | 75 | 92 | 125 | torso band around the chest, falloff to armpits and mid-ribs | horizontal circumference at chest height (nipple line) |
| `waist` | Waist | 60 | 76 | 120 | torso band at natural waist, falloff to ribs and hips | horizontal circumference at the narrowest torso point |
| `hips` | Hips | 80 | 96 | 130 | pelvis / buttocks band, falloff to waist and upper thigh | horizontal circumference at the widest point of the hips |
| `thigh` | Thigh | 42 | 55 | 75 | both upper legs, radial around each leg axis, falloff to hip and knee | circumference of one thigh just below the crotch |
| `upperArm` | Upper arm | 22 | 29 | 42 | both upper arms, radial around each arm axis, falloff to shoulder and elbow | circumference of one upper arm at mid-biceps |
| `armLength` | Arm length | 38 | 46 | 60 | arms lengthen from the shoulder joint downward (hands move down) | shoulder joint to wrist |
| `legLength` | Leg length | 65 | 78 | 95 | legs lengthen; feet stay on the floor, everything above the knees moves up | inseam: crotch to floor |

Rules:
- Pose: standing A-pose, arms slightly away from the body (~20°), palms facing inward, feet shoulder
  width apart, flat on the floor, facing +Z in Blender (so +Z forward … see export note below).
- Feet soles sit exactly at y = 0 after export. Origin at the floor between the feet.
- Changing `legLength` changes stature. The UI displays the **measured stature** (bounding-box height
  × root scale) next to the height slider, so the user sees the real number.
- Circumference morphs scale radially around the part's own axis, not around the world axis, so an
  arm does not get flattened.
- Every morph must be **calibrated**: after sculpting a `_max` key with weight 1, the measurement
  listed above must equal `max` within ±1.5 cm; same for `_min`. Calibration is done by the build
  script with `blender/measure.py`, not by eye.

## 5. Asset contract

### `public/mannequin/mannequin.glb`
- One mesh node named `Mannequin`, triangulated, 15 000–40 000 vertices, smooth normals, no face
  features (no eyes/mouth/ears/fingers detail; mitten hands and simple feet are fine).
- Material: single PBR material `MannequinMat`, base colour #D9D9D6, roughness 0.75, metallic 0.
- Morph targets present, in this order, with these exact names:
  `shoulderWidth_min, shoulderWidth_max, chest_min, chest_max, waist_min, waist_max, hips_min,
  hips_max, thigh_min, thigh_max, upperArm_min, upperArm_max, armLength_min, armLength_max,
  legLength_min, legLength_max`
- Morph normals exported (so lighting stays correct when morphed).
- Scale: 1 unit = 1 m. Y up, facing +Z (glTF convention; the Blender exporter converts Z-up → Y-up).
- File size target < 6 MB.

### `public/mannequin/mannequin.json` (manifest)
```json
{
  "version": 1,
  "baseHeightCm": 170,
  "model": "mannequin.glb",
  "sliders": [
    { "id": "height", "label": "Height", "unit": "cm", "min": 150, "default": 170, "max": 195,
      "kind": "scale" },
    { "id": "chest", "label": "Chest", "unit": "cm", "min": 75, "default": 92, "max": 125,
      "kind": "morph", "morphMin": "chest_min", "morphMax": "chest_max",
      "calibration": { "measuredMin": 75.3, "measuredDefault": 92.0, "measuredMax": 124.6 } }
  ]
}
```
All 9 sliders from section 4 appear in that order. `calibration` values are the real numbers the
build script measured; they are informational for the UI and for QA.

## 6. Web app specification

Vite project at the `MyCloset/` root.

```
MyCloset/
  PLAN.md                 this file
  package.json            deps: three (latest 0.18x), vite (latest). No other runtime deps.
  vite.config.js          base './', server.port 5173, server.host 127.0.0.1
  index.html              layout: full-height flex; left = canvas, right = 320 px slider panel
  src/main.js             scene setup, render loop, loads manifest + model, wires UI
  src/mannequin.js        class Mannequin: load(glbUrl), setSlider(id, value), reset(), statureCm
  src/ui.js               builds the slider panel from the manifest; emits change events
  src/placeholder.js      procedural fallback mannequin (capsules) with the same morph names, used
                          when the GLB is missing so the UI can be developed and tested without Blender
  src/style.css
  public/mannequin/       mannequin.glb, mannequin.json (built by Blender)
  blender/build_mannequin.py, blender/measure.py, blender/README.md
  docs/                   screenshots and notes produced during the build
```

Run (because of the `:` in the path):
```bash
npm install
node node_modules/vite/bin/vite.js            # dev server http://127.0.0.1:5173
node node_modules/vite/bin/vite.js build      # static build to dist/
```

UI behaviour:
- Slider panel: one row per manifest slider: label, `<input type="range">` with `step` 0.5 cm, a
  numeric `<input type="number">` bound to the same value, and the unit. Changing either updates the
  model immediately (no apply button).
- Measured stature line under the Height slider: "Stature: 172.4 cm".
- "Reset" button returns all sliders to default.
- Hovering a slider row tints the affected body region slightly (stretch goal; skip if it costs more
  than an hour).
- Viewport: OrbitControls (target at chest height, damping on), soft three-point lighting or a
  HDRI-free environment (RoomEnvironment is fine), light grey floor grid, neutral background
  (#F3F3F1). Shadows on. Camera framed so the whole body fits at default height.
- No framework; plain ES modules. Keep each file under ~300 lines.
- Console must be free of errors and warnings on load and while dragging sliders.

## 7. Blender build specification

`blender/build_mannequin.py` — run headless:
```bash
/Applications/Blender.app/Contents/MacOS/Blender -b -P blender/build_mannequin.py -- \
  --out public/mannequin/mannequin.glb --manifest public/mannequin/mannequin.json
```
Steps the script performs, all in code (no manual steps):
1. Build the stylised body from primitives (metaballs or capsules/spheres for head, neck, torso,
   pelvis, upper/lower arms, mitten hands, upper/lower legs, feet), join, **voxel remesh** to a
   single smooth manifold mesh, smooth, and decimate/subdivide into the vertex budget. Proportions
   follow the `default` column of section 4 (170 cm, chest 92, waist 76, hips 96 …). Alternative
   allowed if primitive quality is poor: start from a MakeHuman/MPFB2 base mesh (CC0) if the
   extension is installed, then remove face detail. Document which path was taken.
2. Define soft **region weights** per body part (vertex groups with smooth falloff along the limb or
   torso axis). These drive the morphs.
3. For each morph slider, create `<id>_min` and `<id>_max` shape keys by deforming the weighted
   region: radial scale around the part axis for circumferences, lateral translation for shoulder
   width, axial translation for lengths (arms: everything below the shoulder joint moves down; legs:
   everything above the knee moves up so feet stay on the floor).
4. **Calibrate** each key with `measure.py`: measure the metric from section 4 on the morphed mesh,
   adjust the deformation amount, iterate until within ±1.5 cm. Write measured values into the
   manifest.
5. Also measure the Basis shape and assert it matches the `default` column within ±1.5 cm.
6. Export GLB with: shape keys on, shape-key normals on, apply modifiers, Y-up, single material,
   compression off (keep it simple). Write the manifest JSON.
7. Render review images to `docs/mannequin-basis.png`, `docs/mannequin-all-min.png`,
   `docs/mannequin-all-max.png` (front and side), via the Workbench engine, so the result can be
   checked without opening Blender.

`blender/measure.py`: utilities usable from the build script and standalone: `circumference_at(mesh,
y, region)` (slice the mesh with a horizontal plane, take the loop that belongs to the given part,
return perimeter), `shoulder_width(mesh)`, `stature(mesh)`, `inseam(mesh)`, `arm_length(mesh)`.
Landmark heights (chest line, waist, hip, mid-thigh, mid-biceps) are defined as fractions of stature
and recorded in the manifest under `landmarks` for the UI/QA to reuse.

## 8. Work packages

Two build agents run in parallel; the contract in sections 4–5 is what lets them do so.

### WP1 — Blender mannequin asset (Opus)
Deliverables: `blender/build_mannequin.py`, `blender/measure.py`, `blender/README.md`,
`public/mannequin/mannequin.glb`, `public/mannequin/mannequin.json`, `docs/mannequin-*.png`.
Acceptance:
- Script runs headless from a clean state in under 5 minutes and exits 0.
- GLB passes a check script (python, `pygltflib` or plain JSON parse of the GLB chunk) that lists the
  16 morph target names in the required order and the vertex count in budget.
- All calibration numbers in the manifest are within ±1.5 cm of their targets.
- Review PNGs show a plausible, smooth, faceless mannequin with no spikes or inverted faces at
  all-min and all-max.

### WP2 — Web viewer (Opus)
Deliverables: `package.json`, `vite.config.js`, `index.html`, `src/*`, `src/style.css`.
Acceptance:
- `node node_modules/vite/bin/vite.js` serves the page; sliders built from the manifest.
- Works with the placeholder when `mannequin.glb` is absent and switches to the GLB when present
  without code changes (check the fetch result; fall back on 404).
- Morph weight mapping exactly as in section 3; Height as root scale; stature display correct.
- Reset works; number input and range stay in sync; no console errors.
- Verified in a real browser (built-in browser pane or Chrome), with a screenshot saved to
  `docs/web-viewer.png`.

### WP3 — Integration & QA (orchestrator)
- Run WP2 against the real GLB from WP1, drag every slider to both ends, confirm the right body part
  moves and nothing else, confirm combined extremes look fine, confirm stature display.
- Fix small integration issues directly; send larger ones back to the responsible agent.
- Update this file's "Status" section.

## 9. Conventions for agents
- Read this whole file before starting. Do not change the contract (sections 4–5) without writing
  the change here and flagging it in your report.
- Put everything you learn that is non-obvious (Blender API quirks, exporter flags, path issues) in
  `blender/README.md` or `docs/NOTES.md`, not only in your chat report.
- Do not install global tools. Local npm packages and Blender's bundled Python only. If you need a
  Python package inside Blender, prefer the standard library; `numpy` is bundled.
- Keep scripts idempotent: re-running overwrites outputs cleanly.
- Report: what you built, how you verified it (commands, numbers, screenshots), what is left.

## 10. Status
- 2026-11-28: old `demo/` moved to the Trash (`~/.Trash/MyCloset-demo-<timestamp>`); project restarted
  from this plan. WP1 and WP2 in progress.
- 2026-11-28 (WP2): web viewer built (three 0.187, Vite 8.4). Works with the procedural placeholder
  when the GLB/manifest are absent. Vite 8 refuses files whose path contains `:` under
  `server.fs.strict`, so `vite.config.js` sets `fs.strict: false` (see `docs/NOTES.md`). No
  contract change.
- 2026-11-28 (WP1): Blender mannequin built (procedural SDF → OpenVDB → voxel remesh → Taubin; MPFB2
  not used). 19,088 verts, 5.57 MB, 16 morphs in contract order, `blender/check_glb.py` PASS. All
  16 keys and the Basis are calibrated within 0.15 cm (contract ±1.5). Build runs in about 4 s,
  exit 0. Details in `blender/README.md`. Clarifications, not contract changes:
  (a) the manifest also has `vertexCount` and `landmarks` (section 7), in glTF coordinates.
  (b) `legLength` stretches the whole leg with a smooth ramp from ankle (0) to crotch (1), so
  everything above the knee moves up, though not rigidly from the knee; feet stay on y = 0.
  (c) circumferences are convex-hull (tape) perimeters at fixed Basis landmark heights; the
  waist height is the Basis's narrowest point.
  (d) morph normal deltas are exported dense by Blender, which is why the vertex budget is about
  19k, to stay under 6 MB.
- 2026-11-28 (WP3, integration QA): web viewer loaded the real GLB (`source: glb`, 16 morphs found,
  stature 170.0 at default). Driven through the UI inputs: all-max → every `_max` weight 1, scale
  1.147, stature 214.5 cm; all-min → every `_min` weight 1, scale 0.882, stature 138.5 cm; Reset →
  all weights 0, scale 1; mixed combo (shoulders 36 + hips 130 + upper arm 42) deforms only those
  regions; number inputs stay in sync; browser console clean. Screenshots: `docs/qa-all-max.jpg`,
  `docs/qa-all-min.jpg`. **Round complete.** Open items: hover tint (stretch) not done; cosmetic
  belly/hip overhang at all-max; Reset button below the fold at 800 px window height.
