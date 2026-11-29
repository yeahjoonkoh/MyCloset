# Notes (web viewer: WP2 rounds 1-2, WP7 round 3, WP11 round 4)

Non-obvious things learned while building the viewer. Versions: three 0.187.0, Vite 8.4.0, Node 25.

## Path / tooling
- The `:` in the project path breaks `npx` and `npm run`. Run Vite directly:
  `node node_modules/vite/bin/vite.js` (dev) and `node node_modules/vite/bin/vite.js build`.
- **Vite 8 refuses to serve any file whose absolute path contains `:`** while `server.fs.strict` is
  on. You get `403 Restricted ... outside of Vite serving allow list`, even for `index.html`, and
  adding the root to `server.fs.allow` (in NFC or NFD form) does not help: `isFileLoadingAllowed()`
  rejects any path containing `:` before checking the allow list. `vite.config.js` therefore sets
  `server.fs.strict: false`. The dev server only listens on 127.0.0.1.
- `.claude/launch.json` has a `mycloset-web` entry (node + `node_modules/vite/bin/vite.js`, port
  5173) for the desktop app's browser pane.

## Missing assets (round 2: no fallback body)
- The Vite dev server answers a request for a missing `public/` file with **200 + index.html**
  (SPA fallback), not 404. So `res.ok` alone is not enough:
  - JSON (`bodies.json`, `estimator.json`): rejected when the content-type is `text/html` or parsing
    fails;
  - GLB: the first 4 bytes must be the `glTF` magic, then `GLTFLoader.parseAsync()`.
  Any failure shows a red error box in the panel (the round-1 placeholder body is gone). A failed sex
  switch keeps the previous body on screen. Checked by pointing `bodies.male.model` at a missing file.
- The round-1 `src/placeholder.js` was deleted; the legacy `public/mannequin/mannequin.glb|json`
  were moved to `~/.Trash/MyCloset-legacy-mannequin-<timestamp>/`.

## Coupled solve (`src/solver.js`, round 2)
- Pure module (no three.js); `node test/solver.test.mjs` runs it against the real `bodies.json` and
  `estimator.json` (exit 1 on failure). Same functions are on `window.mycloset` for the console.
- **The leg-length columns of `keyEffectCm` are measurement artefacts** for every circumference /
  width (e.g. female `legLength_min` -> upperArm +87.7 cm): the leg key moves the upper body past
  the fixed landmark heights used by the Blender measurer (see `blender/README.md`, "Cross-talk").
  `prepareBody()` zeroes those entries and keeps only the leg key's own `legLength` and `height`
  (stature) rows. Using them raw would make every leg-length change wildly rescale shoulders/arms.
- The stature fixed point `s = H / stature(weights(v / s))` contracts only by about
  legLength/stature (~0.5) per step, so PLAN's "6 iterations" leaves ~0.03 cm error; the solver
  iterates until |Δs| < 1e-9 (2-30 cheap steps; slowest when legs are long). Measured stature on the morphed mesh
  (precise Box3) then equals the Height slider to 0.003 cm.
- Signs: start from sign(target − basis), solve the 8×8 system for magnitudes, flip any negative
  magnitude, repeat (≤ 8). Weights beyond ±1.25 are clamped one at a time (largest first) and held
  fixed while the remaining keys are re-solved (the clamped measurement's row is dropped), so the
  other measurements stay exact. Residuals > 0.25 cm show the orange "Outside what this body can
  do" line.
- Estimator outputs are uncorrelated-safe (they come from one person), so estimates basically never
  clamp; random *independent* slider combinations in the inner 40 % of each range clamp ~30 % of
  the time (e.g. a big waist forces hips up by ~25 cm per waist_max).

## UI state rules
- Sex switch loads the other GLB (cached after the first load), rebuilds the slider rows for that
  sex's ranges, resets height/weight to `estimator.defaults[sex]` and clears manual edits.
- Estimates are clamped to the slider range and rounded to 0.1 cm; the range inputs use step 0.5.
- Height changes re-frame the camera (view direction kept), so 205 cm stays fully in view.

## three.js r187 gotchas
- `PCFSoftShadowMap` was removed and logs a warning; use `PCFShadowMap` (+ `shadow.radius`).
- `THREE.Clock` is deprecated (r183) and warns when constructed; it is not needed here.
- `Box3.setFromObject(obj, true)` (precise) uses `Mesh.getVertexPosition()`, which applies morph
  targets, so it gives the morphed bounding box. Used for the stature readout, recomputed only when
  a slider changed (~25-40k vertices, cheap).

## Skinning and playback (round 3, WP7)
- Modules: `skeleton.js` (pure joint math + `applyJoints`), `animation.js` (Animator),
  `clearance.js` (heavy-body angles), `qa.js` (debug handle). Data rules: `blender/README.md`,
  "Skeleton, joint offsets and clips".
- Joint heads use the solver's `influences` map directly (the same per-morph weights the mesh gets,
  `_min` with |w| for negative signed weights), so any number of keys works; keys without
  `keyJointDeltas` add nothing. Bone positions and `boneInverses` are rewritten in place on every
  solve; GLTFLoader binds with an identity bind matrix, and with identity rest rotations the skinned
  rest pose equals the morphed mesh exactly (`test/skeleton.test.mjs`, 6e-8 m).
- **Stature readout** is computed from `Mesh.prototype.getVertexPosition` (morphs, no skinning) so
  it always measures the rest pose; `Box3.setFromObject(obj, true)` would skin the animated pose.
- `mesh.frustumCulled = false`: three caches the skinned bounding sphere; clips leave it.
- **Mixer on a proxy.** `PropertyMixer.apply` only writes a property when its *own* result changed,
  so adding offsets to mixer-driven bone quaternions makes them accumulate (or vanish after a
  stop/restart). The mixer therefore animates a bare proxy (one Object3D per bone name, identity,
  Hips at `hipsRest`); each frame the proxy rotations are copied to the body's bones, then the
  offsets go on top. One mixer serves both sexes, so a sex switch keeps clip and phase.
- **Hips.** Proxy Hips position − hipsRest is the weight-blended track offset (rest included for
  fades); body Hips = bodyHipsRest + offset · bodyHipsRest.y / hipsRest.y (README rule). On top, a
  grounding correction: FK of both legs (Foot / ToeBase joints) on the animation skeleton and on
  the body; the lowest joint drop from its rest height is matched (source drop × the same ratio),
  shifting Hips y. Without it short legs sank 1.8 (F) / 3.1 cm (M) in walk and the male body
  1 cm; with it the walk's lowest foot vertex stays within −1.1..+0.3 cm for all tested bodies
  (`mycloset.anim.setGrounding(false)` to compare).
