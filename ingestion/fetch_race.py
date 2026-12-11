"""[A] AKUISISI — pull one race from the OpenF1 API and store raw extracts as Parquet.

Why OpenF1 and not FastF1: since FastF1 3.10 the official live-timing feed it reads requires
an F1TV subscription sign-in. OpenF1 serves the same historical timing data (2023+) for free,
without an API key.

Saves to data/raw/<race>/  (all times converted to `t` = seconds since session start):
  drivers.parquet       acronym, team, team colour
  laps.parquet          per driver per lap: start, duration, sectors, speed trap, pit-out flag
  stints.parquet        compound and tyre age per stint
  pit.parquet           pit stops (pit-lane duration)
  position.parquet      position changes (timestamped)
  intervals.parquet     gap to leader / interval (~every 4 s)
  weather.parquet       air/track temp, humidity, pressure, wind, rain (~1/min)
  race_control.parquet  flags, SC/VSC, penalties
  location.parquet      car X/Y/Z (~3.7 Hz) for every driver
  meta.json             session key, race name, start time, total laps

Run from the project root:  python ingestion/fetch_race.py
(set PITWALL_RACE="Monaco" for another race, or use run_season.py for a whole season)
Raw JSON responses are cached in data/cache/openf1/, so a re-run does not hit the API again.
"""
import hashlib
import os
import json
import sys
import time
from pathlib import Path
from urllib.parse import urlencode

import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

BASE = "https://api.openf1.org/v1"
CACHE = config.CACHE_DIR / "openf1"
HTTP = requests.Session()
HTTP.headers["User-Agent"] = "pitwall-replay-student-project"


def get(endpoint: str, **params) -> list:
    """GET an OpenF1 endpoint with on-disk caching and polite retry on rate limits."""
    # OpenF1 filters like date>... are passed as "date>": value
    query = urlencode(params, safe=":+<>")
    url = f"{BASE}/{endpoint}?{query}"
    key = hashlib.sha1(url.encode()).hexdigest()[:16]
    cached = CACHE / f"{endpoint}_{key}.json"
    if cached.exists():
        return json.loads(cached.read_text(encoding="utf-8"))
    for attempt in range(8):
        try:
            resp = HTTP.get(url, timeout=120)
        except requests.RequestException as err:   # dropped connection, DNS hiccup, timeout
            wait = min(60, 2 ** attempt * 2)
            print(f"    network error ({type(err).__name__}), retrying in {wait}s ...")
            time.sleep(wait)
            continue
        if resp.status_code == 429 or resp.status_code >= 500:
            wait = 2 ** attempt
            print(f"    {resp.status_code} from OpenF1, retrying in {wait}s ...")
            time.sleep(wait)
            continue
        # OpenF1 answers 404 "No results found" for a filter that matches nothing
        data = [] if resp.status_code == 404 else (resp.raise_for_status() or resp.json())
        CACHE.mkdir(parents=True, exist_ok=True)
        cached.write_text(json.dumps(data), encoding="utf-8")
        time.sleep(0.4)  # stay well under the public rate limit
        return data
    raise RuntimeError(f"OpenF1 kept failing for {url}")


def to_t(df: pd.DataFrame, start: pd.Timestamp, col: str = "date", out: str = "t") -> pd.DataFrame:
    """Add `t` = seconds since session start from an ISO timestamp column."""
    if col in df.columns:
        df[out] = (pd.to_datetime(df[col], utc=True, format="ISO8601") - start).dt.total_seconds()
    return df


