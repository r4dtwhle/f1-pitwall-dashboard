"""[D] ANALITIK — tyre degradation per stint and per compound (descriptive / diagnostic).

Question: how much slower does a car get for every extra lap on the same set of tyres,
and does that differ between compounds?

Input : data/processed/<race>/laps_clean.parquet   (green-flag, non-pit, timed laps from etl/)
Output: data/processed/<race>/analytics/
  stint_degradation.csv   one row per stint: slope (s/lap), R², laps used
  compound_summary.csv    per compound: pooled slope with 95% CI, median stint slope
  degradation.json        same numbers, small, for the dashboard tyre panel
  fig_deg_curves.png      lap-time delta vs tyre age, one panel per compound
  fig_stint_slopes.png    every stint's degradation rate, by compound
  fig_strategy.png        stint timeline per driver (context for the numbers)

Method
  1. Extra cleaning: drop laps more than OUTLIER_S slower than the stint's 5-lap rolling
     median (traffic, mistakes, blue flags) — these are not tyre wear.
  2. Fuel correction: a car gets ~FUEL_S_PER_LAP faster each lap as fuel burns, which hides
     wear. corrected = lap_time + FUEL_S_PER_LAP * (lap_number - 1)  (i.e. "same fuel load").
  3. Per stint: ordinary least squares  corrected_time ~ a + b * tyre_age.  b = degradation.
  4. Per compound: pooled within-stint (fixed-effects) slope — subtract each stint's mean
     first, so differences in car pace between drivers do not leak into the slope.

Limits (say these in the report): one race only; fuel effect is an assumed constant; track
evolution (rubber laid down) also makes laps faster over time and is not separated out;
compound and stint phase are confounded (most cars ran MEDIUM first, HARD second).

Run from the project root:  python analytics/tyre_degradation.py
"""
import json
import sys
from pathlib import Path

import matplotlib
import numpy as np
import pandas as pd

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

FUEL_S_PER_LAP = 0.055   # assumed: ~1.7 kg fuel/lap x ~0.033 s/kg
OUTLIER_S = 1.5          # slower than stint rolling median by more than this -> not tyre wear
MIN_STINT_LAPS = 8       # shorter stints give unstable slopes
COMPOUNDS = ["SOFT", "MEDIUM", "HARD", "INTERMEDIATE", "WET"]

# chart styling (validated categorical slots 1-3 on a light surface; identity also in labels)
COLOR = {"HARD": "#257de0", "MEDIUM": "#f47230", "SOFT": "#00b894", "INTERMEDIATE": "#2e9e5b", "WET": "#6b5bd6"}
INK, INK_2, GRID = "#191919", "#666666", "#e6e6e6"
plt.rcParams.update({
    "font.family": "sans-serif", "font.size": 10, "axes.edgecolor": GRID, "axes.labelcolor": INK_2,
    "xtick.color": INK_2, "ytick.color": INK_2, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "axes.titlesize": 11, "axes.titleweight": "bold", "axes.titlecolor": INK, "figure.dpi": 110,
})


def ols(x, y):
    """Slope, intercept, R² and slope standard error of y = a + b x."""
    x, y = np.asarray(x, float), np.asarray(y, float)
    b, a = np.polyfit(x, y, 1)
    resid = y - (a + b * x)
    ss_res, ss_tot = (resid ** 2).sum(), ((y - y.mean()) ** 2).sum()
    se = np.sqrt(ss_res / max(len(x) - 2, 1) / ((x - x.mean()) ** 2).sum())
    return b, a, (1 - ss_res / ss_tot) if ss_tot > 0 else np.nan, se


def prepare(laps: pd.DataFrame) -> pd.DataFrame:
    laps = laps.sort_values(["driver", "lap_number"]).copy()
    laps["stint_id"] = laps["driver"] + "-" + laps["stint"].astype(int).astype(str)
    roll = laps.groupby("stint_id")["lap_duration"].transform(
        lambda s: s.rolling(5, center=True, min_periods=1).median())
    laps["is_outlier"] = laps["lap_duration"] > roll + OUTLIER_S
    laps["fuel_corrected"] = laps["lap_duration"] + FUEL_S_PER_LAP * (laps["lap_number"] - 1)
    return laps