- **Clearance (WP11).** Legs: `clearanceAngles(basis, m)` (thigh d = Δthigh/2π + 0.25·Δhips/2π,
  angle = min(3.5°, 0.6 · d²/(d+1))), applied about the parent's forward axis with the foot turn
  cancelled (Qf' = C⁻¹ Off⁻¹ C Qf). Arms: the round-3 formula is gone; `ArmFit` (clearance.js)
  fits the angle to the actual geometry, see the WP11 section below. Arm turns are faded out as
  the upper arm rises (smoothstep of −dir.y from 0.15 to 0.6), so armRaise is unaffected.
- armRaise gets 0.8 s of hold appended (`ARM_RAISE_HOLD`) and loops; the last key is the rest.
- Paused clip changes switch instantly (a fade would never advance at dt = 0).

## Debug handle
- `window.mycloset` exposes `{ mannequin, bodies, estimator, state, scene, camera, controls,
  setInputs, report, setSex, solveBody, prepareBody, estimate, solution, model, anim }`.
  `mycloset.anim`: `select(id|null)`, `play()`, `pause()`, `seek(id, t)` (pauses, resets the
  springs; returns the lowest foot vertex in cm), `sweep(id, steps)` (lowest foot over a cycle),
  `lowestFootCm()`, `clearance` / `setClearance({...})` (leg formula), `armFit` (per-clip fitted
  arm degrees per phase, the binding vertex, constants) / `setArmFit({ gapCm, upperGapCm, ... })`,
  `setGrounding(bool)`, `animator`, and `soft`: `state()` (tissue per region, displayed offsets and
  peaks in cm, `atRest`), `setEnabled(bool)`, `setStrength(x)`, `set(region, { hz, zeta, gain })`,
  `simulate(clip, seconds, { fps, stopAt })` (deterministic, synchronous; with `stopAt` it stops
  there paused with the springs frozen: screenshot-ready; returns per-slot peak max-vertex
  displacement in cm and when), `freeze(bool)`, `probe(slot, [x,y,z] cm)` (debug: push one
  region to see its weights). `report()` also has `clip`, `clipTime`, `clearanceDeg` (`armNow`,
  `armMax_<clip>`, `leg`).
- When the desktop browser pane is hidden, requestAnimationFrame is throttled: use `seek`
  (synchronous) rather than waiting for playback in QA scripts.
  `await mycloset.setInputs({ sex, heightCm, weightKg, manual: { waist: 70 } })` drives the page and
  returns `report()` (values, signed weights, scale, residuals, solver and measured stature).
- The renderer uses `preserveDrawingBuffer: true` so the canvas can be read back for screenshots.

## Arm hang and soft-tissue motion (round 4, WP11)
- **Arm fit** (`ArmFit` in `clearance.js`). The clips were rebuilt with the arms 4° further out,
  so the round-3 formula (up to 10° on top) made heavy bodies hang wide. Now: a private `Animator`
  drives a private bone hierarchy (same order as the mesh skeleton; `applyJoints` writes the
  current heads); each clip is posed at 12 phases; the morphed rest mesh (`mannequin.restPositions`,
  a fast typed-array morph sum also used for the stature now) is CPU-skinned. Obstacle = every
  vertex with < 5 % weight on shoulder / arm / hand / neck / head, below the shoulder joints − 6 cm,
  binned into 1.5 cm (y, z) cells holding the outermost |x| per side, dilated one cell. Tested
  vertices = arm-chain weight ≥ 0.98 and either forearm / hand weight ≥ 0.5 (target gap 1.0 cm)
  or ≥ 65 % of the way shoulder → elbow (target −1.5 cm: the upper arm may rest against the flank;
  nearer the armpit the arm always meets the chest). Per phase the smallest angle ≥ 0 meeting the
  targets is found by bracketing + Illinois regula falsi; the curve is max-filtered, [1,2,1]-blurred
  and interpolated periodically by `Animator.armAngle(id, t)` (cross-fades blend by weight).
- Findings: with a single angle per clip the worst phase (the walk's forward swing past a heavy
  bust) dictated the whole cycle (11° → hands 10 cm off the hips); per-phase curves fix that. With
  0 cm on the upper arm the fit hit the 12° cap on the 120 kg female because the binding vertex was
  the upper arm next to the breast, which rotation barely moves; hence the −1.5 cm allowance.
  The basis, all male bodies and the 95 kg female need 0° (the clip's own +4° is enough).
- Cost 30-70 ms per fit; `update()` only marks it dirty, the frame loop (and `report()`) runs it
  at most once per frame.
- **Soft motion** (`spring.js`, `jiggle.js`). Springs: x'' = −k x − c x' − g a_anchor; the anchor
  (region centroid riding on its bone: belly Spine, chest Spine2, buttocks Hips, thighs UpLegs,
  upper arms Arms; left/right separate except the belly) is sampled per frame, its velocity change
  is applied as an impulse (clamped 2.5 m/s), then fixed 1/240 s semi-implicit Euler sub-steps
  (frames longer than 1 s are cut). `reset()` on sex change / seek / toggle; `skipImpulse()` on
  slider changes and paused clip switches (state kept: no pop, no kick). Snaps to exactly 0 when
  the anchors are still and the state < 0.05 mm, so None / paused bodies are the exact rest mesh.
  Node test: peaks equal within 2.5 % at 30 / 60 / 144 fps, 1 s hitch bounded, exact zero, no drift.
- Constants (`JIGGLE`): belly 2.8 Hz ζ 0.28 gain 1.0 max 3.5 cm (down ≤ 1.2 cm: in the run the
  raised thigh is right under a heavy belly and showed through when it dropped 3 cm); chest 3.2 Hz
  ζ 0.25 gain 1.0 max 3; buttocks 3.6 Hz ζ 0.32 gain 0.9 max 2; thighs 5 Hz ζ 0.4 gain 0.6 max 1.5;
  upper arms 4.5 Hz ζ 0.35 gain 0.6 max 1.5. Output = tanh soft clamp of |x| · tissue · strength;
  tissue = clamp(0.2 · max(0, 1 − w_min/0.5) + w_max, 0, 1.25) of the region's own key (buttocks
  also 0.7 · waist_max, because waist_max fills the hips).
- Weights: |Δ| of the `_max` key, / its 98th percentile, smoothstep(0.2, 0.9); masks: belly front /
  sides (z − Spine z from −3 to +5 cm) × Hips / Spine / Spine1 skin weight; chest front (z − Spine2 z
  0 to 7 cm); buttocks back (z − Hips z +3 to −5 cm) × Hips / UpLeg weight; thighs × UpLeg weight;
  upper arms × Arm weight; 4 smoothing passes on the position-welded mesh; × (1 − weight on head,
  neck, forearms, hands, shins, feet)²; summed weight capped at 1. Attributes `jiggleW` (vec4:
  belly, chest, buttocks, thigh) + `jiggleArm`; side blend in the shader by rest x (±1.5 cm).
- Shader: `onBeforeCompile` adds `transformed += Σ offset · weight` after `skinning_vertex`
  (mesh-local, so the world offset is divided by the root scale) to the GLB material and to a
  `MeshDepthMaterial` set as `customDepthMaterial`; floor shadows follow (checked with `probe`).
  Normals are the skinned ones (fine at ≤ 3 cm).
- Stills show ≤ 2 cm of tissue offset only subtly; the effect reads in motion. Compare with
  `simulate(..., { stopAt })` + `setEnabled(false)`.

## Breast slider in the viewer (round 5, WP12)
- **Per-sex lists.** Everything comes from `bodies.json`: the female body has 11 sliders (incl.
  height) and 20 morphs (`breast_min`, `breast_max` = morphs 18, 19), the male 10 / 18. `prepareBody`
  builds the measurement ids, keys and matrices per body; a sex switch rebuilds the panel and resets
  the values / manual tags, so no breast state survives on the male body.
- **Panel order.** The Breasts slider is the last slider in `bodies.json` (solver order unchanged)
  but declares `"panelAfter": "chest"`; `main.js panelSliders()` places it right after Chest. No ids
  are hard-coded in the UI.
- **Solver (`solver.js`).** `bodies.<sex>.solve.ignoreEffects` `{ measurement: [keys] }` zeroes
  those entries of the matrix the coupled solve uses: `chest: [breast_min, breast_max]` (Breasts
  never changes the ribcage, Chest is not fought by the breasts) and `breast: [every other key]`
  (the trunk keys' effect on the cup difference is not compensated: `waist_max` raises the underbust
  tape by ~33 cm at weight 1, far more than the bust, so compensating it would clamp the breast keys
  on every heavy body). `breast` is otherwise a normal solved measurement. `model.fullEffect` keeps
  every entry for the derived read-outs.
- **Bust read-out.** `bodies.<sex>.derived` = `[{ id: "bust", label: "Bust", of: "chest" }]`;
  `solveBody()` returns `derived.bust` = the chest measurement predicted with *all* key effects
  (breast keys included) at the final scale; the panel shows "Bust: xx.x cm" after the last row of
  the Chest group (Chest, Breasts).
- **Estimator.** `estimator.json -> models.female.breast` is a heuristic coefficient vector
  (`"heuristic": true`) evaluated like every model; its `"subtractFrom": "chest"` makes
  `estimate()` take the breasts' share out of the Chest estimate (Chest = predicted bust - (breast -
  basis)), so the Bust read-out of an estimated body is close to the ANSUR chest prediction.
