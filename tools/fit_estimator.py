#!/usr/bin/env python3
"""Fit the height/weight -> body measurement estimator (PLAN.md sections 4, 5, 7).

Standard library only. Usage (from the project root):

    python3 tools/fit_estimator.py [--data data/ansur] [--out public/mannequin/estimator.json]

Another dataset (e.g. Size Korea) = a new DATASET dict + COLUMN_MAP, not a rewrite.
"""
import argparse
import csv
import json
import math
import os
import sys

# ---------------------------------------------------------------------------
# Dataset configuration. Everything dataset-specific lives here.
# ---------------------------------------------------------------------------

# Our id -> list of dataset columns (summed) and factor that turns the sum into cm (or kg).
# ANSUR II: lengths/circumferences in mm (x0.1 -> cm); weightkg in tenths of kg (x0.1 -> kg).
COLUMN_MAP = {
    "height":        {"cols": ["stature"], "factor": 0.1},
    "weight":        {"cols": ["weightkg"], "factor": 0.1},          # kg, estimator input
    "shoulderWidth": {"cols": ["bideltoidbreadth"], "factor": 0.1},
    "chest":         {"cols": ["chestcircumference"], "factor": 0.1},
    "waist":         {"cols": ["waistcircumference"], "factor": 0.1},
    "hips":          {"cols": ["buttockcircumference"], "factor": 0.1},
    "thigh":         {"cols": ["thighcircumference"], "factor": 0.1},
    "upperArm":      {"cols": ["bicepscircumferenceflexed"], "factor": 0.1},
    "armLength":     {"cols": ["acromionradialelength", "radialestylionlength"], "factor": 0.1},
    "legLength":     {"cols": ["crotchheight"], "factor": 0.1},
    "headWidth":     {"cols": ["headbreadth"], "factor": 0.1},       # round 3 / WP8
}

DATASET = {
    "source": "ANSUR II (2012), public domain",
    "files": {
        "female": {"name": "ANSUR_II_FEMALE_Public.csv", "encoding": "latin-1"},
        "male":   {"name": "ANSUR_II_MALE_Public.csv",   "encoding": "latin-1"},
    },
    # The id column differs between the two ANSUR files.
    "idColumns": ["subjectid", "SubjectId"],
}

# Order of the 8 predicted measurements (PLAN section 4, height excluded).
MEASUREMENTS = ["shoulderWidth", "chest", "waist", "hips", "thigh", "upperArm", "armLength", "legLength"]
# Round 3 / WP8: measurements added later. They are fitted with the feature set selected on the
# original 8 (the selection, and every number it produced, stays exactly as before) and appended
# after them in `models` / `stats`.
EXTRA_MEASUREMENTS = ["headWidth"]
CIRCUMFERENCES = ["chest", "waist", "hips", "thigh", "upperArm"]
# Round 5 / WP12: female breast slider (bust - underbust, cm). ANSUR II has no underbust, so this is a
# rule of thumb, not a fit: breast = basis + k * (predicted bust - basis bust), i.e. the breasts take the
# share k of the predicted bust beyond (or below) the mannequin's Basis bust and the ribcage the rest.
# Written as an ordinary coefficient vector over the same features (the predicted bust is linear in
# them) plus "heuristic": true; "subtractFrom": "chest" tells the viewer that the estimated Chest
# (ribcage) slider is the predicted bust minus the breasts' share, so the full bust stays the ANSUR
# prediction. k was chosen by looking at estimated bodies (docs/ESTIMATOR.md).
BREAST_HEURISTIC = {"female": {"k": 0.35, "basis": 15.3, "bustBasis": 95.0, "range": (8, 15.3, 28)}}

# Slider ranges (min, basis, max) from PLAN section 4, used only for sanity checks.
SLIDER_RANGES = {
    "female": {"height": (145, 163, 190), "shoulderWidth": (38, 45, 56), "chest": (74, 95, 135),
               "waist": (58, 86, 135), "hips": (80, 102, 140), "thigh": (44, 61, 85),
               "upperArm": (21, 30, 45), "armLength": (45, 55, 66), "legLength": (62, 77, 95)},
    "male":   {"height": (155, 176, 205), "shoulderWidth": (42, 51, 64), "chest": (82, 106, 145),
               "waist": (66, 94, 145), "hips": (82, 103, 140), "thigh": (46, 62, 85),
               "upperArm": (24, 36, 50), "armLength": (49, 60, 72), "legLength": (68, 84, 102)},
}

