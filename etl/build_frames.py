"""[B]+[C] ETL — turn raw OpenF1 extracts into replay "frames" (handoff §4 contract).

Reads data/raw/<race>/ (written by ingestion/fetch_race.py) and writes data/processed/<race>/:
  laps_processed.parquet   every lap + derived columns (lap end, compound, tyre age, gap, flags)
  laps_clean.parquet       green-flag, non-pit, timed laps only (input for analytics)
  frames.parquet           long table: one row per tick per car
  replay.json              full replay for the dashboard
  replay_sample.json       first SAMPLE_LAPS laps only, small file to start front-end work

Time alignment: every source is converted to `t` (seconds since session start) at ingestion.
Here all cars are resampled onto one shared clock (a tick every TICK_SECONDS):
  X/Y          linear interpolation of ~3.7 Hz location samples
  position     last known value at that tick (as-of join on /position)
  gap_leader   last known value at that tick (as-of join on /intervals)
  compound     stint that covers the lap the car is on
  in_pit       tick falls inside [pit exit - pit-lane time, pit exit]; OpenF1 stamps a stop at the exit

Run from the project root:  python etl/build_frames.py
"""
import json
import math
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

COMPOUND_CODE = {"SOFT": "S", "MEDIUM": "M", "HARD": "H", "INTERMEDIATE": "I", "WET": "W"}
LABEL = "Replay data historis — simulasi stream, bukan live"


def clean(v, nd=None):
    """NaN/inf -> None, numpy scalars -> python, optional rounding (JSON safe)."""
    if v is None:
        return None
    if isinstance(v, (np.floating, float)):
        if math.isnan(v) or math.isinf(v):
            return None
        return round(float(v), nd) if nd is not None else float(v)
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, np.bool_):
        return bool(v)
    return v


def asof(times: np.ndarray, values: np.ndarray, grid: np.ndarray, default=np.nan) -> np.ndarray:
    """Value of the latest sample at or before each grid time (default before the first sample)."""
    if len(values) == 0:   # e.g. a car with no interval samples at all (Silverstone 2024)
        return np.full(len(grid), default, dtype=object if values.dtype == object else float)
    idx = np.searchsorted(times, grid, side="right") - 1
    out = values[np.clip(idx, 0, None)].astype(object if values.dtype == object else float)
    out[idx < 0] = default
    return out


# ----------------------------------------------------------------------------
# 1. Track status timeline from race control messages
# ----------------------------------------------------------------------------
def track_status_timeline(rc: pd.DataFrame) -> pd.DataFrame:
    """Return [t, status] change points: GREEN / SC / VSC / RED / CHEQUERED."""
    events = []
    for r in rc.sort_values("t").itertuples():
        msg = str(r.message).upper()
        flag = str(r.flag).upper() if pd.notna(r.flag) else ""
        scope = str(r.scope) if pd.notna(r.scope) else ""
        if r.category == "SafetyCar":
            if "VIRTUAL" in msg and "DEPLOYED" in msg:
                events.append((r.t, "VSC"))
            elif "DEPLOYED" in msg:
                events.append((r.t, "SC"))
            elif "ENDING" in msg or "IN THIS LAP" in msg:
                pass  # still neutralised until the track is declared clear/green
        elif r.category == "Flag" and scope == "Track":
            if flag == "RED":
                events.append((r.t, "RED"))
            elif flag in ("GREEN", "CLEAR"):
                events.append((r.t, "GREEN"))
            elif flag == "CHEQUERED":
                events.append((r.t, "CHEQUERED"))
    ts = pd.DataFrame(events, columns=["t", "status"])
    # drop repeats so the table only holds real changes
    return ts[ts["status"] != ts["status"].shift()].reset_index(drop=True)


