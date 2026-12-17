"""
Build the static website for GitHub Pages: the dashboard plus only the JSON the browser reads.

The pipeline (OpenF1 fetch, Spark ETL, analytics, model training) runs on a laptop; this script copies its
finished output into site/, so the dashboard opens from one link without Python, Java or the pipeline.
This is the serving layer, separate from the processing layer.

  site/
    index.html                 redirects to dashboard/
    .nojekyll                  serve files as they are (no Jekyll processing)
    dashboard/                 index.html, model.html, CSS, JS (preview.html left out)
    data/processed/
      races.json               only races that are ready
      models/*.json            model evaluations
      <race>/replay.json
      <race>/analytics/*.json  degradation, pit analysis, lap and pit predictions

Raw data, Parquet, the API cache, CSV and PNG files stay behind: the browser never reads them.

Run: python publish/build_site.py        then see README ("Dashboard online") to publish site/.
"""
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

SITE = config.ROOT / "site"
DASH_FILES = ["index.html", "model.html", "dashboard.css", "dashboard.js", "model.css", "model.js",
              "tokens.css", "base.css"]
ANALYTICS = ["degradation.json", "pit_analysis.json", "lap_predictions.json", "pit_predictions.json"]
GITHUB_LIMIT = 100 * 1024 * 1024   # GitHub refuses files over 100 MB

REDIRECT = """<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8">
<title>F1 Pit-Wall Replay, Kelompok 12</title>
<meta http-equiv="refresh" content="0; url=dashboard/">
<link rel="canonical" href="dashboard/">
</head><body><p><a href="dashboard/">Buka dashboard Pit-Wall Replay</a></p></body></html>
"""


def copy(src: Path, dst: Path) -> int:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    return dst.stat().st_size


def main() -> None:
    proc = config.PROCESSED_DIR
    index_path = proc / "races.json"
    if not index_path.exists():
        sys.exit("data/processed/races.json not found: run run_season.py first.")

    # start clean but keep site/.git, so publishing stays one force-pushed commit
    if SITE.exists():
        for p in SITE.iterdir():
            if p.name != ".git":
                shutil.rmtree(p) if p.is_dir() else p.unlink()
    SITE.mkdir(exist_ok=True)

    total = 0
    for name in DASH_FILES:
        total += copy(config.ROOT / "dashboard" / name, SITE / "dashboard" / name)

    index = json.loads(index_path.read_text(encoding="utf-8"))
    ready = [r for r in index["races"] if r.get("ready") and (proc / r["slug"] / "replay.json").exists()]
    index["races"] = ready
    out_proc = SITE / "data" / "processed"
    out_proc.mkdir(parents=True, exist_ok=True)
    (out_proc / "races.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")

    for f in sorted((proc / "models").glob("*.json")):
        total += copy(f, out_proc / "models" / f.name)

    largest = (0, "")
    missing = []
    for r in ready:
        slug = r["slug"]
        size = copy(proc / slug / "replay.json", out_proc / slug / "replay.json")
        total += size
        largest = max(largest, (size, slug))
        for name in ANALYTICS:
            src = proc / slug / "analytics" / name
            if src.exists():
                total += copy(src, out_proc / slug / "analytics" / name)
            else:
                missing.append(f"{slug}/{name}")

    (SITE / "index.html").write_text(REDIRECT, encoding="utf-8")
    (SITE / ".nojekyll").write_text("", encoding="utf-8")

    print(f"Built {SITE}")
    print(f"  {len(ready)} races, {total / 1e6:.0f} MB in total; largest replay {largest[1]} ({largest[0] / 1e6:.1f} MB)")
    if largest[0] > GITHUB_LIMIT:
        sys.exit(f"  {largest[1]}/replay.json is over GitHub's 100 MB file limit")
    if missing:
        print(f"  missing (panels fall back gracefully): {', '.join(missing)}")
    print("  check locally:  python -m http.server 8770 --directory site   ->  http://localhost:8770/")


if __name__ == "__main__":
    main()