def stint_table(laps: pd.DataFrame) -> pd.DataFrame:
    rows = []
    for sid, s in laps[~laps["is_outlier"]].groupby("stint_id"):
        row = {"stint_id": sid, "driver": s["driver"].iat[0], "stint": int(s["stint"].iat[0]),
               "compound": s["compound"].iat[0], "laps_used": len(s),
               "lap_from": int(s["lap_number"].min()), "lap_to": int(s["lap_number"].max()),
               "tyre_age_from": int(s["tyre_age"].min()), "tyre_age_to": int(s["tyre_age"].max()),
               "median_lap_s": s["lap_duration"].median()}
        if len(s) >= MIN_STINT_LAPS:
            b, a, r2, se = ols(s["tyre_age"], s["fuel_corrected"])
            raw_b = ols(s["tyre_age"], s["lap_duration"])[0]
            row.update(deg_s_per_lap=b, deg_se=se, r2=r2, deg_raw_s_per_lap=raw_b)
        rows.append(row)
    return pd.DataFrame(rows)


def compound_table(laps: pd.DataFrame, stints: pd.DataFrame) -> pd.DataFrame:
    usable = set(stints.loc[stints["laps_used"] >= MIN_STINT_LAPS, "stint_id"])
    d = laps[~laps["is_outlier"] & laps["stint_id"].isin(usable)].copy()
    # within-stint demeaning = stint fixed effects
    for col in ["fuel_corrected", "tyre_age", "lap_duration"]:
        d[col + "_dm"] = d[col] - d.groupby("stint_id")[col].transform("mean")
    rows = []
    for comp in COMPOUNDS:
        c = d[d["compound"] == comp]
        st = stints[(stints["compound"] == comp)]
        base = {"compound": comp, "laps_total": int((laps["compound"] == comp).sum()),
                "stints_total": len(st), "stints_used": int(st["stint_id"].isin(usable).sum())}
        if c["stint_id"].nunique() < 2:
            rows.append({**base, "note": "insufficient data (too few long stints)"})
            continue
        x, y = c["tyre_age_dm"].to_numpy(), c["fuel_corrected_dm"].to_numpy()
        b = (x * y).sum() / (x * x).sum()
        resid = y - b * x
        dof = len(x) - c["stint_id"].nunique() - 1
        se = np.sqrt((resid ** 2).sum() / dof / (x * x).sum())
        raw_b = (x * c["lap_duration_dm"]).sum() / (x * x).sum()
        su = st.dropna(subset=["deg_s_per_lap"]) if "deg_s_per_lap" in st else st.iloc[0:0]
        rows.append({**base, "laps_used": int(len(c)), "deg_s_per_lap": b, "ci95_low": b - 1.96 * se,
                     "ci95_high": b + 1.96 * se, "deg_raw_s_per_lap": raw_b,
                     "median_stint_deg": su["deg_s_per_lap"].median(),
                     "iqr_stint_deg": su["deg_s_per_lap"].quantile(.75) - su["deg_s_per_lap"].quantile(.25),
                     "max_tyre_age": int(c["tyre_age"].max()),
                     "loss_over_20_laps_s": 20 * b, "note": ""})
    return pd.DataFrame(rows)


