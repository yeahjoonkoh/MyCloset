# Estimator: height + weight + sex -> 8 body measurements (WP4)

Output: `public/mannequin/estimator.json` (contract: PLAN.md section 5).
Rebuild: `python3 tools/fit_estimator.py` from the project root (standard library only, < 1 s,
deterministic; prints all sanity checks).

## Data

ANSUR II public CSVs (U.S. Army, 2012; public domain), `data/ansur/` — see `data/ansur/README.md`
for URLs, sizes, hashes and citation. 1,986 women and 4,082 men; no rows dropped (no missing values
in the used columns).

Column mapping (`COLUMN_MAP` in the script; all mm -> cm by x0.1, `weightkg` tenths of kg -> kg by x0.1):

| id | ANSUR column(s) |
|---|---|
| height | `stature` |
| weight (input) | `weightkg` |
| shoulderWidth | `bideltoidbreadth` |
| chest | `chestcircumference` |
| waist | `waistcircumference` |
| hips | `buttockcircumference` |
| thigh | `thighcircumference` |
| upperArm | `bicepscircumferenceflexed` |
| armLength | `acromionradialelength + radialestylionlength` |
| legLength | `crotchheight` |
| headWidth (round 3, WP8) | `headbreadth` |

To use another dataset (e.g. Size Korea), replace `COLUMN_MAP` and `DATASET` (file names,
encoding, id column); the fitting code does not change.

## Method

- Separate ordinary least-squares model per sex and measurement (16 models), solved via the normal
  equations with Gaussian elimination (partial pivoting).
- Feature sets compared with 5-fold cross-validation, fold = row index mod 5 (deterministic):
  `[1, h, w]` vs `[1, h, w, bmi]`, `bmi = w / (h/100)²`.

| feature set | mean CV RMSE over 16 models |
|---|---|
| `1, heightCm, weightKg` | 2.578 cm |
| `1, heightCm, weightKg, bmi` | 2.561 cm |

BMI improves 12 of 16 models but only by 0.66 % on average (at most ~0.04 cm per model), below the
1 % threshold set in the script. **Chosen: `["1", "heightCm", "weightKg"]`** for all models: simpler,
a plane in (h, w) so it is linear and monotone in weight and behaves predictably when the UI
extrapolates beyond the data (the BMI term is nonlinear in height).

Prediction: `value_cm = c0 + c1·heightCm + c2·weightKg`.

## Coefficients and errors (fit on all rows; R² and RMSE in-sample, CV RMSE within 0.01 cm of these)

| sex | measurement | c0 | c1 (per cm height) | c2 (per kg) | R² | RMSE cm |
|---|---|---|---|---|---|---|
| female | shoulderWidth | 38.678 | -0.0627 | 0.2444 | 0.755 | 1.42 |
| female | chest | 99.034 | -0.3292 | 0.7269 | 0.734 | 4.26 |
| female | waist | 101.412 | -0.4717 | 0.9076 | 0.765 | 4.85 |
| female | hips | 84.689 | -0.1784 | 0.6861 | 0.849 | 2.95 |
| female | thigh | 58.401 | -0.1942 | 0.5142 | 0.833 | 2.28 |
| female | upperArm | 34.141 | -0.1399 | 0.2833 | 0.794 | 1.40 |
| female | armLength | -3.346 | 0.3470 | 0.0310 | 0.664 | 1.73 |
| female | legLength | -20.528 | 0.6199 | -0.0324 | 0.726 | 2.34 |
| male | shoulderWidth | 43.346 | -0.0610 | 0.2153 | 0.790 | 1.49 |
| male | chest | 103.643 | -0.2909 | 0.6235 | 0.863 | 3.23 |
| male | waist | 102.491 | -0.4358 | 0.7962 | 0.845 | 4.40 |
| male | hips | 80.841 | -0.1401 | 0.5346 | 0.882 | 2.63 |
| male | thigh | 59.474 | -0.1836 | 0.4125 | 0.851 | 2.26 |
| male | upperArm | 38.030 | -0.1223 | 0.2253 | 0.705 | 1.88 |
| male | armLength | -2.758 | 0.3547 | 0.0091 | 0.669 | 1.76 |
| male | legLength | -20.957 | 0.6200 | -0.0390 | 0.747 | 2.34 |

Reading: at fixed weight, a taller person is slimmer (negative height coefficient on girths);
lengths depend almost only on height. Waist and chest are the least certain (RMSE 3–5 cm): body
shape at a given height/weight varies a lot, which is exactly why the UI lets the user edit each
slider afterwards.

## Defaults, input range, stats

- `defaults` (rounded ANSUR means): female 163 cm / 68 kg (exact 162.85 / 67.76), male 176 cm /
  86 kg (exact 175.62 / 85.52).
- `inputRange.weightKg`: female [40, 130], male [45, 150] as in PLAN section 5. The data spans
  35.8–119.6 kg (F) and 39.3–144.2 kg (M); the female top end is linear extrapolation.
