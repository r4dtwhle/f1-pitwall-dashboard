"""[D] ANALITIK — pit stop cost and undercut / overcut battles (descriptive / diagnostic).

Questions
  1. How much race time does one pit stop cost here, and who had a slow stop?
  2. When two cars fighting each other pitted a few laps apart, did pitting first (undercut)
     or staying out longer (overcut) win the position?

Input : data/processed/<race>/laps_processed.parquet, data/raw/<race>/pit.parquet, race_control
Output: data/processed/<race>/analytics/
  pit_stops.csv         one row per stop: pit loss, stationary time, penalty served, positions
  undercut_pairs.csv    one row per battle: gap before vs after the stop cycle, verdict
  pit_analysis.json     the same, for the dashboard
  fig_pit_loss.png      time lost per stop
  fig_undercut.png      gap before -> after for every battle

Method
  Pit loss = (in-lap + out-lap) - 2 x reference lap. The reference lap is the driver's median
  green-flag lap within REF_WINDOW laps of the stop (pit laps excluded). Using two whole laps
  makes it independent of where the timing line sits inside the pit lane (at Mexico the pit
  lane crosses it, so the lane time is split over both laps).
  Time penalties served at the stop (stewards' messages issued before the stop) are reported
  separately and subtracted in pit_loss_ex_penalty_s.

  A battle = two cars within BATTLE_GAP_S of each other on the lap before the first one pits,
  whose stops are 1..MAX_LAPS_APART laps apart. Gaps are measured where both cars cross the
  line on the same lap:  before = lap before the first car's in-lap,
                         after  = the second car's out-lap (both cycles complete).
  gap > 0 means the first-stopping car is behind.  Behind -> ahead = undercut worked;
  ahead -> behind = overcut worked; otherwise the order held.

Limits: one race; tyre offset and traffic after the stop are part of the outcome, not removed;
a battle can be decided by something other than the stop (e.g. a mistake on the out-lap).

Run from the project root:  python analytics/pit_stops.py
"""
import json
import re
import sys
from pathlib import Path

import matplotlib
import numpy as np
import pandas as pd

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

REF_WINDOW = 5        # laps either side of the stop used for the reference pace
BATTLE_GAP_S = 3.5    # cars closer than this on track count as fighting each other
MAX_LAPS_APART = 6    # stops further apart than this are separate strategies, not a battle

BLUE, ORANGE, AQUA, GREY = "#257de0", "#f47230", "#00b894", "#9a9a9a"
INK, INK_2, GRID = "#191919", "#666666", "#e6e6e6"
VERDICT_COLOR = {"undercut worked": AQUA, "overcut worked": ORANGE, "order held": BLUE}
plt.rcParams.update({
    "font.family": "sans-serif", "font.size": 10, "axes.edgecolor": GRID, "axes.labelcolor": INK_2,
    "xtick.color": INK_2, "ytick.color": INK_2, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "axes.titlesize": 11, "axes.titleweight": "bold", "axes.titlecolor": INK, "figure.dpi": 110,
})


def penalties(rc: pd.DataFrame, drivers: pd.DataFrame) -> pd.DataFrame:
    """Time penalties from the stewards' messages: driver, seconds, time issued."""
    num_to_acr = drivers.set_index("driver_number")["name_acronym"]
    rows = []
    for r in rc.itertuples():
        m = re.search(r"(\d+) SECOND TIME PENALTY FOR CAR (\d+)", str(r.message))
        if m:
            rows.append({"driver": num_to_acr.get(int(m.group(2))), "seconds": int(m.group(1)),
                         "t": r.t, "lap": r.lap_number, "reason": str(r.message).split(" - ")[-1]})
    return pd.DataFrame(rows, columns=["driver", "seconds", "t", "lap", "reason"])