# ----------------------------------------------------------------------------
# Charts
# ----------------------------------------------------------------------------
def fig_curves(laps, comp, out):
    shown = comp.dropna(subset=["deg_s_per_lap"])
    fig, axes = plt.subplots(1, len(shown), figsize=(5.2 * len(shown), 4.2), sharey=True, squeeze=False)
    for ax, r in zip(axes[0], shown.itertuples()):
        c = laps[(laps["compound"] == r.compound) & ~laps["is_outlier"]].copy()
        # delta to each stint's own average, so different car speeds sit on one baseline
        c["delta"] = c["fuel_corrected"] - c.groupby("stint_id")["fuel_corrected"].transform("mean")
        c["age_c"] = c["tyre_age"] - c.groupby("stint_id")["tyre_age"].transform("mean")
        ax.scatter(c["tyre_age"], c["delta"], s=12, color=COLOR[r.compound], alpha=0.35, linewidths=0)
        g = c.groupby("tyre_age")["delta"]
        med = g.median()[g.size() >= 5]  # only ages with enough laps to be meaningful
        ax.plot(med.index, med.values, color=INK_2, lw=1, alpha=.8, label="median per tyre age")
        xs = np.array([c["tyre_age"].min(), c["tyre_age"].max()])
        mid = c["tyre_age"].mean()
        ax.plot(xs, r.deg_s_per_lap * (xs - mid), color=COLOR[r.compound], lw=2.2)
        ax.set_title(f"{r.compound}  ·  {r.deg_s_per_lap:+.3f} s per lap", loc="left")
        ax.text(0.02, 0.03, f"{r.stints_used} stints · {int(r.laps_used)} laps · 95% CI "
                f"{r.ci95_low:+.3f} to {r.ci95_high:+.3f}", transform=ax.transAxes, color=INK_2, fontsize=8.5)
        ax.set_xlabel("tyre age (laps)")
    axes[0][0].set_ylabel("fuel-corrected lap time vs stint average (s)")
    axes[0][0].legend(frameon=False, loc="upper left", fontsize=8.5, labelcolor=INK_2)
    fig.suptitle("Lap time grows with tyre age — Mexico City GP 2024", x=0.01, ha="left",
                 fontsize=12.5, fontweight="bold", color=INK)
    fig.tight_layout()
    fig.savefig(out / "fig_deg_curves.png", bbox_inches="tight", facecolor="white")
    plt.close(fig)


def fig_slopes(stints, out):
    s = stints.dropna(subset=["deg_s_per_lap"]).copy()
    s["label"] = s["driver"] + "  stint " + s["stint"].astype(str)
    s = s.sort_values(["compound", "deg_s_per_lap"])
    fig, ax = plt.subplots(figsize=(7.5, 0.24 * len(s) + 1.4))
    y = np.arange(len(s))
    for comp in s["compound"].unique():
        m = (s["compound"] == comp).to_numpy()
        ax.errorbar(s.loc[m, "deg_s_per_lap"], y[m], xerr=1.96 * s.loc[m, "deg_se"], fmt="o", ms=6,
                    color=COLOR[comp], ecolor=COLOR[comp], elinewidth=1, alpha=.9, label=comp,
                    markeredgecolor="white", markeredgewidth=1.5)
    ax.axvline(0, color=INK_2, lw=1)
    ax.set_yticks(y, s["label"], fontsize=8.5)
    ax.grid(axis="y", visible=False)
    ax.set_xlabel("degradation (s per lap of tyre age, fuel-corrected) — bars: 95% CI")
    ax.set_title("Degradation rate of every stint (≥ %d clean laps)" % MIN_STINT_LAPS, loc="left")
    ax.legend(frameon=False, loc="lower right", labelcolor=INK)
    fig.tight_layout()
    fig.savefig(out / "fig_stint_slopes.png", bbox_inches="tight", facecolor="white")
    plt.close(fig)