# UI weight input range (PLAN section 5). Wider than the data on purpose (UI convenience);
# values beyond the data min/max are linear extrapolation.
INPUT_RANGE = {"female": {"weightKg": [40, 130]}, "male": {"weightKg": [45, 150]}}

FEATURE_SETS = {
    "h_w":     ["1", "heightCm", "weightKg"],
    "h_w_bmi": ["1", "heightCm", "weightKg", "bmi"],
}
K_FOLDS = 5
# Prefer the simpler set unless the richer one lowers the mean CV RMSE by at least this fraction.
MIN_RELATIVE_GAIN = 0.01


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def load_sex(path, encoding):
    with open(path, newline="", encoding=encoding) as fh:
        reader = csv.DictReader(fh)
        header = reader.fieldnames or []
        missing = [c for m in COLUMN_MAP.values() for c in m["cols"] if c not in header]
        if missing:
            sys.exit("%s: missing columns %s" % (path, missing))
        idcol = next((c for c in DATASET["idColumns"] if c in header), None)
        if idcol is None:
            sys.exit("%s: no id column among %s" % (path, DATASET["idColumns"]))
        rows, skipped = [], 0
        for r in reader:
            try:
                rec = {k: sum(float(r[c]) for c in m["cols"]) * m["factor"] for k, m in COLUMN_MAP.items()}
            except (ValueError, TypeError):
                skipped += 1
                continue
            if rec["height"] <= 0 or rec["weight"] <= 0:
                skipped += 1
                continue
            rec["_id"] = r[idcol]
            rows.append(rec)
    return rows, idcol, skipped


def features(names, h, w):
    vals = {"1": 1.0, "heightCm": h, "weightKg": w, "bmi": w / (h / 100.0) ** 2}
    return [vals[n] for n in names]


# ---------------------------------------------------------------------------
# Least squares (normal equations + Gaussian elimination with partial pivoting)
# ---------------------------------------------------------------------------

def solve(a, b):
    n = len(b)
    m = [list(a[i]) + [b[i]] for i in range(n)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[piv][col]) < 1e-12:
            raise ValueError("singular normal matrix")
        m[col], m[piv] = m[piv], m[col]
        for r in range(col + 1, n):
            f = m[r][col] / m[col][col]
            for c in range(col, n + 1):
                m[r][c] -= f * m[col][c]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        x[r] = (m[r][n] - sum(m[r][c] * x[c] for c in range(r + 1, n))) / m[r][r]
    return x


def fit(X, y):
    p = len(X[0])
    ata = [[0.0] * p for _ in range(p)]
    aty = [0.0] * p
    for xi, yi in zip(X, y):
        for i in range(p):
            aty[i] += xi[i] * yi
            for j in range(p):
                ata[i][j] += xi[i] * xi[j]
    return solve(ata, aty)


def predict(coef, x):
    return sum(c * v for c, v in zip(coef, x))


def r2_rmse(coef, X, y):
    mean = sum(y) / len(y)
    ss_res = sum((yi - predict(coef, xi)) ** 2 for xi, yi in zip(X, y))
    ss_tot = sum((yi - mean) ** 2 for yi in y)
    return 1.0 - ss_res / ss_tot, math.sqrt(ss_res / len(y))


def cv_rmse(X, y, k=K_FOLDS):
    # Deterministic folds: row i goes to fold i % k (file order is not sorted by size).
    sq, n = 0.0, len(y)
    for f in range(k):
        tr = [i for i in range(n) if i % k != f]
        te = [i for i in range(n) if i % k == f]
        coef = fit([X[i] for i in tr], [y[i] for i in tr])
        sq += sum((y[i] - predict(coef, X[i])) ** 2 for i in te)
    return math.sqrt(sq / n)


# ---------------------------------------------------------------------------
# Stats
# ---------------------------------------------------------------------------