- `stats[sex][id]` = mean, sd, p01, p99 (plus min, max) in cm for height and the 8 measurements;
  `stats[sex].weight` in kg and `stats[sex].bmi` are also included. These extra keys are additive.

## Sanity checks (script output, abbreviated)

1. **Defaults vs means**: every prediction at the default height/weight is within +0.05…+0.22 cm of
   the dataset mean (the small positive offset is from rounding defaults up).
2. **Sample people** (cm):

| sex | person | h | w | BMI | shoulder | chest | waist | hips | thigh | upperArm | armLen | legLen |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| F | short-light | 151.3 | 48.7 | 21.3 | 41.1 | 84.6 | 74.2 | 91.1 | 54.0 | 26.8 | 50.6 | 71.7 |
| F | short-heavy | 151.3 | 82.8 | 36.2 | 49.4 | 109.4 | 105.2 | 114.5 | 71.6 | 36.4 | 51.7 | 70.6 |
| F | average | 163.0 | 68.0 | 25.6 | 45.1 | 94.8 | 86.2 | 102.3 | 61.7 | 30.6 | 55.3 | 78.3 |
| F | tall-light | 174.8 | 59.8 | 19.6 | 42.3 | 85.0 | 73.2 | 94.5 | 55.2 | 26.6 | 59.1 | 85.9 |
| F | tall-heavy | 174.8 | 95.5 | 31.3 | 51.1 | 110.9 | 105.6 | 119.0 | 73.5 | 36.7 | 60.2 | 84.7 |
| M | short-light | 163.2 | 59.8 | 22.5 | 46.3 | 93.5 | 79.0 | 89.9 | 54.2 | 31.5 | 55.7 | 77.9 |
| M | short-heavy | 163.2 | 100.5 | 37.8 | 55.0 | 118.8 | 111.4 | 111.7 | 71.0 | 40.7 | 56.0 | 76.3 |
| M | average | 176.0 | 86.0 | 27.8 | 51.1 | 106.1 | 94.3 | 102.2 | 62.6 | 35.9 | 60.5 | 84.8 |
| M | tall-light | 189.7 | 77.5 | 21.5 | 48.5 | 96.8 | 81.5 | 95.7 | 56.6 | 32.3 | 65.2 | 93.6 |
| M | tall-heavy | 189.7 | 122.2 | 34.0 | 58.1 | 124.6 | 117.1 | 119.6 | 75.1 | 42.4 | 65.6 | 91.9 |

3. **Monotone in weight**: PASS. All circumference slopes are positive constants
   (F: chest 0.73, waist 0.91, hips 0.69, thigh 0.51, upperArm 0.28 cm/kg; M: 0.62, 0.80, 0.53,
   0.41, 0.23 cm/kg), so predictions rise with weight at every height.
4. **Within slider ranges** for height and weight between their p01 and p99 (21×21 grid):
   all in range except male waist at 3 of 441 grid points, all tall-and-very-light corners with
   BMI ≈ 15.6–15.9 (below the male BMI p01 of 19.5), e.g. 192.7 cm / 57.8 kg -> 64.5 cm vs slider
   min 66. No flag for any combination whose BMI is within the data's p01–p99.
   Informational: at the extreme UI corners (height slider ends × weight input ends, e.g. female
   145 cm / 130 kg, BMI 62) several predictions leave the slider range (e.g. female waist 48–151,
   male chest 72–152). The viewer clamps estimates to the slider range (PLAN section 8).

## ANSUR means vs PLAN section 4 "basis" column

| id | F ANSUR mean | F basis | diff | M ANSUR mean | M basis | diff |
|---|---|---|---|---|---|---|
| height | 162.85 | 163 | -0.15 | 175.62 | 176 | -0.38 |
| shoulderWidth | 45.03 | 45 | +0.03 | 51.04 | 51 | +0.04 |
| chest | 94.69 | 95 | -0.31 | 105.87 | 106 | -0.13 |
| waist | 86.09 | 86 | +0.09 | 94.06 | 94 | +0.06 |
| hips | 102.12 | 102 | +0.12 | 101.95 | 103 | -1.05 |
| thigh | 61.61 | 61 | +0.61 | 62.51 | 62 | +0.51 |
| upperArm | 30.56 | 30 | +0.56 | 35.81 | 36 | -0.19 |
| armLength | 55.25 | 55 | +0.25 | 60.31 | 60 | +0.31 |
| legLength | 78.23 | 77 | +1.23 | 84.59 | 84 | +0.59 |

**No difference exceeds 2 cm.** The largest are female legLength (+1.2 cm, ANSUR longer) and male
hips (-1.1 cm, ANSUR smaller). The table was not edited. Consequence: at the default inputs the
estimator gives female legLength ≈ 78.3 and male hips ≈ 102.2 rather than exactly the basis, so the
default body shows a small non-zero leg/hips morph weight.