- **Soft motion.** The female chest region weight is the larger of the normalised `chest_max` and
  `breast_max` deltas; its tissue amount follows the breast keys:
  `0.3 (1 - 0.9 w_breast_min) + 0.7 w_breast_max + 0.3 w_chest_max` (nearly flat ~0.03, Basis 0.3,
  largest 1.0). Male unchanged.

## Head size and the sculpted face (round 6, WP13)
- **No viewer code change was needed for the head.** The slider id / morph names stay `headWidth`,
  `headWidth_min|max` (morphs 16, 17); only `bodies.json` changed: label "Head size", ranges
  F 13 / 14.8 / 16.5, M 13.5 / 15.4 / 17.5 cm (ANSUR p01 - 0.5 / p99 + 0.5 on the 0.5 cm grid). The keys
  now scale the whole head uniformly about the top of the neck, so they change stature:
  `keyEffectCm.headWidth_min|max.height` (F -2.22 / +2.10, M -2.43 / +2.69 cm). `solver.js` already
  sums every key's `height` entry into the stature fixed point, so Height stays measurement-true when
  Head size moves.
- `src/ui.js` `TOOLTIPS.headWidth`: "Scales the whole head; set as head breadth above the ears (ANSUR)."
- The face is the MakeHuman sculpt with closed eyes, sealed lips and shallow nostril / ear-canal
  dimples (blender/README.md "WP13"). The sealing avoids coincident vertices on purpose: three.js uses
  the exported vertex normals, and Blender gives a degenerate triangle a +z normal (a lit line).

## Mixamo clips in the viewer (round 6, WP15/16)
- **File.** `main.js` loads `mannequin/animations_mixamo.glb` only (`ANIM_FILE` in `animation.js`). If it
  is missing or a clip is absent the panel shows "Animations unavailable: ..." and the animation
  footer is hidden; there is deliberately no fallback to the superseded `animations.glb` (its
  procedural clips were rejected).
- **Clip types vs names.** The picker has None / Idle / Walk / Run / Arm raise / Dance (`CLIPS`).
  `clipName(type, sex)` maps idle / walk / run / armRaise to `<type>_<sex>`; `dance` is shared. The
  Animator keeps `selected` (type) and `current` (clip name); `setSex()` (called by `setSex` in
  `main.js` before `attach`) keeps the type and cross-fades (0.3 s, same phase fraction) to the other
  sex's clip, or switches instantly while paused. `select` / `seek` / QA `sweep` accept both types
  and full names (`mycloset.anim.seek('walk', 0.3)` or `seek('walk_male', 0.3)`); `report()` has
  `clip` (type) and `clipName`.
- **Per-sex rest skeletons.** Per-sex clips are authored on that sex's Basis skeleton; the file's nodes
  are the female Basis skeleton and male clips' Hips track is stored in that frame (so the Hips remap
  `bodyHipsRest + (track - hipsRest) * k` gives the male Basis exact hips). `asset.extras.restSkeletons`
  holds each sex's joint translations and `asset.extras.clips.<name>.rest` names the skeleton; the
  grounding FK uses the dominant clip's own rest skeleton (the track converted back to its frame), so
  on each sex's Basis body the grounding lift is 0.
- **Grounding proxy** now also has two sole points per foot (heel 4.5 cm behind the ankle and a toe tip
  4.5 cm ahead of the ball, both on the floor at rest, riding on Foot / ToeBase). With only the ankle /
  ball joints, heel strike and toe-off of short-legged bodies were missed (male short legs + long arms
  walk sank 1.7 cm; now -0.6..+0.4 cm).
- **Arm fit** only fits the shown sex's clips (`armFit.fit({ clips: animator.clipsFor(sex) })`), keyed by
  clip name (`armMax_walk_female` in `report().clearanceDeg`). armRaise (any name starting with that
  type) keeps the 0.8 s hold before repeating; its last key equals its first key.
- Numbers (lowest skinned foot vertex over the cycle, cm; extra fitted arm angle): basis F idle 0..0,
  walk -0.2..0.2, run -0.3..0.4, dance -0.1..0.2; basis M idle 0..0, walk -0.4..0.4, run -0.2..2.8
  (flight), dance -0.3..0.4; arm fit 0 deg on both basis bodies except dance M 12 deg. F 163/120: arm
  idle 9.0, walk 11.6, run 12 (cap), armRaise 6.8 (authored; Mixamo raise since round 8: 12, cap), dance 12; M 176/120: idle 2.5, walk 0.4, run 4.8,
  dance 12; F 160/95: idle 3.0, walk 3.6, run 12, dance 12; M 172/105: idle 1.0, run 2.0, dance 12;
  M 190/65: 0 everywhere. The dance's forearms are held in front of the chest, which the lateral
  silhouette test counts as "inside" on full chests, so the fit reaches its cap there; the elbows
  then sit wider, which reads fine, but forearms can still touch a large bust (geometry, not fixable
  by abduction).
- QA screenshots in a hidden pane: `requestAnimationFrame` is throttled, so render synchronously
  (e.g. `mycloset.anim.soft.setEnabled(true)` renders) and read the canvas (`preserveDrawingBuffer`).