# ----------------------------------------------------------------------------
# 2. Per-lap table (cleaning + derived columns)
# ----------------------------------------------------------------------------
def process_laps(laps, stints, pit, position, drivers, status_tl, t0):
    acr = drivers.set_index("driver_number")["name_acronym"]
    laps = laps.sort_values(["driver_number", "lap_number"]).copy()
    laps["driver"] = laps["driver_number"].map(acr)

    # lap 1 starts at the race start for everybody (OpenF1 leaves some lap-1 starts empty)
    laps.loc[laps["lap_number"] == 1, "t_start"] = laps.loc[laps["lap_number"] == 1, "t_start"].fillna(t0)
    nxt = laps.groupby("driver_number")["t_start"].shift(-1)
    laps["t_end"] = (laps["t_start"] + laps["lap_duration"]).fillna(nxt)

    # compound + tyre age from stints
    st = stints.sort_values(["driver_number", "lap_start"])
    laps["stint"] = np.nan
    for r in st.itertuples():
        m = (laps["driver_number"] == r.driver_number) & laps["lap_number"].between(r.lap_start, r.lap_end)
        laps.loc[m, "stint"] = r.stint_number
        laps.loc[m, "compound"] = r.compound
        laps.loc[m, "tyre_age"] = r.tyre_age_at_start + (laps.loc[m, "lap_number"] - r.lap_start)
    # a lap outside every stint (e.g. the lap a car retires into the pits): carry the last stint on
    g = laps.groupby("driver_number")
    known_lap = laps["lap_number"].where(laps["tyre_age"].notna())
    laps["tyre_age"] = (g["tyre_age"].ffill()
                        + laps["lap_number"] - known_lap.groupby(laps["driver_number"]).ffill())
    laps[["compound", "stint"]] = g[["compound", "stint"]].ffill()
    laps["compound_code"] = laps["compound"].map(COMPOUND_CODE).fillna("?")

    # position at the end of each lap (as-of the /position feed)
    laps["position"] = np.nan
    for num, p in position.sort_values("t").groupby("driver_number"):
        m = laps["driver_number"] == num
        laps.loc[m, "position"] = asof(p["t"].to_numpy(), p["position"].to_numpy(), laps.loc[m, "t_end"].to_numpy())

    # gap to leader at the line = lap-end time minus first car to finish that lap
    laps["gap_to_leader"] = laps["t_end"] - laps.groupby("lap_number")["t_end"].transform("min")

    # pit flags
    pit_in = set(zip(pit["driver_number"], pit["lap_number"]))
    laps["is_pit_in_lap"] = [k in pit_in for k in zip(laps["driver_number"], laps["lap_number"])]
    laps["is_pit_lap"] = laps["is_pit_in_lap"] | laps["is_pit_out_lap"].fillna(False).astype(bool)

    # track-status flags: did the lap overlap an SC / VSC / red period?
    st_t, st_s = status_tl["t"].to_numpy(), status_tl["status"].to_numpy()
    for flag in ["SC", "VSC", "RED"]:
        hit = []
        for a, b in zip(laps["t_start"], laps["t_end"]):
            if pd.isna(a) or pd.isna(b):
                hit.append(False)
                continue
            seg = asof(st_t, st_s, np.array([a]), default="GREEN").tolist()
            seg += st_s[(st_t > a) & (st_t < b)].tolist()
            hit.append(flag in seg)
        laps[f"is_{flag.lower()}"] = hit
    laps["is_green"] = ~(laps["is_sc"] | laps["is_vsc"] | laps["is_red"])

    # starting grid = first snapshot of the position feed
    first = position.sort_values("t").groupby("driver_number")["position"].first()
    laps["grid_position"] = laps["driver_number"].map(first)
    return laps


# ----------------------------------------------------------------------------
# 3. Frames
# ----------------------------------------------------------------------------
def last_moving_time(loc: pd.DataFrame, min_step: float = 5.0) -> float:
    """Last time the car's X/Y actually changed (a stopped car repeats its last position)."""
    d = np.hypot(np.diff(loc["x"].to_numpy()), np.diff(loc["y"].to_numpy()))
    moving = np.nonzero(d > min_step)[0]
    return float(loc["t"].iloc[moving[-1] + 1]) if len(moving) else float(loc["t"].iloc[0])


