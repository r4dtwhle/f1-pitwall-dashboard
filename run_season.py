"""Run the whole pipeline for every race of a season and write the race list for the dashboard.

For each Race session of the year (OpenF1), in calendar order:
  1. ingestion/fetch_race.py         (skipped when data/raw/<race>/ is complete)
  2. etl/build_frames.py             (or etl/build_frames_spark.py with --engine spark)
  3. analytics/tyre_degradation.py   (optional panels; a failure here does not drop the race)
  4. analytics/pit_stops.py
Then writes data/processed/races.json, which fills the race dropdown of the dashboard.

Every step runs as its own process with PITWALL_RACE / PITWALL_YEAR set, so the per-race scripts
stay unchanged. Output of each race goes to data/logs/<race>.log. OpenF1 responses are cached,
so an interrupted run continues where it stopped.

Run from the project root:
  python run_season.py                       # all 2024 races
  python run_season.py --only Monaco,Monza   # a few races (OpenF1 location names)
  python run_season.py --list                # only rebuild races.json from what is on disk
"""
import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import config
from ingestion.fetch_race import get

ROOT = Path(__file__).resolve().parent
LOGS = ROOT / "data" / "logs"


def run(step: list, env: dict, log) -> bool:
    log.write(f"\n$ {' '.join(step)}\n"); log.flush()
    res = subprocess.run([sys.executable, *step], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
    return res.returncode == 0


def raw_complete(slug: str) -> bool:
    meta = config.RAW_DIR / slug / "meta.json"
    return meta.exists() and "round" in json.loads(meta.read_text(encoding="utf-8")) \
        and (config.RAW_DIR / slug / "location.parquet").exists()


def write_index(year: int, sessions: list) -> list:
    names = {m["meeting_key"]: m["meeting_name"] for m in get("meetings", year=year)}
    races = []
    for rnd, s in enumerate(sessions, 1):
        slug = config.slug_for(year, s["location"])
        proc = config.PROCESSED_DIR / slug
        meta_path = config.RAW_DIR / slug / "meta.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
        races.append({
            "round": rnd, "slug": slug, "name": names.get(s["meeting_key"]) or meta.get("event", f"{s['location']} Grand Prix"),
            "location": s["location"], "country": s.get("country_name"), "date": s["date_start"][:10],
            "ready": (proc / "replay.json").exists(),
            "analytics": (proc / "analytics" / "pit_analysis.json").exists(),
        })
    index = {"year": year, "default": config.slug_for(year, config.HERO_RACE), "races": races}
    (config.PROCESSED_DIR / "races.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    return races


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--year", type=int, default=config.RACE_YEAR)
    ap.add_argument("--only", help="comma-separated OpenF1 locations, e.g. Monaco,Monza")
    ap.add_argument("--engine", choices=["pandas", "spark"], default="pandas")
    ap.add_argument("--force", action="store_true", help="rebuild races that already have a replay")
    ap.add_argument("--list", action="store_true", help="only rewrite data/processed/races.json")
    args = ap.parse_args()

    sessions = sorted(get("sessions", year=args.year, session_name="Race"), key=lambda x: x["date_start"])
    config.PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    if args.list:
        races = write_index(args.year, sessions)
        print(f"races.json: {sum(r['ready'] for r in races)}/{len(races)} races ready")
        return
    only = {x.strip().lower() for x in args.only.split(",")} if args.only else None
    LOGS.mkdir(parents=True, exist_ok=True)
    etl = "etl/build_frames_spark.py" if args.engine == "spark" else "etl/build_frames.py"
    summary = []
    for rnd, s in enumerate(sessions, 1):
        loc = s["location"]
        if only and loc.lower() not in only:
            continue
        slug = config.slug_for(args.year, loc)
        env = {**os.environ, "PITWALL_RACE": loc, "PITWALL_YEAR": str(args.year), "PYTHONIOENCODING": "utf-8"}
        t0 = time.perf_counter()
        status = []
        with open(LOGS / f"{slug}.log", "a", encoding="utf-8") as log:
            ok = raw_complete(slug) or run(["ingestion/fetch_race.py"], env, log)
            status.append("raw" if ok else "raw FAILED")
            if ok and (args.force or not (config.PROCESSED_DIR / slug / "replay.json").exists()):
                ok = run([etl], env, log)
                status.append("etl" if ok else "etl FAILED")
                if ok:
                    for script in ["analytics/tyre_degradation.py", "analytics/pit_stops.py"]:
                        if not run([script], env, log):
                            status.append(f"{Path(script).stem} failed")
            elif ok:
                status.append("replay exists")
        line = f"R{rnd:02d} {loc:<18} {', '.join(status):<45} {time.perf_counter() - t0:6.0f} s"
        print(line, flush=True)
        summary.append(line)
        write_index(args.year, sessions)   # keep the dropdown current while the season builds

    races = write_index(args.year, sessions)
    print(f"\nraces.json: {sum(r['ready'] for r in races)}/{len(races)} races ready. Logs in {LOGS}")


if __name__ == "__main__":
    main()