## True-to-size T-shirt (round 7, WP17)
Modules: `garmentFit.js` (pure fit math: hull, perimeters, cloth solve, verdicts, recommendation),
`garmentShape.js` (per-mesh prep, band hulls, torso / sleeve cloth, hem levels), `garmentMesh.js`
(landmarks, per-vertex shell mapping, all-size fit, `computeShirt`), `garmentTube.js` (lower-torso
grid), `garment.js` (three.js: meshes, materials, body cover patch, `report()`), `garmentUi.js`
(Clothing block). Data: `public/garments/tshirt.json`. Tests: `node test/garment.test.mjs`.

**Data format** (`public/garments/<id>.json`): `sizes[]` with finished-garment cm (`chest`,
`waist`, `hem` circumferences; `length` from the HPS; `shoulder` seam to seam; `sleeve` from the
seam; `sleeveOpening`, `bicep` circumferences; `neckWidth`, `neckDropFront`; `defaults` fills
missing fields, e.g. `neckDropBack`), `levels.chestBelowHps|waistBelowHps` per size (where the
chest / waist girths are measured, cm along the body from the HPS), `fabric.stretch` (share of a
girth it may be stretched before "too tight"), `fit.regions` (verdict thresholds per region: lower
bound in cm of snug / regular / loose / oversized; girths default `snug` = -stretch x garment),
`fit.idealHemAboveCrotchCm` (reference for the length ease), `fit.recommend.minEase` (the rule),
`shape` (clearance 0.35 cm, rib width, stitch distance, hem turn-up, thickness), `color`.
**Adding a garment / product:** a new JSON with the same fields (a different chart, colour, fabric
or thresholds) loads with `new Garment(json, jiggle)`; the geometry code is t-shirt shaped (crew
neck, short sleeves, straight body), so another *type* (long sleeve, V-neck, dress) needs new edge
fields / levels, not just data. Only one garment is loaded today (`main.js` loads `tshirt.json`).

**Method.** Everything is recomputed on the CPU from the morphed rest mesh (`restPositions`,
`restNormals`, joint heads; model units at root scale 1, `u = 0.01 / scale` = one real cm, so all
garment cm are true cm on the final body) when the solve or the size changes, at most once per
frame (40-45 ms in the browser for body hulls + fit of all six sizes + the selected shirt; size
change alone is cheaper). The shirt is two `SkinnedMesh`es bound to the body's skeleton
(`bind(skeleton, bindMatrix)`), siblings of the body mesh:
- *Torso cloth*: 0.5 cm horizontal bands of torso vertices (no arm / head / shin weight), convex
  hull per band as 128 polar radii about a fixed vertical axis (x 0, z of Spine), max-filtered over
  +-2 cm and smoothed (a smoothed outline that stays outside the body), perimeter smoothed. Garment
  girth per height: chest above the chest level, linear to waist, to hem, hem below; levels are
  path lengths from the HPS (front / back average). Top-down solve: the top band rests on the
  hull; every band below is `smax(hull + clearance, band above + lambda)` with lambda bisected so
  the perimeter equals the garment girth (= straight hang below bust / belly / shoulder blades,
  pulled in uniformly where the garment narrows); above the armpit the girth constraint fades in
  from 0 (the shirt rests on the shoulders). A garment tighter than the body sits on the hull and
  records strain. Loose (and, steeper, strained) cloth may only come in by a slope of 0.12 (+0.06
  per cm of strain) going down, so a wide seat or hips do not tuck the hanging front in.
- *Hem*: true length along the cloth from the HPS in the vertical planes x = +-neck half width,
  front and back separately (bust / belly raise the front hem), blended around the body; the
  geometry ends exactly there (grid) with a 1.5 cm turned-up inner layer.
- *Sleeves*: bands along each upper-arm axis (Arm -> ForeArm joint), hull + lambda * gravity
  weight (more offset below than on top), girth bicep at the armpit -> sleeve opening at the end.
  Shoulder seam where half the shoulder width ends along the shoulder-top profile (flat across the
  neck); body shoulder width = that path to 1.5 cm outside the shoulder joint (the MakeHuman
  acromion landmark sits ~2 cm inside the edge). Sleeve end = seam + sleeve length along the axis.
- *Shell* (body vertex ids, same skin + soft-motion weights): neck, shoulders, upper torso to 4 cm
  below the armpit, arms. Each vertex = blend of torso cloth (radial), sleeve cloth (radial about
  the arm axis) and "resting" (normal offset by the clearance; shoulder tops, collar), by armness
  (smoothed arm skin weight) and surface direction. Edges are per-vertex distances in cm
  (`gEdge`: neckline, sleeve end, -, cut) and alpha-to-coverage discards in the fragment shader;
  the cut 2 cm below the overlap is a hard discard under the tube.
- *Tube* (`garmentTube.js`): 128 x 100 grid from 2 cm above the cut to the hem (overlap: the
  same cloth function, the tube 1.5 mm inside so the shell wins), weights from the 4 nearest outer
  body vertices; below the crotch 10 % of the thigh weight moves to Hips, the back half is blurred
  around the circumference (no trouser-leg crease), and the lower front panel gets 60 % of each
  side's UpLeg bone (a raised knee lifts the hem instead of piercing it); up to 1.6 cm extra
  clearance towards the crotch. This grid is what lets long sizes hang below the crotch, where the
  body has no surface.
- *Neckline*: blend of two signed distances by direction: front / back = height of an elliptic
  neckline curve through the front / back drop; sides = superellipse through the HPS.
- *Body under the shirt*: the body material and its depth material discard where the
  per-vertex cover distance (`gCover`) > 3 cm inside every edge; thigh / buttock vertices (UpLeg
  weight > 0.25 below the hip joint) are never hidden (they move away from the tube).
- *Arm hang*: `ArmFit` gets the "dressed" rest positions (cloth where covered), so arms hang clear
  of a loose shirt.
- *Fit*: per region ease = garment - body: chest vs the solver's bust (female) / chest, waist vs
  the solver's waist, hem vs the band hull where the hem falls, shoulders vs the shoulder path,
  sleeves vs the arm hull at the sleeve end, length vs the length that would end the hem
  `idealHemAboveCrotchCm` above the crotch (body path). Fit map colour = per-band fit index
  (-2 too tight .. 0 middle of regular .. +2 oversized) on a colour-blind friendly orange -> pale
  yellow -> blue ramp; shoulder tops use the shoulder verdict.
- *Recommendation*: smallest size with chest ease >= 4, waist >= 0, hem >= -4, sleeves >= 0,
  shoulders >= -2, length >= -8 cm (`fit.recommend.minEase`); else the largest. Monotone in body
  size (tested). The user's size pick (default M) is never changed by it; it is only marked
  (green dot) and named in the readout. Size, on/off and fit map survive sliders, sex, clip, Reset.
- **QA**: `mycloset.garment`: `setSize(id)`, `setOn(bool)`, `setFitMap(bool)`, `report()` (size,
  recommendation, per-region ease / verdict / garment / body cm, eases of every size, geometry
  numbers, recompute ms), `time(n)`, `garment` (the instance); `report()` of the page includes it.
  `mycloset.renderer` is exposed for canvas captures.