def fig_strategy(all_laps, out):
    st = (all_laps.dropna(subset=["compound"]).groupby(["driver", "stint"])
          .agg(compound=("compound", "first"), a=("lap_number", "min"), b=("lap_number", "max"),
               final=("position", "last")).reset_index())
    order = st.groupby("driver")["final"].last().sort_values().index.tolist()
    fig, ax = plt.subplots(figsize=(9, 0.3 * len(order) + 1.3))
    for i, drv in enumerate(order):
        for r in st[st["driver"] == drv].itertuples():
            ax.barh(i, r.b - r.a + 1, left=r.a - 0.5, height=0.62, color=COLOR.get(r.compound, "#999"),
                    edgecolor="white", linewidth=2)
    ax.set_yticks(range(len(order)), order, fontsize=8.5)
    ax.invert_yaxis()
    ax.grid(axis="y", visible=False)
    ax.set_xlabel("lap")
    ax.set_xlim(0, all_laps["lap_number"].max() + 1)
    ax.set_title("Tyre strategy by driver (sorted by final position)", loc="left")
    handles = [plt.Rectangle((0, 0), 1, 1, color=COLOR[c]) for c in COMPOUNDS]
    ax.legend(handles, COMPOUNDS, frameon=False, ncol=3, loc="lower right", bbox_to_anchor=(1, 1.0),
              labelcolor=INK, fontsize=9)
    fig.tight_layout()
    fig.savefig(out / "fig_strategy.png", bbox_inches="tight", facecolor="white")
    plt.close(fig)


def main() -> None:
    proc = config.processed_dir()
    src = proc / "laps_clean.parquet"
    if not src.exists():
        sys.exit(f"{src} not found. Run etl/build_frames.py first.")
    out = proc / "analytics"
    out.mkdir(parents=True, exist_ok=True)

    laps = prepare(pd.read_parquet(src))
    stints = stint_table(laps)
    comp = compound_table(laps, stints)
    stints.round(4).to_csv(out / "stint_degradation.csv", index=False)
    comp.round(4).to_csv(out / "compound_summary.csv", index=False)

    payload = {
        "race": f"{config.RACE_NAME} {config.RACE_YEAR}",
        "method": {"fuel_s_per_lap": FUEL_S_PER_LAP, "outlier_s": OUTLIER_S, "min_stint_laps": MIN_STINT_LAPS,
                   "model": "OLS lap_time ~ tyre_age, stint fixed effects, fuel-corrected"},
        "compounds": json.loads(comp.round(4).to_json(orient="records")),
        "stints": json.loads(stints.round(4).to_json(orient="records")),
    }
    (out / "degradation.json").write_text(json.dumps(payload, indent=1), encoding="utf-8")

    fig_curves(laps, comp, out)
    fig_slopes(stints, out)
    fig_strategy(pd.read_parquet(proc / "laps_processed.parquet"), out)

    print(f"Saved to {out}")
    print(f"  clean laps {len(laps)}, outliers dropped {int(laps['is_outlier'].sum())}, "
          f"stints {len(stints)} ({int(stints['deg_s_per_lap'].notna().sum())} with >= {MIN_STINT_LAPS} laps)")
    print("\nDegradation per compound (fuel-corrected, s per lap of tyre age):")
    for r in comp.itertuples():
        if isinstance(r.note, str) and r.note:
            print(f"  {r.compound:<7} {r.note}  ({r.laps_total} laps)")
        else:
            print(f"  {r.compound:<7} {r.deg_s_per_lap:+.3f}  [95% CI {r.ci95_low:+.3f}, {r.ci95_high:+.3f}]  "
                  f"median stint {r.median_stint_deg:+.3f}  raw (no fuel corr.) {r.deg_raw_s_per_lap:+.3f}  "
                  f"-> {r.loss_over_20_laps_s:+.2f} s after 20 laps  ({r.stints_used} stints, {int(r.laps_used)} laps)")
    top = stints.dropna(subset=["deg_s_per_lap"]).sort_values("deg_s_per_lap")
    print("\nLowest wear :", ", ".join(f"{r.stint_id} {r.compound[0]} {r.deg_s_per_lap:+.3f}" for r in top.head(3).itertuples()))
    print("Highest wear:", ", ".join(f"{r.stint_id} {r.compound[0]} {r.deg_s_per_lap:+.3f}" for r in top.tail(3).itertuples()))


if __name__ == "__main__":
    main()