def build_frames(laps, location, position, intervals, pit, weather, status_tl, drivers, t0, tick):
    total = int(laps["lap_number"].max())
    winner_end = laps.loc[laps["lap_number"] == total, "t_end"].min()
    acr = drivers.set_index("driver_number")["name_acronym"].to_dict()

    # each car's window on track: finishers until their last lap ends, DNFs until they stop moving
    info = {}
    for num, dl in laps.groupby("driver_number"):
        ends = np.sort(dl["t_end"].dropna().to_numpy())
        last_end = ends[-1] if len(ends) else t0
        finished = last_end >= winner_end - 1
        loc = location[location["driver_number"] == num]
        stop = last_end if finished else max(last_moving_time(loc[loc["t"] >= t0]), last_end if len(ends) else t0)
        info[num] = dict(ends=ends, stop=stop, finished=finished,
                         laps=dl.set_index("lap_number"), loc=loc)

    t_last = max(v["stop"] for v in info.values() if v["finished"])
    grid = np.arange(t0, t_last + tick, tick)

    per = {}
    for num, v in info.items():
        loc = v["loc"]
        alive = grid <= v["stop"]
        done = np.searchsorted(v["ends"], grid, side="right")  # laps completed at each tick
        p = position[position["driver_number"] == num].sort_values("t")
        iv = intervals[intervals["driver_number"] == num].sort_values("t")
        pv = pit[pit["driver_number"] == num]
        in_pit = np.zeros(len(grid), bool)
        for r in pv.itertuples():   # r.t = the car leaves the pit lane (it stands still before r.t)
            lane = r.lane_duration if pd.notna(r.lane_duration) else 25.0
            in_pit |= (grid >= r.t - lane) & (grid <= r.t)
        per[num] = dict(
            x=np.interp(grid, loc["t"], loc["x"]), y=np.interp(grid, loc["t"], loc["y"]),
            alive=alive, done=done,
            pos=asof(p["t"].to_numpy(), p["position"].to_numpy(), grid),
            gap=asof(iv["t"].to_numpy(), iv["gap_to_leader"].to_numpy(), grid, default=0.0),
            down=asof(iv["t"].to_numpy(), iv["gap_to_leader_laps_down"].to_numpy(), grid),
            in_pit=in_pit, v=v,
        )

    w = weather.sort_values("t")
    w_idx = np.clip(np.searchsorted(w["t"].to_numpy(), grid, side="right") - 1, 0, None)
    status = asof(status_tl["t"].to_numpy(), status_tl["status"].to_numpy(), grid, default="GREEN")

    frames, rows = [], []
    for i, tsec in enumerate(grid):
        cars = []
        for num, d in per.items():
            v = d["v"]
            k = int(d["done"][i])
            cur_lap = min(k + 1, total)
            lap_row = v["laps"].loc[cur_lap] if cur_lap in v["laps"].index else v["laps"].iloc[-1]
            running = bool(d["alive"][i])
            down = d["down"][i]
            car = {
                "drv": acr[num],
                "x": clean(d["x"][i], 0) if running else None,
                "y": clean(d["y"][i], 0) if running else None,
                "pos": clean(d["pos"][i]),
                "compound": lap_row["compound_code"],
                "tyre_age": clean(lap_row["tyre_age"]),
                "gap_leader": None if not np.isnan(down) else clean(d["gap"][i], 3),
                "laps_down": None if np.isnan(down) else int(down),
                "in_pit": bool(d["in_pit"][i]) and running,
                "lap": cur_lap,
                "status": "running" if running else ("finished" if v["finished"] else "out"),
            }
            cars.append(car)
            rows.append({"t": i, "session_s": float(tsec), **car})
        cars.sort(key=lambda c: c["pos"] if c["pos"] is not None else 99)
        leader_lap = cars[0]["lap"]
        wr = w.iloc[w_idx[i]]
        frames.append({
            "t": i,
            "clock_s": round(float(tsec - t0), 1),
            "lap": int(leader_lap),
            "track_status": status[i],
            "cars": cars,
            "weather": {
                "track_temp": clean(wr["track_temperature"], 1),
                "air_temp": clean(wr["air_temperature"], 1),
                "humidity": clean(wr["humidity"], 1),
                "wind_speed": clean(wr["wind_speed"], 1),
                "rain": bool(wr["rainfall"]),
            },
        })
    return frames, pd.DataFrame(rows)