def percentile(sorted_vals, q):
    pos = (len(sorted_vals) - 1) * q
    lo = int(math.floor(pos))
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def stats(vals):
    n = len(vals)
    mean = sum(vals) / n
    sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / (n - 1))
    s = sorted(vals)
    return {"mean": round(mean, 2), "sd": round(sd, 2), "p01": round(percentile(s, 0.01), 2),
            "p99": round(percentile(s, 0.99), 2), "min": round(s[0], 2), "max": round(s[-1], 2)}


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join(root, "data", "ansur"))
    ap.add_argument("--out", default=os.path.join(root, "public", "mannequin", "estimator.json"))
    args = ap.parse_args()

    data = {}
    for sex, spec in DATASET["files"].items():
        rows, idcol, skipped = load_sex(os.path.join(args.data, spec["name"]), spec["encoding"])
        data[sex] = rows
        print("%-6s rows=%d skipped=%d idColumn=%s" % (sex, len(rows), skipped, idcol))

    # --- feature-set selection by 5-fold CV over all 16 models -----------------
    print("\n5-fold CV RMSE (cm)")
    print("%-6s %-14s %10s %10s" % ("sex", "measurement", "h_w", "h_w_bmi"))
    cv = {name: [] for name in FEATURE_SETS}
    for sex, rows in data.items():
        for m in MEASUREMENTS:
            y = [r[m] for r in rows]
            line = []
            for name, fs in FEATURE_SETS.items():
                X = [features(fs, r["height"], r["weight"]) for r in rows]
                e = cv_rmse(X, y)
                cv[name].append(e)
                line.append(e)
            print("%-6s %-14s %10.3f %10.3f" % (sex, m, line[0], line[1]))
    mean_cv = {k: sum(v) / len(v) for k, v in cv.items()}
    gain = 1.0 - mean_cv["h_w_bmi"] / mean_cv["h_w"]
    wins = sum(1 for a, b in zip(cv["h_w"], cv["h_w_bmi"]) if b < a)
    chosen = "h_w_bmi" if gain >= MIN_RELATIVE_GAIN else "h_w"
    print("mean CV RMSE: h_w=%.3f  h_w_bmi=%.3f  relative gain=%.2f%%  bmi better in %d/%d models"
          % (mean_cv["h_w"], mean_cv["h_w_bmi"], 100 * gain, wins, len(cv["h_w"])))
    print("chosen feature set:", FEATURE_SETS[chosen])
    fs = FEATURE_SETS[chosen]

    # --- final fits on all rows -------------------------------------------------
    out = {
        "version": 1,
        "source": DATASET["source"],
        "n": {s: len(r) for s, r in data.items()},
        "inputs": ["heightCm", "weightKg"],
        "features": fs,
        "featureSelection": {"method": "%d-fold CV, fold = row index mod %d" % (K_FOLDS, K_FOLDS),
                             "meanCvRmseCm": {k: round(v, 3) for k, v in mean_cv.items()}},
        "defaults": {}, "inputRange": INPUT_RANGE, "models": {}, "stats": {},
    }
    print("\nFinal models (fit on all rows)")
    print("%-6s %-14s %s %8s %8s" % ("sex", "measurement", " ".join("%10s" % f for f in fs), "R2", "RMSE"))
    for sex, rows in data.items():
        X = [features(fs, r["height"], r["weight"]) for r in rows]
        out["models"][sex], out["stats"][sex] = {}, {}
        for m in MEASUREMENTS + EXTRA_MEASUREMENTS:
            y = [r[m] for r in rows]
            coef = fit(X, y)
            r2, rmse = r2_rmse(coef, X, y)
            out["models"][sex][m] = {"coef": [round(c, 6) for c in coef], "r2": round(r2, 4),
                                     "rmseCm": round(rmse, 3)}
            print("%-6s %-14s %s %8.3f %8.3f" % (sex, m, " ".join("%10.5f" % c for c in coef), r2, rmse))
        for m in ["height"] + MEASUREMENTS + EXTRA_MEASUREMENTS:
            out["stats"][sex][m] = stats([r[m] for r in rows])
        out["stats"][sex]["weight"] = stats([r["weight"] for r in rows])     # kg
        out["stats"][sex]["bmi"] = stats([r["weight"] / (r["height"] / 100) ** 2 for r in rows])
        out["defaults"][sex] = {"heightCm": round(out["stats"][sex]["height"]["mean"]),
                                "weightKg": round(out["stats"][sex]["weight"]["mean"])}

    for sex, h in BREAST_HEURISTIC.items():
        cc = out["models"][sex]["chest"]["coef"]
        coef = [h["k"] * c for c in cc]
        coef[fs.index("1")] += h["basis"] - h["k"] * h["bustBasis"]
        out["models"][sex]["breast"] = {
            "coef": [round(c, 6) for c in coef], "heuristic": True, "k": h["k"],
            "basis": h["basis"], "bustBasis": h["bustBasis"], "subtractFrom": "chest",
            "note": "Rule of thumb, not fitted (ANSUR II has no underbust): breast = %.1f + %.2f x (predicted chest "
                    "- %.0f), clamped to the slider range by the viewer. The estimated Chest (ribcage) slider is the "
                    "predicted chest minus (breast - %.1f), so the full bust equals the ANSUR prediction."
                    % (h["basis"], h["k"], h["bustBasis"], h["basis"])}
        print("%-6s breast (heuristic) coef %s  k=%.2f" % (sex, out["models"][sex]["breast"]["coef"], h["k"]))

    sanity(out)

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    tmp = args.out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, args.out)            # atomic: the viewer never reads a half-written file
    print("\nwrote", args.out)