## Known limits

- **Military population**: US Army soldiers aged roughly 17–58, fitter and more muscular than the
  general public, few very low or very high BMIs. Female data stops at 119.6 kg; predictions above
  that (the UI allows up to 130 kg) are extrapolated.
- **US sample**: body proportions differ by population (e.g. Korean adults are on average shorter
  with different leg/torso ratios); swap in Size Korea via `COLUMN_MAP` for that market.
- **Flexed biceps**: `bicepscircumferenceflexed` is measured with the arm flexed, so it is larger
  than a relaxed upper-arm girth (typically by ~1–3 cm). Accepted mismatch, note it in the UI.
- **Waist definition**: ANSUR measures waist at the omphalion (navel), not the narrowest point.
- **Linear model**: one plane per measurement; residual spread (RMSE) is 1.4–4.8 cm, so the
  estimate is a typical body, not the user's body. Extreme height/weight combinations extrapolate
  linearly and can leave the slider range; the viewer clamps them.

## Head width (round 3, WP8)

Added later as `headWidth` = ANSUR `headbreadth` (mm -> cm; maximum breadth of the head above the
ears). It is listed in `EXTRA_MEASUREMENTS` in the script: fitted per sex with the feature set
already chosen (`[1, heightCm, weightKg]`), and **not** part of the feature-set selection, so every
number from the original 16 models (coefficients, R², RMSE, CV table, stats, defaults) is unchanged.
`models.<sex>.headWidth` and `stats.<sex>.headWidth` are new entries.

| sex | c0 | c1 (per cm height) | c2 (per kg) | R² | RMSE cm | mean | sd | p01 | p99 |
|---|---|---|---|---|---|---|---|---|---|
| female | 13.512 | 0.0037 | 0.0098 | 0.055 | 0.505 | 14.78 | 0.52 | 13.60 | 16.00 |
| male | 15.656 | -0.0086 | 0.0151 | 0.123 | 0.518 | 15.43 | 0.55 | 14.20 | 16.80 |

The fit is weak, as expected: head breadth hardly depends on height or weight (R² 0.06 / 0.12),
so the estimate stays within ~0.3 cm of the mean over the whole p01-p99 height/weight grid
(F 14.5-15.1, M 14.9-16.1 cm) and the slider is mostly a manual control. The prediction at the
default height/weight equals the mean (F 14.78, M 15.44).

Slider range rule (PLAN.md WP8, printed by the script as "Sanity 3b"): basis = mean rounded to
0.1 cm, min = floor(p01 - 0.5), max = ceil(p99 + 0.5): **female 13 / 14.8 / 17, male 13 / 15.4 / 18**.
The script also writes estimator.json atomically (temp file + rename).

## Breasts (round 5, WP12) — heuristic, female only

The female body has a `breast` slider (cup difference = bust − underbust, cm; slider 8 / 15.3 / 28).
ANSUR II has no underbust circumference, so this is a **rule of thumb, not a fit**, flagged
`"heuristic": true` in `estimator.json -> models.female.breast` (with a `note`):

    breast = 15.3 + k · (predicted chest − 95),   k = 0.35   (clamped to the slider range by the viewer)

i.e. the breasts take the share k of the predicted bust beyond (or below) the mannequin's Basis
bust (95 cm) and the ribcage the rest. Because the predicted chest is linear in the features, the
model is written as an ordinary coefficient vector over `[1, heightCm, weightKg]`
(`coef = k · chest.coef + [15.3 − 95 k, 0, 0]` = `[16.712, -0.1152, 0.2544]`), so the viewer
evaluates it like every other model. Its `"subtractFrom": "chest"` tells the viewer to take that
share out of the Chest estimate: Chest (ribcage slider) = predicted bust − (breast − 15.3). The
viewer's Bust read-out (chest with every key effect) of an estimated body is therefore close to the
ANSUR chest prediction (the breast keys add 8.5 cm of chest per 12.6 cm of cup difference at the
Basis nipple height, so it reads up to ~4 cm lower for the largest breasts: 163 / 120 -> Bust 129.7
for a predicted 132.6).

The male body has no breast model. Every pre-existing number in `estimator.json` is unchanged
(checked: the file equals the previous one with `models.female.breast` removed).

Examples (script "Sanity 2b"; Chest* = estimated Chest slider):

| height / weight | predicted bust | Breasts | Chest* |
|---|---|---|---|
| 150 / 45 | 82.4 | 10.9 | 86.8 |
| 163 / 68 | 94.8 | 15.2 | 94.9 |
| 175 / 60 | 85.0 | 11.8 | 88.5 |
| 160 / 95 | 115.4 | 22.4 | 108.3 |
| 163 / 120 | 132.6 | 28.0 (clamped from 28.5) | 119.9 |

k was chosen by looking at these bodies in the viewer (see PLAN.md section 14, round 5 status):
heavy women get fuller breasts and slim women smaller ones, nothing extreme.