def track_outline(laps, location, n_points=600):
    """Trace the circuit from the location samples of the fastest timed lap."""
    best = laps.dropna(subset=["lap_duration", "t_start"]).sort_values("lap_duration").iloc[0]
    loc = location[(location["driver_number"] == best["driver_number"])
                   & location["t"].between(best["t_start"], best["t_start"] + best["lap_duration"])]
    step = max(1, len(loc) // n_points)
    pts = [{"x": int(r.x), "y": int(r.y)} for r in loc.iloc[::step].itertuples()]
    return pts + pts[:1], best  # repeat the first point so the drawn loop is closed


def main() -> None:
    raw, out = config.raw_dir(), config.processed_dir()
    if not (raw / "laps.parquet").exists():
        sys.exit(f"Raw data not found in {raw}. Run ingestion/fetch_race.py first.")
    out.mkdir(parents=True, exist_ok=True)

    read = lambda n: pd.read_parquet(raw / f"{n}.parquet")  # noqa: E731
    drivers, laps, stints, pit = read("drivers"), read("laps"), read("stints"), read("pit")
    position, intervals, weather = read("position"), read("intervals"), read("weather")
    rc, location = read("race_control"), read("location")
    meta = json.loads((raw / "meta.json").read_text(encoding="utf-8"))
    tick = config.TICK_SECONDS

    # race distance = last lap anyone completed with a time; OpenF1 sometimes logs the winner's
    # cool-down lap as an extra lap without a duration (Miami 2024: lap 58 of 57)
    total = int(laps.loc[laps["lap_duration"].notna(), "lap_number"].max())
    laps = laps[laps["lap_number"] <= total].copy()
    meta["total_laps"] = total
    t0 = float(laps.loc[laps["lap_number"] == 1, "t_start"].min())  # lights out
    status_tl = track_status_timeline(rc[rc["t"] >= t0 - 60])

    laps = process_laps(laps, stints, pit, position, drivers, status_tl, t0)
    frames, frames_long = build_frames(laps, location, position, intervals, pit, weather,
                                       status_tl, drivers, t0, tick)
    outline, best = track_outline(laps, location)
    write_outputs(out, laps, frames, frames_long, outline, best, drivers, rc, meta, status_tl, t0, tick, pit=pit)


def write_outputs(out, laps, frames, frames_long, outline, best, drivers, rc, meta, status_tl, t0, tick,
                  engine="pandas", pit=None):
    """Serving layer shared by the pandas and the Spark ETL: Parquet tables + replay JSON."""
    out.mkdir(parents=True, exist_ok=True)
    laps = laps.drop(columns=[c for c in laps.columns if c.startswith("segments_")])
    laps.to_parquet(out / "laps_processed.parquet", index=False)
    clean_laps = laps[laps["is_green"] & ~laps["is_pit_lap"] & laps["lap_duration"].notna()
                      & (laps["lap_number"] > 1)]
    clean_laps.to_parquet(out / "laps_clean.parquet", index=False)
    frames_long.to_parquet(out / "frames.parquet", index=False)

    final_order = [c["drv"] for c in frames[-1]["cars"]]
    teams = {r.name_acronym: {"team": r.team_name, "color": f"#{r.team_colour}" if r.team_colour else None,
                              "number": int(r.driver_number), "name": r.full_name}
             for r in drivers.itertuples()}
    replay_meta = {
        "race": f"{meta['event']} {meta['year']}",
        "round": meta.get("round"),
        "country": meta.get("country"),
        "location": meta.get("location"),
        "total_laps": meta["total_laps"],
        "tick_seconds": tick,
        "drivers": final_order,
        "teams": teams,
        "fastest_lap": {"drv": best["driver"], "lap": int(best["lap_number"]),
                        "time_s": round(float(best["lap_duration"]), 3)},
        "source": meta.get("source", "OpenF1"),
        "etl_engine": engine,
        "label": LABEL,
    }

    messages = []
    for r in rc[rc["t"] >= t0].sort_values("t").itertuples():
        if r.category in ("Other",) and re.search(r"PINK|HEAD PADDING", str(r.message)):
            continue
        messages.append({"t": int((r.t - t0) // tick), "lap": clean(r.lap_number),
                         "category": r.category, "message": r.message})

    # per-lap summary for the timing tower, race trace, tyre strategy and pace panels:
    # [lap, end_tick, position, gap_to_leader_s, lap_time_s, compound, pit_in, pit_out,
    #  sector1_s, sector2_s, sector3_s, speed_trap_kmh, green_lap]
    lap_rows = {}
    for drv, dl in laps.sort_values("lap_number").groupby("driver"):
        lap_rows[drv] = [[int(r.lap_number), clean(np.floor((r.t_end - t0) / tick)) if pd.notna(r.t_end) else None,
                          clean(r.position), clean(r.gap_to_leader, 3), clean(r.lap_duration, 3), r.compound_code,
                          bool(r.is_pit_in_lap), bool(r.is_pit_out_lap),
                          clean(r.duration_sector_1, 3), clean(r.duration_sector_2, 3), clean(r.duration_sector_3, 3),
                          clean(r.st_speed), bool(r.is_green)] for r in dl.itertuples()]
    # pit stops as timed by the pit lane loop: [{drv, lap, tick, lane_s, stop_s}]
    pit_rows = []
    if pit is not None:
        acr = drivers.set_index("driver_number")["name_acronym"]
        for r in pit.sort_values("t").itertuples():
            pit_rows.append({"drv": acr.get(r.driver_number), "lap": clean(r.lap_number),
                             "tick": clean(np.floor((r.t - t0) / tick)), "lane_s": clean(r.lane_duration, 2),
                             "stop_s": clean(getattr(r, "stop_duration", None), 2)})
    stints = (laps.dropna(subset=["stint"]).groupby(["driver", "stint"])
              .agg(compound=("compound_code", "first"), lap_start=("lap_number", "min"),
                   lap_end=("lap_number", "max"), tyre_age_start=("tyre_age", "first")).reset_index())
    stint_rows = [{"drv": r.driver, "stint": int(r.stint), "compound": r.compound, "lap_start": int(r.lap_start),
                   "lap_end": int(r.lap_end), "tyre_age_start": clean(r.tyre_age_start)} for r in stints.itertuples()]
    grid_pos = {r.driver: clean(r.grid_position) for r in laps.drop_duplicates("driver").itertuples()}

    def dump(path, fr):
        payload = {"meta": {**replay_meta, "grid": grid_pos}, "track_outline": outline, "frames": fr,
                   "messages": [m for m in messages if m["t"] < len(fr)],
                   "laps": lap_rows, "stints": stint_rows,
                   "pit_stops": [p for p in pit_rows if p["tick"] is not None and p["tick"] < len(fr)]}
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        return path.stat().st_size / 1e6

    full_mb = dump(out / "replay.json", frames)
    sample = [f for f in frames if f["lap"] <= config.SAMPLE_LAPS]
    sample_mb = dump(out / "replay_sample.json", sample)

    print(f"Saved to {out}  (ETL engine: {engine})")
    print(f"  laps_processed : {len(laps):,} rows   laps_clean: {len(clean_laps):,} rows")
    print(f"  frames         : {len(frames):,} ticks x {len(per_drv := replay_meta['drivers'])} cars "
          f"(every {tick}s = {len(frames) * tick / 60:.0f} min of race)")
    print(f"  replay.json    : {full_mb:.1f} MB")
    print(f"  replay_sample  : {sample_mb:.1f} MB ({len(sample)} ticks, laps 1-{config.SAMPLE_LAPS})")
    print(f"  track outline  : {len(outline)} points (fastest lap: {replay_meta['fastest_lap']})")
    print(f"  track status   : {status_tl.assign(t=(status_tl.t - t0).round()).values.tolist()}")
    print(f"  messages       : {len(messages)} race control messages")
    print(f"  final order    : {' '.join(per_drv)}")


if __name__ == "__main__":
    main()