def extra_slider_range(st):
    """WP8 slider rule: basis = mean (0.1 cm), min = floor(p01 - 0.5), max = ceil(p99 + 0.5)."""
    return math.floor(st["p01"] - 0.5), round(st["mean"], 1), math.ceil(st["p99"] + 0.5)


def est(model, fs, h, w):
    return predict(model["coef"], features(fs, h, w))


def sanity(out):
    fs = out["features"]
    print("\n=== Sanity 1: prediction at defaults vs dataset mean (cm) ===")
    for sex, models in out["models"].items():
        d = out["defaults"][sex]
        print("%s at %d cm / %d kg" % (sex, d["heightCm"], d["weightKg"]))
        for m in MEASUREMENTS + EXTRA_MEASUREMENTS:
            p = est(models[m], fs, d["heightCm"], d["weightKg"])
            mu = out["stats"][sex][m]["mean"]
            print("  %-14s pred %7.2f  mean %7.2f  diff %+6.2f" % (m, p, mu, p - mu))

    print("\n=== Sanity 2: sample people (cm) ===")
    for sex, models in out["models"].items():
        st = out["stats"][sex]
        hlo, hmid, hhi = st["height"]["p01"] + 3, out["defaults"][sex]["heightCm"], st["height"]["p99"] - 3
        people = [("short-light", hlo, st["weight"]["p01"] + 2), ("short-heavy", hlo, st["weight"]["mean"] + 15),
                  ("average", hmid, out["defaults"][sex]["weightKg"]),
                  ("tall-light", hhi, st["weight"]["mean"] - 8), ("tall-heavy", hhi, st["weight"]["p99"] - 2)]
        print("%s: %-12s %6s %6s %5s %s" % (sex, "person", "h", "w", "bmi", " ".join("%9s" % m[:9] for m in MEASUREMENTS)))
        for name, h, w in people:
            vals = [est(models[m], fs, h, w) for m in MEASUREMENTS]
            print("   %-15s %6.1f %6.1f %5.1f %s" % (name, h, w, w / (h / 100) ** 2, " ".join("%9.1f" % v for v in vals)))

    print("\n=== Sanity 2b: WP12 breast heuristic (female; cm) ===")
    m = out["models"]["female"]
    h = BREAST_HEURISTIC["female"]
    lo, _, hi = h["range"]
    print("  %-10s %8s %8s %8s %8s" % ("h / w", "bust", "breast", "chest*", "bust*"))
    for hh, ww in ((150, 45), (163, 68), (160, 95), (163, 120), (175, 60), (170, 80), (155, 110)):
        bust = est(m["chest"], fs, hh, ww)
        br = min(hi, max(lo, est(m["breast"], fs, hh, ww)))
        rib = bust - (br - h["basis"])
        print("  %3d / %3d  %8.1f %8.1f %8.1f %8.1f" % (hh, ww, bust, br, rib, rib + br - h["basis"]))
    print("  (chest* = estimated Chest slider, bust* = chest* + breast share = ANSUR bust)")

    print("\n=== Sanity 3: monotone in weight for circumferences (fixed height) ===")
    ok_all = True
    for sex, models in out["models"].items():
        st = out["stats"][sex]
        wlo, whi = out["inputRange"][sex]["weightKg"]
        heights = [st["height"]["p01"] + i * (st["height"]["p99"] - st["height"]["p01"]) / 10 for i in range(11)]
        heights += list(SLIDER_RANGES[sex]["height"][::2])
        for m in CIRCUMFERENCES:
            worst = min(est(models[m], fs, h, w + 1) - est(models[m], fs, h, w)
                        for h in heights for w in range(int(wlo), int(whi)))
            ok = worst > 0
            ok_all &= ok
            print("  %-6s %-9s min d/dw = %.3f cm/kg  %s" % (sex, m, worst, "OK" if ok else "NOT MONOTONE"))
    print("  monotonicity:", "PASS" if ok_all else "FAIL")

    print("\n=== Sanity 3b: slider ranges for the added measurements (PLAN.md WP8 rule) ===")
    for sex in out["models"]:
        for m in EXTRA_MEASUREMENTS:
            st = out["stats"][sex][m]
            lo, b, hi = extra_slider_range(st)
            SLIDER_RANGES[sex][m] = (lo, b, hi)
            print("  %-6s %-10s mean %.2f p01 %.2f p99 %.2f -> slider min %d / basis %.1f / max %d"
                  % (sex, m, st["mean"], st["p01"], st["p99"], lo, b, hi))

    print("\n=== Sanity 4: predictions outside PLAN slider ranges, h and w in [p01, p99] ===")
    for sex, models in out["models"].items():
        st = out["stats"][sex]
        hs = [st["height"]["p01"] + i * (st["height"]["p99"] - st["height"]["p01"]) / 20 for i in range(21)]
        ws = [st["weight"]["p01"] + i * (st["weight"]["p99"] - st["weight"]["p01"]) / 20 for i in range(21)]
        bmi_lo, bmi_hi = st["bmi"]["p01"], st["bmi"]["p99"]
        for m in MEASUREMENTS + EXTRA_MEASUREMENTS:
            lo, _, hi = SLIDER_RANGES[sex][m]
            grid = [(h, w, est(models[m], fs, h, w)) for h in hs for w in ws]
            bad = [g for g in grid if not lo <= g[2] <= hi]
            bad_real = [g for g in bad if bmi_lo <= g[1] / (g[0] / 100) ** 2 <= bmi_hi]
            pmin, pmax = min(g[2] for g in grid), max(g[2] for g in grid)
            msg = "OK" if not bad else "FLAG %d/%d grid points (%d with BMI in p01-p99)" % (len(bad), len(grid), len(bad_real))
            print("  %-6s %-14s range [%g, %g]  pred [%.1f, %.1f]  %s" % (sex, m, lo, hi, pmin, pmax, msg))
            for h, w, p in sorted(bad, key=lambda g: abs(g[2] - (lo + hi) / 2), reverse=True)[:2]:
                print("         e.g. h=%.1f w=%.1f (bmi %.1f) -> %.1f" % (h, w, w / (h / 100) ** 2, p))
        # Full UI range check (informational): height slider range x weight input range.
        hlo, _, hhi = SLIDER_RANGES[sex]["height"]
        wlo, whi = out["inputRange"][sex]["weightKg"]
        outside = []
        for m in MEASUREMENTS:
            lo, _, hi = SLIDER_RANGES[sex][m]
            vals = [est(models[m], fs, h, w) for h in (hlo, hhi) for w in (wlo, whi)]
            if min(vals) < lo or max(vals) > hi:
                outside.append("%s [%.0f..%.0f]" % (m, min(vals), max(vals)))
        print("  %-6s full UI corners (h %g-%g, w %g-%g) outside slider range (clamped by viewer): %s"
              % (sex, hlo, hhi, wlo, whi, ", ".join(outside) or "none"))


if __name__ == "__main__":
    main()