def stop_table(laps, pit, drivers, pens) -> pd.DataFrame:
    acr = drivers.set_index("driver_number")["name_acronym"]
    pit = pit.assign(driver=pit["driver_number"].map(acr)).sort_values("t")
    pit["stop_no"] = pit.groupby("driver").cumcount() + 1
    served = set()
    rows = []
    for p in pit.itertuples():
        dl = laps[laps["driver"] == p.driver].set_index("lap_number")
        # in-lap = flagged pit-in lap at/just before the recorded lap; out-lap = the one after it
        cand = [n for n in (p.lap_number, p.lap_number + 1) if n in dl.index and dl.at[n, "is_pit_in_lap"]]
        in_lap = cand[0] if cand else p.lap_number
        out_lap = in_lap + 1
        near = dl[(abs(dl.index - in_lap) <= REF_WINDOW) & dl["is_green"] & ~dl["is_pit_lap"]
                  & dl["lap_duration"].notna()]
        ref = near["lap_duration"].median()
        t_in = dl.at[in_lap, "lap_duration"] if in_lap in dl.index else np.nan
        t_out = dl.at[out_lap, "lap_duration"] if out_lap in dl.index else np.nan
        loss = t_in + t_out - 2 * ref
        # penalty served at this stop = issued before it and not yet served at an earlier stop
        pen = pens[(pens["driver"] == p.driver) & (pens["t"] < p.t)]
        pen = pen[~pen.index.isin(served)]
        served.update(pen.index)
        pen_s = int(pen["seconds"].sum())
        pos_before = dl.at[in_lap - 1, "position"] if in_lap - 1 in dl.index else np.nan
        pos_after = dl.at[out_lap, "position"] if out_lap in dl.index else np.nan
        # a stop whose in- or out-lap ran behind the safety car is cheap and not comparable to green-flag stops
        neutral = any(bool(dl.at[n, c]) for n in (in_lap, out_lap) if n in dl.index for c in ("is_sc", "is_vsc", "is_red"))
        rows.append({
            "driver": p.driver, "stop_no": int(p.stop_no), "in_lap": int(in_lap),
            "compound_before": dl.at[in_lap, "compound"] if in_lap in dl.index else None,
            "compound_after": dl.at[out_lap, "compound"] if out_lap in dl.index else None,
            "ref_lap_s": ref, "in_lap_s": t_in, "out_lap_s": t_out, "pit_loss_s": loss,
            "lane_s": p.lane_duration, "stationary_s": p.stop_duration, "penalty_served_s": pen_s,
            "pit_loss_ex_penalty_s": loss - pen_s,
            "pos_before": pos_before, "pos_after_outlap": pos_after,
            "positions_lost": pos_after - pos_before,
            "under_neutral": neutral,
        })
    st = pd.DataFrame(rows)
    normal = st[st["penalty_served_s"] == 0]["stationary_s"].median()
    st["slow_stop"] = (st["penalty_served_s"] == 0) & (st["stationary_s"] > normal + 2.0)
    return st


def battle_table(laps, stops) -> pd.DataFrame:
    t_end = laps.pivot_table(index="lap_number", columns="driver", values="t_end")
    first = stops.sort_values("in_lap")
    rows = []
    for a in first.itertuples():
        for b in first.itertuples():
            lag = b.in_lap - a.in_lap
            if a.driver == b.driver or not (1 <= lag <= MAX_LAPS_APART):
                continue
            before_lap, after_lap = a.in_lap - 1, b.in_lap + 1
            if before_lap not in t_end.index or after_lap not in t_end.index:
                continue
            g0 = t_end.at[before_lap, a.driver] - t_end.at[before_lap, b.driver]
            g1 = t_end.at[after_lap, a.driver] - t_end.at[after_lap, b.driver]
            if np.isnan(g0) or np.isnan(g1) or abs(g0) > BATTLE_GAP_S:
                continue
            if g0 > 0 > g1:
                verdict = "undercut worked"
            elif g0 < 0 < g1:
                verdict = "overcut worked"
            else:
                verdict = "order held"
            rows.append({
                "first_stopper": a.driver, "rival": b.driver, "first_in_lap": a.in_lap, "rival_in_lap": b.in_lap,
                "laps_apart": lag, "gap_before_s": g0, "gap_after_s": g1, "gain_s": g0 - g1,
                "verdict": verdict,
                "penalty_involved": bool(a.penalty_served_s or b.penalty_served_s),
                "first_tyre": f"{a.compound_before}->{a.compound_after}",
                "rival_tyre": f"{b.compound_before}->{b.compound_after}",
            })
    return pd.DataFrame(rows)


