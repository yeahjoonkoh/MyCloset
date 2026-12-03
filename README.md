# MyCloset — parametric mannequin and true-to-size clothing

A browser viewer with a female and a male 3D mannequin whose body is estimated from height, weight
and sex, can be edited with one slider per body measurement (in centimetres), plays animation clips,
and wears a t-shirt that is drafted as a 2D sewing pattern from a size chart, sewn and draped on the
body by cloth simulation, with a fit map.

The app is a three-step flow: **1 Body** (a pop-up asks for body type, height and weight; the
avatar is estimated from them and the measurement groups glow until you adjust them to your real
body), **2 Cart** (the cart: a CDG slim-fit T-shirt and an SI hooded full-zip jacket to try on) and **3 Fit** (size picker with the
recommended size, a fit summary per region and a fit heat-map). Only the settled drape is shown; a
"fitting" veil covers the view while the cloth is simulated. Developer mode (`?dev` or the `</>`
button) adds an Advanced tab with the simulation controls and numbers.

`PLAN.md` is the project's specification and dated status log. `docs/NOTES.md`, `docs/ESTIMATOR.md`
and `blender/README.md` hold the technical notes.

## Run

The viewer is plain ES modules with Three.js and Vite.

```bash
npm install
node node_modules/vite/bin/vite.js
```

Then open http://127.0.0.1:5173/. (On a path that contains a `:` character `npx` and `npm run` do
not work, which is why Vite is started with `node` directly. The first start can take 30–90 s.)

Tests:

```bash
for t in solver skeleton spring garment pattern cloth live hoodie; do node test/$t.test.mjs; done
```

WebAssembly solver kernels (optional; the JavaScript solver runs without them): `wasm/build.sh`
rebuilds `wasm/cloth.wasm` from `wasm/cloth.c` (clang ≥ 16 with the wasm32 target and wasm-ld).

## Live site

Every push to `main` builds the viewer and publishes it to GitHub Pages
(`.github/workflows/pages.yml`): https://yeahjoonkoh.github.io/MyCloset/

## Layout

| Path | What |
|---|---|
| `src/` | viewer: body solver, skeleton, animation, soft motion, garment fit, pattern drafting, `src/cloth/` simulation |
| `public/mannequin/` | built bodies (`female.glb`, `male.glb`), `bodies.json`, `estimator.json`, animation clips |
| `public/garments/tshirt.json` | size chart and pattern parameters |
| `public/garments/cart.json` | demo cart: products built from a garment JSON (colour, fit, size-chart delta, optional price) |
| `public/garments/cdg-tshirt-slim.json` | CDG T-shirt, slim fit (XXS–2XL from the brand's size chart) |
| `public/garments/si-hooded-full-zip.json` | SI Hooded Full Zip: thick fleece jacket, hood, centre-front zip, patch on the left arm (S–XXL from the brand's chart; fabric and weight estimated) |
| `blender/` | headless Blender 5.3 + MPFB2 build of the bodies (`build_bodies.py`) and clips (`build_animations.py`) |
| `wasm/` | WebAssembly kernels of the cloth solver (`cloth.c` -> `cloth.wasm`, loaded by the cloth worker) |
| `tools/fit_estimator.py` | fits the height/weight estimator on ANSUR II (`data/ansur/`) |
| `test/` | node tests |

Not in the repository: `data/mixamo/*.fbx` (animation sources downloaded from Mixamo by the user;
see `data/mixamo/README.md`) and `docs/review/` (review renders).

## License

This repository is proprietary: all rights reserved (see `LICENSE`). No permission is given to use,
copy, modify or distribute it without the copyright holder's written permission. Versions published
before 2026-12-03 were released under the MIT License, which still applies to those versions only.

The licence covers the author's own work only. Third-party material keeps its own terms: the
MakeHuman / MPFB2 body mesh and targets are CC0, the ANSUR II data is public domain, and the animation
clips in `public/mannequin/animations_mixamo.glb` are baked from Adobe Mixamo animations and remain
subject to Adobe's Mixamo terms.

## Credits

See `CREDITS.md`: MakeHuman / MPFB2 base mesh and targets (CC0), ANSUR II anthropometric data
(public domain), animations from Adobe Mixamo.