def main() -> None:
    out = config.raw_dir()
    out.mkdir(parents=True, exist_ok=True)

    sessions = get("sessions", year=config.RACE_YEAR, location=config.RACE_NAME, session_name="Race")
    if not sessions:
        sys.exit(f"No OpenF1 race session found for {config.RACE_YEAR} {config.RACE_NAME}.")
    s = sessions[0]
    sk = s["session_key"]
    start = pd.to_datetime(s["date_start"], utc=True)
    end = pd.to_datetime(s["date_end"], utc=True)
    print(f"Session {sk}: {s['location']} {s['year']} Race  ({s['date_start']} -> {s['date_end']})")

    tables = {}
    for name in ["drivers", "laps", "stints", "pit", "position", "intervals", "weather", "race_control"]:
        print(f"  fetching {name} ...")
        tables[name] = pd.DataFrame(get(name, session_key=sk))

    to_t(tables["laps"], start, "date_start", "t_start")
    for name in ["pit", "position", "intervals", "weather", "race_control"]:
        to_t(tables[name], start)

    # ---- location (X/Y), per driver in 60-minute windows (±13k samples, ±2 MB per response) ----
    # Mexico City 2024 was fetched with 20-minute windows; its cache keeps those responses.
    loc_frames = []
    window = pd.Timedelta(minutes=int(os.environ.get("PITWALL_LOC_WINDOW_MIN", 60)))
    drivers = tables["drivers"]["driver_number"].tolist()
    for i, num in enumerate(drivers, 1):
        print(f"  fetching location {i}/{len(drivers)} (car {num}) ...")
        w0 = start - pd.Timedelta(minutes=5)
        while w0 < end + pd.Timedelta(minutes=30):
            w1 = w0 + window
            rows = get("location", session_key=sk, driver_number=num,
                       **{"date>": w0.strftime("%Y-%m-%dT%H:%M:%S"), "date<": w1.strftime("%Y-%m-%dT%H:%M:%S")})
            if rows:
                loc_frames.append(pd.DataFrame(rows))
            w0 = w1
    location = pd.concat(loc_frames, ignore_index=True)
    to_t(location, start)
    location = location[["driver_number", "t", "x", "y", "z"]].sort_values(["driver_number", "t"])
    tables["location"] = location

    # gap/interval mix seconds with text like "+1 LAP": keep a numeric column and the raw text
    iv = tables["intervals"]
    for col in ["gap_to_leader", "interval"]:
        if col in iv:
            raw = iv[col]
            iv[f"{col}_text"] = raw.where(raw.isna(), raw.astype(str))
            iv[col] = pd.to_numeric(raw, errors="coerce")
            iv[f"{col}_laps_down"] = raw.astype(str).str.extract(r"\+(\d+) LAP")[0].astype(float)

    for name, df in tables.items():
        for col in df.columns:  # any other mixed-type column -> string, so Parquet accepts it
            if df[col].dtype == object and df[col].map(type).nunique() > 1:
                df[col] = df[col].where(df[col].isna(), df[col].astype(str))
        df.to_parquet(out / f"{name}.parquet", index=False)

    laps = tables["laps"]
    # official event name and round number (order of the season's race sessions)
    meeting = next(iter(get("meetings", meeting_key=s["meeting_key"])), {})
    season = sorted(get("sessions", year=s["year"], session_name="Race"), key=lambda x: x["date_start"])
    rnd = next((k for k, x in enumerate(season, 1) if x["session_key"] == sk), None)
    meta = {
        "session_key": sk,
        "year": s["year"],
        "round": rnd,
        "event": meeting.get("meeting_name") or f"{s['location']} Grand Prix",
        "location": s["location"],
        "country": s.get("country_name"),
        "circuit": s.get("circuit_short_name"),
        "date_start": s["date_start"],
        "total_laps": int(laps["lap_number"].max()),
        "source": "OpenF1 API (historical, free tier)",
    }
    (out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    # ---- quick report ------------------------------------------------------
    st = tables["stints"]
    stops = st.groupby("driver_number")["stint_number"].max() - 1
    print(f"\nSaved raw extracts to {out}")
    for name, df in tables.items():
        print(f"  {name:<13}: {len(df):>9,} rows")
    print(f"  total laps   : {meta['total_laps']}")
    print("\nStrategy check (is this race interesting enough?):")
    print(f"  compounds used  : {sorted(st['compound'].dropna().unique())}")
    print(f"  stops per driver: {stops.value_counts().sort_index().to_dict()}  (n_stops: n_drivers)")


if __name__ == "__main__":
    main()