**Limits** (honest): no cloth physics (stage 3): no folds or wrinkles, slack is invisible, a loose
shirt is a smooth shell; the hem rides with the thighs in walk / run (small edge contact can
remain at the hip crease on heavy bodies at the run's peak); a long hem clings to the seat in the
run; the armpit is a smooth blend (no set-in seam geometry; no seam line drawn at the armhole);
neck rib and hem / sleeve stitching are shading only; strain is shown by colour and silhouette, not
by drag lines; dropped shoulders (unisex sizes on narrow shoulders) are positioned correctly but
the sleeve cap is not reshaped; one garment type.

## Sewing pattern generator + flat pattern view (round 8, WP19)
Step 1 of pattern-and-stitch. Modules: `pattern.js` (drafting, seams, notches, allowances,
constraint numbers), `patternGeom.js` (Bézier / polyline helpers), `delaunay.js` (incremental
Bowyer-Watson with adjacency + walking), `patternMesh.js` (meshing, whole-garment structure for
step 2), `patternSvg.js` (sheet as an SVG string, node + browser), `patternView.js` (overlay,
toggles, hover, export, QA handle). `tools/pattern_export.mjs <size> <out.svg> [--mesh[=h]]
[--compare] [--json=out.json]` exports from node (same bytes as the page's Export SVG).
Tests: `node test/pattern.test.mjs`.

**Coordinates.** cm, x right, y up; body pieces: y = 0 at the HPS, x = 0 on CF / CB, full pieces
(both halves). Front +x half = wearer's left (seen from outside), back +x half = wearer's right.
Sleeves: y = 0 at the cap top, x = 0 on the centre line; right sleeve +x = front, left sleeve is
its mirror (+x = back). Every outline is CCW; edges are lists of cubic Béziers (`curves`) plus a
dense polyline (`points`, 96 samples per cubic) and `length`, `from` / `to` landmark names
(HPS_L, SP_L, UA_L, HEM_L, CUFF_L, ...).

**Drafting** (per size, `resolveParams`: chart entry + `pattern` block; a pattern value is a
number or a per-size map):
- HPS = (neckWidth/2, 0); SP = (shoulder/2, -(shoulder/2 - neckWidth/2)·tan(shoulderSlopeDeg)),
  same on front and back (equal shoulder seams, true seam-to-seam width).
- Neckline: cubic from HPS (tangent perpendicular to the shoulder line, handle `atShoulder`·drop)
  to (0, -drop) (horizontal, handle `atCentre`·neckWidth/2), mirrored; drop = neckDropFront /
  neckDropBack.
- Underarm U = (chest/4, -armholeDepth); chest line C = U - chestBelowArmhole (straight side
  above it); waist W = (waist/4, -levels.waistBelowHps); hem H = (hem/4, -length). Side seam =
  vertical-tangent cubics H→W→C + line C→U, so front + back width at each level is exactly the
  chart circumference and both side seams are identical.
- Armhole: cubic U→SP, horizontal at U (handle `atUnderarm`·depth, front 0.26 > back 0.18 = more
  scooped), perpendicular to the shoulder at SP (handle `atShoulder`·depth); ~90° corners at U
  and SP.
- Sleeve: bicep line at y = -capHeight, width = bicep; hem at y = -sleeve, width = sleeveOpening;
  straight underarm seams. Cap halves = cubic S-curves, horizontal at the underarm and at the top
  (`cap.front|back.atUnderarm|atTop`). `solveCap` bisects the cap height (total cap = front +
  back armhole + capEase) and the top-notch x offset (front share = front armhole share), so each
  half carries ease in proportion to its armhole (M: 0.51 / 0.49 cm).
- Allowances (`allowance`: seam 1.0, neckline 0.6, hem 2.0, sleeve hem 2.0 cm): per-edge offset,
  corners mitred, offset loops removed; drawing only, the sewn shape is unchanged.
- Notches: front armhole 1 mark / back armhole 2 marks at 42 / 45 % from the underarm, same
  normalised position on the cap; cap top at the shoulder point; waist on the side seams; CF / CB
  at neck and hem.
- Parameters added to `tshirt.json` (`pattern` block, additive; the shell shirt ignores it):
  armholeDepth (XS 22 … XXL 27, 1 cm/size), chestBelowArmhole 2.5, shoulderSlopeDeg 16, capEase
  (0.8 … 1.3), neckline / armhole / cap shape factors, armholeNotch, allowance, mesh {target 1,
  coarse 2}. Note: the pattern armhole is deeper than WP17's `levels.chestBelowHps` (that is the
  body measuring line used by the shell); a tee needs it for a cap that fits a 35–47.5 cm bicep.

**Seams** (`draft.seams[]`): `{ id, type, side, label (A–E + L/R), name, a: {piece, edge},
b: {piece, edge}, reversed: true, lengthA, lengthB, diff, notches: [{s, count, label}] }`.
`reversed` = point at normalised arc length s on edge a sews to 1 - s on edge b (all ten seams,
since sewn pieces face each other). Types: shoulder (front↔back), side (front↔back), capFront
(front armhole↔sleeve capFront), capBack (back armhole↔sleeve capBack), underarm (sleeve
underarmFront↔underarmBack). Neckline and hems are free edges (binding / hem for later).

**Mesh** (`buildGarmentPattern(data, size, {h})`, default h = pattern.mesh.target = 1 cm; 2 cm
coarse): each edge resampled at uniform arc length into n segments, n = round(len/h), and for
seam partners n = round(max(lenA, lenB)/h) on BOTH edges; interior = hex grid (spacing h, aligned
to x = 0, deterministic ±1.5 % jitter) kept ≥ 0.72 h from the boundary, 4 Laplacian relax passes,
Delaunay, triangles outside dropped (every boundary segment is checked present). Result:
`{ pattern, h, mesh: { pieces: { [id]: { vertices: Float64Array (x, y cm = rest positions),
triangles: Int32Array (CCW, local), boundaryCount, edges: { [edgeId]: local vertex indices from
edge start to end, corners shared }, stats } }, offsets (global index of each piece's vertex 0),
vertexCount, vertices (global, x y), vertexPiece, triangles (global), seams: [{ id, a, b,
reversed, segments, pairs: [[globalA, globalB], …] }] }, placement }`. `pairs[k]` joins
a.edges[k] with b.edges[n - k] (same normalised arc length). Stats per piece: counts, min / mean
angle, edge lengths, area, missing boundary segments. M at 1 cm: 9097 vertices / 17497 triangles
(~220 ms in node, cached per size + h in the page); 2 cm: 2330 / 4311 (~50 ms).

**How step 2 should consume it.** Use `vertices` as the 2D rest shape (cm → m: ×0.01), build
stretch / shear / bend constraints from `triangles`; sew with `seams[].pairs` (springs pulling
each pair together, then weld when within tolerance; corner vertices appear in two seams, e.g.
the underarm point joins side, both caps' ends and the underarm seam). Initial placement from
`placement[piece]`: front in front of the torso facing +z, back behind facing −z (+x half =
wearer's right), sleeves wrapped around the upper-arm axis with the centre line on top and the
cap top at the acromion; anchors HPS / SP / UA / CF / CB / hem name the body landmarks
(garmentMesh.js already finds HPS, shoulder seam and armpit on the morphed body). Cap ease
(~1 cm) must be eased in by the simulation (the cap vertices are slightly farther apart than
the armhole's). Neckline / hems are free boundaries.

**View.** "Sewing pattern" in the Clothing block toggles an overlay over the 3D viewport (the
renderer keeps running; Esc / × closes). Sheet layout from all six sizes (largest wins), so a size
change never moves a piece: row 1 front, back; row 2 left, right sleeve + key. Annotation sizes
are in px × u (u = cm per screen px), so text is legible on screen and ~8 mm at 1:1 export
(u = 0.075). Seam edges are coloured by type and tagged outside the cut line with A–E + L/R
(partners carry the same tag and face each other across the gap); hover highlights the seam on
both pieces, click pins it; the footer shows both lengths and the difference / cap ease (and the
matched vertex count with the mesh on). QA: `mycloset.pattern.open()`, `setSize(id)` (also sets
the shirt), `set({mesh, h, compare, allowance})`, `highlight(seamId)`, `draft(size)`,
`garment(size, h)`, `svg(size, opts)`.

**Adding a garment type.** Write a drafting function that returns pieces in the same format
(CCW edges with curves / points / from / to landmarks, centreLine, grainline, levels,
placement) and a seam list (pairs of piece.edge, reversed); `meshPiece`, `buildGarmentPattern`'s
seam pairing, `patternSvg` and the view are type-independent (layoutSheet assumes 4 pieces in two
rows — generalise to a list when a type has more). Put the type's drafting parameters in its
garment JSON `pattern` block and its chart in `sizes`.

**Limits.** No neck rib / binding piece and no hem facings; one shoulder slope for front and back;
the cap is a two-cubic S-curve, top notch 0.3 cm towards the back; the left / right sleeve meshes
are not exact mirrors (grid not mirrored; counts differ by ~1 vertex, seam vertices do match);
at 2 cm a few boundary-band edges reach ~3.1 cm; mesh build of all 4 pieces at 1 cm ~0.25 s
(done only when the Mesh toggle is on, then cached).

## Sew and drape on a still body (round 9, WP20)
Step 2 of pattern-and-stitch. The WP19 pattern (2 cm mesh) is placed around the current body in
its rest pose, sewn and draped by an XPBD cloth solver in a Web Worker, then shown as one skinned
mesh. Garment mode **Stitched** is the default (Clothing block: Garment Shell / Stitched); the
shell shirt (WP17) is unchanged and one click away, and its fit numbers / recommendation still
drive the readout. Modules (`src/cloth/`): `sdf.js` (body SDF), `bodyInput.js` (page -> cm body
data), `placement.js`, `solver.js` (XPBD), `selfcollide.js`, `drape.js` (schedule), `job.js` (one
job + products), `bind.js` (binding / cover / fit), `fields.js` (edge distances), `measure.js`
(sewn measurements), `worker.js`, `clothMesh.js` (three.js), `stitched.js` (controller). Tests:
`node test/cloth.test.mjs` (helper `test/lib/body.mjs` loads + solves a GLB body in node).

**Units.** Everything in the solver is real cm on the scaled body: cm = rest model units x
100 x scale (`bodyInput.js`, k = 100 * scale); the mesh stores model units (cm / k) and is a
`SkinnedMesh` bound to the body skeleton like the shell.

**Collision structure.** Narrow-band SDF on a 0.5 cm grid (~220 x 220 x 100 cells) over the
torso / arms / upper legs / neck triangles of the morphed rest mesh (no head above the jaw): each
triangle writes the exact point-triangle distance into cells within 1.5 cm (sign from the
interpolated vertex normal at the closest point), the sign of the rest is propagated by BFS
(deep cells = -1.5 / +1.5). Query = trilinear distance + central-difference normal. Built once per
body (~0.3 s in the worker, cached by body key, reused for size changes). Skin offset 0.3 cm.

**Placement** (`placement.js`, PLACE). Front / back: y = HPS + 0.5 + pattern y; x = arc length
around a per-0.5 cm-level curve = WP17 torso band hull + offset d. Below the arm root the two
pieces share one curve per side whose length is their summed half widths (side seams start
together wherever the body puts them; a garment smaller than the body is spread evenly, i.e.
pre-stretched); the offset is capped per angle so the cloth stays >= 1.4 cm away from an arm (it
lies in the arm-torso gap). Above the armpit, where the hull runs through the arm root (SDF < 0),
each piece ends 4 deg before it and gets its own offset (front / back of the armhole). Sleeves:
tube around the upper-arm axis (centre line on top, radius = row width / 2pi + 0.6), bicep line
1 cm below the armpit along the axis; the cap is lofted from the bicep circle to the already
placed armhole partners of its seam vertices (+2.5 cm bulge), so armhole seams start nearly closed
and only the shoulder seams (~9-11 cm) really sew. Anything closer than 0.9 cm to the body is
pushed out along the piece's own radial direction (torso axis / arm axis), never through a limb.
Then 200 quasi-static iterations (constraints + collision, velocities zeroed) remove the mapping
distortion.

**Solver** (`solver.js`, CLOTH; `drape.js`, SCHEDULE). Particles = pattern vertices, mass from
160 g/m^2. Per substep: integrate (gravity, damping), stretch on every mesh edge (XPBD compliance
2e-7 cm/dyn, rest = flat pattern length), bending = distance between the far vertices of each
triangle pair (compliance 3e-4; x0.12 in the 2.2 cm neckline rib band, x0.35 at the hems; across
seams 2e-4 once welded), seam pull, self-collision, dressing hold, body collision, velocity update,
Coulomb friction (mu 0.45). Fixed 60 fps x 20 substeps, one Gauss-Seidel pass per substep,
deterministic (fixed order, no randomness; chunking does not change the result). Schedule:
0-0.7 s seams pulled shut (max length L0 (1 - t/0.7), compliance 1e-5, rigid at 0), 30 % gravity,
damping 10/s, the torso below the chest line held at its placed height (y only; like pulling the
shirt down while putting it on); 1.0 s weld: every seam group (union-find over all pairs; corners
join up to 5 vertices) becomes one particle (mass merged, constraints re-indexed), the gap before
the snap is reported; gravity ramps to 1 g over 0.25 s, damping 2.5/s, the hold fades over 0.3 s;
from weld + 0.7 s position (static) friction holds contacts (velocity-level friction before that,
which lets the cloth settle without freezing in-plane distortion). Done when every particle moves
< 1.2 cm/s for 0.3 s (after 2 s) or at 4 s. Velocity clamp 250 cm/s. Self-collision: particle
repulsion (0.7 cm) via a spatial hash every 2nd substep, skipping weld partners and same-piece
pairs < 3.2 cm apart on the pattern. Tried and dropped: long-range unilateral "tethers" (kept the
girth but made tight hems ride up and crumple), position friction from the start (locked the
sewing distortion in), bending 4e-3 (crumpled-paper folds at 2 cm element scale).

**Worker protocol** (`worker.js`). main -> worker `{type:'drape', job, garment, size, h, body:
{key, pos, nrm, tris, triClass, B}}`, `{type:'skip', job}`, `{type:'cancel'}`; worker -> main
`start` (topology: n, triangles, weld rep, edge fields), `frame` (positions, phase, progress;
~25/s while live), `done` (positions, binding, strain, clearance, body cover, stats), `error`. It
runs 30 ms chunks and yields with a MessageChannel. The controller re-drapes 350 ms after the last
body / size change (first drape at once), shows the sewing live, Skip stops the frames.

**After the drape.** Binding (stopgap for clips): each cloth vertex -> closest body triangle
(body pieces only bind to torso / legs / neck triangles, sleeves to anything but forearm / hand);
skin, soft-motion (`jiggleW`, `jiggleArm`) weights interpolated barycentrically, top 4 bones. With
the rest pose the skinned cloth equals the simulation exactly; in a clip it follows the body by
skinning (UI note "cloth is not simulated during motion yet"). Body cover: body vertices within
4 cm of a cloth vertex take that vertex's distance to the nearest free edge; > 3 cm -> skin
discarded (shell mechanism). Fit map: right Cauchy-Green tensor per triangle (pattern frame),
averaged per vertex and smoothed 4 passes within the piece, largest principal stretch - 1,
averaged over weld groups; colour: stretch >= 3 % warm (-1 at 6.5 %, -2 at 10 %), else clearance
to the body (0.8 cm neutral -> +1 at 3.3 cm, +2 at 5.8 cm off). Readout: 4th column = largest
stretch per region (chest, waist, hem, shoulders, sleeves; hover = mean).

**Rendering** (`clothMesh.js`). Indexed BufferGeometry over all pattern vertices; normals area-
weighted and merged over weld groups (seams shade smoothly); shell material (physical, roughness
0.92, sheen, double sided, inside x0.6), rib band + seam line at the neckline, twin-needle lines
2.0 / 2.6 cm above the hems, a thin seam line from the per-vertex seam distance; shadows via a
skinned depth material.

**Numbers** (default female 163/68, M, browser): 2,330 particles, 4,311 triangles, 6,637 stretch,
~6,300 bend, 116 seam-bend, 126 seam pairs; 2.9 s from request to settled (pattern 0.08, SDF 0.3,
placement 0.14, sim 2.3 s); nearest particle 0.29 cm outside the skin; weld snapped 1.3 mm; sewn
chest 102.7 / 102, waist 98.3 / 98, length 70.6 / 70, opening 36.1 / 36, hem 104.3 / 100 (the
hips are 104: stretched there); mean strain 2.5 %, max 10.5 % (hips). Male 176/86 XL: 2,756
particles, chest 114.5 / 114, waist 110.1 / 110, length 75.1 / 74. Capsule proxy (test): chest
+0.07 %, waist +0.23 %, length +0.9 %. Sizes XS-XXL 2.1-3.3 s.

**High detail (1 cm, 9,097 particles) is not offered**: 5-9 s of simulation and the one-pass
solver does not hold the true size at that resolution (chest +9 %, waist +11 % on the default
female, hem rode up 30 cm); `mycloset.stitched.setHighDetail(true)` still runs it for QA.

**QA.** `mycloset.stitched`: `setMode('shell'|'stitched')`, `settle()` (promise -> stats),
`stats` (counts, ms, placement, weld gap, seam gap, penetration, strain per region, measures vs
chart), `status`, `skip()`, `setHighDetail(on)`, `stitched` (controller).

**How step 3 should build on it.** Keep the solver and the welded topology; drive collision with
the posed body each frame (re-skin the SDF source: either rebuild a coarse SDF per frame in the
worker from the skinned mesh, or keep per-bone SDFs / capsules for limbs and the rest SDF for the
torso transformed by the spine bones), start from the settled rest drape (positions + velocities),
step the solver at the clip's frame rate with the same substeps, and stream positions back
(transferable buffers already in place). The binding here gives a good initial guess per frame
(skinned positions) and a fallback when the simulation falls behind.

**Limits** (honest). Garments smaller than the body ride up and stretch far (XS on 176/125 male:
chest 128 / 90, length 58 / 66, small skin specks at the underarm); a hem narrower than the hips
clings and stretches (female M hem +4 %). The 2 cm mesh gives soft, few folds and a slightly
polygonal neckline; loose sizes (XL / XXL on small bodies) hang with a slightly uneven / flaring
hem and a small fold-over at the front of the sleeve cap on narrow shoulders. Seams are pulled to
1-4 mm and then snapped (not < 1 mm before the weld on real bodies; 0 after). In clips the cloth
is skinned, not simulated: the hem rides with the thighs in walk / run (splits a little), no
swing. No full triangle-level self-collision (particle repulsion only).

## Cloth simulation during animation (round 10, WP21)
Step 3 of pattern-and-stitch. In Stitched mode the settled drape keeps being simulated while a clip
plays ("Cloth motion: Live", default); "Off (follow body)" is the WP20 skinned stopgap and the
fallback. New modules (`src/cloth/`): `clusters.js` (skin-weight clusters, pose blend / inverse /
interpolation), `partSdf.js` (per-part rest-space grid), `collider.js` (animated-body collision),
`live.js` (LiveSim: time stepping, damping, watchdog), `liveFit.js` (live strain + skin cover),
`skinWeights.js` (cloth skin weights, shared by renderer and simulation), `liveClient.js` (main
thread: bone matrices, pose protocol, display), `liveQa.js` (QA). Tests: `node test/live.test.mjs`
(helper `test/lib/pose.mjs`: FK of the real skeleton -> skinning matrices in cm).

**Collider.** The morphed rest mesh (the WP20 collision triangles: torso, arms, upper legs, neck)
is split by skin weight into 7 overlapping parts: torso (Hips..Head + both Shoulder bones), upper
arm L / R, forearm + hand L / R, upper leg L / R (a triangle belongs to a part if one vertex has
>= 0.3 weight on it). Each part: a 0.5 cm narrow-band SDF in rest space (band 1.5 cm) built like
sdf.js, plus (a) a cluster id per cell (skin cluster of the closest vertex, grown 4 cm past the
band), (b) every open boundary loop of the part capped with a fan whose cells are invalid (NaN) so
the inside does not leak out of the cut, (c) the inside extended 10 cells (to -6.5 cm) for a usable
gradient when a particle got deep, (d) an ownership pass against the drape's whole-body SDF: outside
the body a part is clamped to at least the body distance, and a value is dropped (NaN) where the
part is not within 0.4 cm of being the nearest surface (removes leaks past the rims and steep seams
between parts; without it the torso grid read -6 cm on the buttocks and the cloth exploded at rest).
Skin clusters: every body vertex's weights (fingers -> hand, feet -> shin) cut to 3 bones and
quantised to 1/16 -> 453 clusters on the default female (1/32 and 1/64 gave no measurable gain).
Build ~0.55-0.75 s in the worker, cached per body (two bodies), reused for size changes.
Query of a posed point x for part k: start with the rigid inverse of the part bone whose posed
capsule is nearest (capsule = head -> next head, radius over its dominant vertices; parts further
than 4 cm skipped), look up the cluster at that rest point, map x with that cluster's inverse
blended matrix, repeat until the cluster is stable or the point moves < 2 mm (<= 5 hops): the fixed
point of LBS(r) = x, i.e. the skinned surface exactly as rendered (minus soft motion), also across
the blended joints. Discovery (which part / cluster each particle is near, up to 3) runs at substeps
0 and 8; the projection per substep is one 3x4 transform + one trilinear sample (value + gradient).
The posed normal / distance use the inverse-transpose of the blended matrix (distance / |gradient|):
blend skinning stretches space near a bent joint, and the rest distance left skin specks at a
raised shoulder. Push-out to 0.45 cm (the rest drape uses 0.3: 2 cm triangles must clear a curved,
skinned surface). Position friction (mu 0.45 x depth) and velocity friction are relative to the
surface's own motion (cluster matrix now vs previous substep), so the body carries the shirt; no
restitution (a push-out never throws cloth off). Pinches (two parts pushing in opposite directions,
dot < -0.2): between an arm and the torso the particle's own part wins (sleeve -> its upper arm, body
pieces -> torso; squeezing the sleeve out of the arm-torso gap let the arm pierce it); elsewhere
(crotch, buttock crease, elbow) the particle is pushed along the bisector of the two normals.

**Time stepping** (`live.js`, LIVE). Fixed 1/60 s frames, 12 substeps (ladder 12 / 10 / 8 / 6 when
a frame costs more than 9 ms for 30 frames; back up after 4 s under 4 ms), one XPBD pass per
substep with the WP20 constraints (stretch, bend, rib / hem stiffening, seam bend), self-collision
every 3rd substep. Bones are interpolated per substep between the last two poses (rotations
lerped + Gram-Schmidt). Damping: 1.5 /s relative to the particle's carrier (its skin weights with
the legs moved to the hips: the hem is not dragged by the thighs) + 0.15 /s absolute air drag;
relative speed clamped to 5 m/s. Catch-up at most 3 frames per pose message (older time dropped).
Sleep when the pose is still and the cloth moves < 0.8 cm/s relative for 0.8 s.
Start: the cloth is put at the settled drape on the REST pose (where it is exact) and simulated for
30 frames to the first pose. A pose jump (QA seek, clip switch while paused, tab woke up after
> 0.25 s, any bone moving > 15 cm between poses) is simulated through a 15-frame blend from the
old pose to the new one; placing the cloth onto a pose it was not simulated into (first try)
tangled it in the armpits and between the legs and later tripped the watchdog.

**Pose protocol** (`liveClient.js`, worker.js). Per displayed frame after the body is posed: 52
skinning matrices (bindMatrixInverse x bone.matrixWorld x boneInverse x bindMatrix, row-major 3x4,
translation x k = 100 * scale -> cm) + a monotonic time T (+= frame dt, capped 0.1 s) in a pooled
Float32Array, transferred; at most one message in flight (the newest pose waits; the worker
interpolates between whatever poses it gets). Reply: the cloth in the body's REST space (inverse of
each vertex's render skin matrix at the simulated pose, pooled buffer), stats, and every 6 frames
the live strain / clearance / skin cover. The cloth mesh is a SkinnedMesh with the body's weights
(unified per weld group so seams never split), so it is drawn on the CURRENT pose: the simulation
being a frame behind only delays the secondary motion, never the cloth's attachment to the body.
Display interpolates the rest-space frames at T - 1/60 s. Skin cover (hidden skin) is evaluated in
the posed space (body candidates skinned in the worker); in rest space it opened see-through holes
at a raised arm's armpit.

**Re-drape during playback.** A size / slider / sex change stops the simulation; if the body is
posed and it is the same body mesh, the old cloth stays on (following the body) and the new drape
is computed at rest without showing the sewing; when it settles, the live simulation dresses it
from the rest pose into the current pose (30 frames).

**Watchdog** (end of every frame): NaN; more than 60 edges stretched > x2 or one edge > x8; more
than 25 particles deeper than 2.5 cm; mean relative speed > 6 m/s. Grace for 20 frames after a
start / jump. On a trip the cloth is re-dressed from the settled drape (rest pose -> current pose,
30 frames); 3 trips within 8 s -> failed: the page falls back to follow-body, shows "Cloth motion
paused (...): ... restarts in a moment" and restarts Live after 1.5 s (at most 3 times a minute,
then it stays off until Live is clicked or the garment is re-draped). Ordinary use measured with the
deterministic QA driver (below): no trips in any clip, both default bodies, M and recommended sizes,
pause / resume, paused switch, tab wake, soft motion on/off, Shell <-> Stitched, size / slider /
sex change while playing (see PLAN round 10 status for the numbers). Thresholds were raised after
a user report ("stretch x1.88"): single edges pinched in an armpit / elbow crease reach x4-5 for a
frame and recover by themselves.

**QA.** `mycloset.stitched.setMotion('live'|'off')`; `mycloset.stitched.live`: `stats` (simMs,
simMsEma, substeps, maxPenetrationCm, inside, deep, maxEdgeStretch / maxEdgeAt, edgesOver,
maxRelSpeed, meanRelSpeed, trips, lastTrip, failed, asleep, hemMean / hemMax), `info` (collider
parts, clusters, build ms), `fit` (live max / mean strain), `run(clip, from, frames, { onFrame })`
(poses the clip by seek frame by frame, one simulation step per frame, awaits the worker:
deterministic), `play(seconds, { events })` (the app's own frame at a fixed dt: cross-fades,
re-drapes, size changes, one step per frame), `config({ adapt, substeps, thickness, inject: 'nan' })`.
The desktop browser pane throttles requestAnimationFrame when hidden (dt > 0.25 s every frame ->
every frame a teleport), so real-time playback cannot be judged there; use run() / play().

**Numbers** (this machine, browser worker, 12 substeps): default female M 2,330 particles 9.4-10.3
ms per 1/60 s frame; male XL 2,756 particles 11.4-12.3 ms; node (one thread) 9.6 ms for 2,330.
Collider build 0.55-0.75 s; main thread per frame: 52 matrix products + interpolation + normals
(~0.5 ms).

**Limits** (honest, see the round 10 contact sheets): a long hem catches between the thighs (small
notch at the crotch in walk / run) and under the buttocks in the run (dark horizontal fold);
pinched edges at the armpits / sleeve hems on the male in run / dance / arm raise (single edges x4-5,
smoothed strain up to ~150 % locally for a frame); the front armpit crumples into a sharp 2 cm fold
when an arm is raised forward; loose sizes keep a pinched fold at the back armhole; the arm skin
can show through under a raised arm where the torso wins a pinch (hidden by the arm mostly); soft
motion is display-only (the cloth gets the body's jiggle offsets in the shader, the simulation
collides with the unjiggled body); the 2 cm mesh limits fold detail; no real-time judgement in the
hidden browser pane (frame pacing on a visible page not measured here).