# ----------------------------------------------------------------------------
# Charts
# ----------------------------------------------------------------------------
def fig_pit_loss(stops, out):
    s = stops.dropna(subset=["pit_loss_s"]).copy()
    s["label"] = s["driver"] + "  stop " + s["stop_no"].astype(str) + "  (lap " + s["in_lap"].astype(str) + ")"
    s = s.sort_values("pit_loss_s")
    fig, ax = plt.subplots(figsize=(8, 0.3 * len(s) + 1.5))
    y = np.arange(len(s))
    normal = (s["penalty_served_s"] == 0) & ~s["slow_stop"] & ~s.get("under_neutral", False)
    med = s.loc[normal, "pit_loss_s"].median()
    ax.hlines(y, 0, s["pit_loss_s"], color=GRID, lw=2)
    ax.scatter(s.loc[normal, "pit_loss_s"], y[normal.to_numpy()], s=55, color=BLUE, zorder=3,
               edgecolor="white", linewidth=1.5, label="normal stop")
    odd = ~normal.to_numpy()
    ax.scatter(s.loc[odd, "pit_loss_s"], y[odd], s=55, color=ORANGE, zorder=3, edgecolor="white",
               linewidth=1.5, label="penalty / slow stop / under SC")
    for yi, r in zip(y, s.itertuples()):
        note = (f"+{r.penalty_served_s}s penalty" if r.penalty_served_s else "slow stop" if r.slow_stop
                else "under SC/VSC" if getattr(r, "under_neutral", False) else "")
        if note:
            still = f" · stationary {r.stationary_s:.1f}s" if r.stationary_s is not None and pd.notna(r.stationary_s) else ""
            ax.annotate(f"{note}{still}", (r.pit_loss_s, yi), xytext=(8, -3),
                        textcoords="offset points", fontsize=8, color=INK_2)
    ax.axvline(med, color=INK_2, lw=1, ls="--")
    ax.text(med, len(s) - 0.4, f" median normal stop {med:.1f}s", color=INK_2, fontsize=8.5, va="bottom")
    ax.set_yticks(y, s["label"], fontsize=8.5)
    ax.grid(axis="y", visible=False)
    ax.set_xlim(0, s["pit_loss_s"].max() * 1.35)
    ax.set_xlabel("race time lost to the stop (s) = in-lap + out-lap − 2 × normal lap")
    ax.set_title("What one pit stop costs — Mexico City GP 2024", loc="left")
    ax.legend(frameon=False, loc="lower right", labelcolor=INK)
    fig.tight_layout()
    fig.savefig(out / "fig_pit_loss.png", bbox_inches="tight", facecolor="white")
    plt.close(fig)


def fig_undercut(battles, out):
    # battles where a time penalty was served are decided by the penalty, not the strategy:
    # they stay in the CSV but would stretch the axis and hide the real battles
    if battles.empty:   # no pair of cars close enough around their stops
        return
    b = battles[~battles["penalty_involved"]].sort_values(["verdict", "gain_s"]).reset_index(drop=True)
    if b.empty:
        return
    fig, ax = plt.subplots(figsize=(8.5, 0.42 * len(b) + 1.6))
    lim = max(abs(b[["gap_before_s", "gap_after_s"]]).max().max(), 1) * 1.3
    ax.axvspan(-lim, 0, color="#f5f5f5", zorder=0)
    ax.axvline(0, color=INK_2, lw=1)
    for i, r in b.iterrows():
        col = VERDICT_COLOR[r.verdict]
        ax.annotate("", xy=(r.gap_after_s, i), xytext=(r.gap_before_s, i),
                    arrowprops=dict(arrowstyle="-|>", color=col, lw=2, shrinkA=0, shrinkB=3))
        ax.scatter([r.gap_before_s], [i], s=36, color="white", edgecolor=col, linewidth=2, zorder=3)
    ax.set_yticks(range(len(b)), [f"{r.first_stopper} (lap {r.first_in_lap}) vs {r.rival} (lap {r.rival_in_lap})"
                                  for r in b.itertuples()], fontsize=8.5)
    ax.set_xlim(lim, -lim)  # ahead (negative gap) on the right
    ax.grid(axis="y", visible=False)
    ax.text(lim * 0.97, -0.9, "first stopper BEHIND", color=INK_2, fontsize=8.5, ha="left")
    ax.text(-lim * 0.97, -0.9, "first stopper AHEAD", color=INK_2, fontsize=8.5, ha="right")
    ax.set_ylim(len(b) - 0.4, -1.4)
    ax.set_xlabel("gap of the car that pitted first to its rival (s) — circle: before, arrow tip: after both stops")
    ax.set_title(f"Undercut or overcut? Cars within {BATTLE_GAP_S}s before the stops (no penalties)", loc="left")
    present = [v for v in VERDICT_COLOR if v in set(b["verdict"])]
    handles = [plt.Line2D([], [], color=VERDICT_COLOR[v], lw=2.5) for v in present]
    ax.legend(handles, present, frameon=False, loc="upper left", bbox_to_anchor=(0, -0.11 - 1.2 / len(b)),
              ncol=3, labelcolor=INK)
    fig.tight_layout()
    fig.savefig(out / "fig_undercut.png", bbox_inches="tight", facecolor="white")
    plt.close(fig)


def main() -> None:
    raw, proc = config.raw_dir(), config.processed_dir()
    if not (proc / "laps_processed.parquet").exists():
        sys.exit("Run etl/build_frames.py first.")
    out = proc / "analytics"
    out.mkdir(parents=True, exist_ok=True)

    laps = pd.read_parquet(proc / "laps_processed.parquet")
    pit = pd.read_parquet(raw / "pit.parquet")
    drivers = pd.read_parquet(raw / "drivers.parquet")
    pens = penalties(pd.read_parquet(raw / "race_control.parquet"), drivers)

    stops = stop_table(laps, pit, drivers, pens)
    battles = battle_table(laps, stops)
    stops.round(3).to_csv(out / "pit_stops.csv", index=False)
    battles.round(3).to_csv(out / "undercut_pairs.csv", index=False)

    normal = stops[(stops["penalty_served_s"] == 0) & ~stops["slow_stop"] & ~stops["under_neutral"]]
    # stops far from the typical one (damage, a lap-1 stop, a stop under SC) do not describe a normal stop;
    # races without stationary times in OpenF1 cannot flag slow stops, so drop them by distance instead
    loss = normal["pit_loss_s"].dropna()
    mad = (loss - loss.median()).abs().median() * 1.4826
    if len(loss) >= 5 and mad > 0:
        normal = normal[(normal["pit_loss_s"] - loss.median()).abs() <= 3 * mad]

    def num(v, nd=2):
        """float or None (JSON has no NaN)."""
        return None if v is None or pd.isna(v) else round(float(v), nd)

    summary = {
        "stops": len(stops),
        "median_pit_loss_s": num(normal["pit_loss_s"].median()),
        "pit_loss_range_s": [num(normal["pit_loss_s"].min()), num(normal["pit_loss_s"].max())],
        "median_stationary_s": num(normal["stationary_s"].median()),
        "battles": len(battles),
        "verdicts": battles["verdict"].value_counts().to_dict() if len(battles) else {},
    }
    (out / "pit_analysis.json").write_text(json.dumps({
        "race": f"{config.RACE_NAME} {config.RACE_YEAR}",
        "method": {"ref_window_laps": REF_WINDOW, "battle_gap_s": BATTLE_GAP_S, "max_laps_apart": MAX_LAPS_APART},
        "summary": summary,
        "penalties": json.loads(pens.round(1).to_json(orient="records")),
        "stops": json.loads(stops.round(3).to_json(orient="records")),
        "battles": json.loads(battles.round(3).to_json(orient="records")),
    }, indent=1, allow_nan=False), encoding="utf-8")

    fig_pit_loss(stops, out)
    fig_undercut(battles, out)

    print(f"Saved to {out}")
    print(f"\nPit stops: {summary['stops']}  | normal stop costs {summary['median_pit_loss_s']}s "
          f"(range {summary['pit_loss_range_s'][0]}-{summary['pit_loss_range_s'][1]}s), "
          f"stationary {summary['median_stationary_s']}s")
    cols = ["driver", "stop_no", "in_lap", "compound_before", "compound_after", "pit_loss_s", "stationary_s",
            "penalty_served_s", "slow_stop", "pos_before", "pos_after_outlap"]
    print(stops[cols].round(1).to_string(index=False))
    print(f"\nBattles decided around the stops ({len(battles)}): {summary['verdicts']}")
    if len(battles):
        print(battles[["first_stopper", "first_in_lap", "rival", "rival_in_lap", "gap_before_s", "gap_after_s",
                       "gain_s", "verdict", "penalty_involved"]].round(2).to_string(index=False))


if __name__ == "__main__":
    main()
