"""
Stage 2 prediction: will this car pit within the next 3 laps?

The pit wall asks this about every car at the end of every lap: its own car (is the window open?) and the
rivals (who is about to stop, so we can cover the undercut?).

How it works
  - one row per (race, driver, lap L) the car completed on track; label = the car enters the pit lane on
    lap L+1, L+2 or L+3
  - features are known at the end of lap L only: tyre (compound, age, stint, stops made, dry compounds used
    so far for the two-compound rule), pace (last lap vs pace, 5-lap trend), race (laps left, Safety Car now,
    laps since one), traffic (gap ahead and behind, gap behind minus this circuit's pit loss = a free stop),
    and what rivals just did (cars that pitted in the last two laps, the car ahead pitting)
  - model: Spark MLlib GBTClassifier; 4-fold cross-validation grouped by race, so every race is scored by a
    model that never saw it
  - baseline: the pit rate for this compound and tyre age (3-lap buckets) measured in the training races,
    which is what a strategist reads off a stint-length table

Inputs : data/processed/<slug>/laps_processed.parquet, analytics/pit_analysis.json, data/raw/<slug>/weather.parquet
Outputs: data/processed/<slug>/analytics/pit_predictions.json   per-car pit probability for the replay
         data/processed/models/pit_window_model.json            evaluation for dashboard/model.html

Run: python ml/pit_window_model.py      (needs Java 17+, like the Spark ETL)
"""
import json
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402
from ml.lap_time_model import races, to_spark  # noqa: E402

from pyspark.ml import Pipeline  # noqa: E402
from pyspark.ml.classification import GBTClassifier  # noqa: E402
from pyspark.ml.feature import OneHotEncoder, StringIndexer, VectorAssembler  # noqa: E402
from pyspark.ml.functions import vector_to_array  # noqa: E402
from pyspark.sql import SparkSession  # noqa: E402

FOLDS = 4
HORIZON = 3   # laps ahead
DRY = ("SOFT", "MEDIUM", "HARD")
NUM_FEATURES = ["tyre_age", "stint_lap", "stint", "dry_used", "laps_left", "lap_frac", "last_pct", "trend_pct",
                "neutral_now", "laps_since_neutral", "position", "gap_ahead", "gap_behind", "free_stop",
                "pitted_last2", "ahead_pitted", "rain", "is_wet"]
CAT_FEATURES = ["compound"]
LABELS = {
    "tyre_age": "Umur ban", "stint_lap": "Lap ke- dalam stint", "stint": "Stint ke-", "dry_used": "Jenis ban kering terpakai",
    "laps_left": "Sisa lap", "lap_frac": "Progres race", "last_pct": "Lap terakhir vs pace", "trend_pct": "Tren pace 5 lap",
    "neutral_now": "SC/VSC sekarang", "laps_since_neutral": "Lap sejak SC/VSC", "position": "Posisi",
    "gap_ahead": "Jarak ke mobil depan", "gap_behind": "Jarak ke mobil belakang", "free_stop": "Jarak belakang − rugi pit",
    "pitted_last2": "Mobil lain pit 2 lap terakhir", "ahead_pitted": "Mobil depan baru pit", "rain": "Hujan",
    "is_wet": "Ban basah", "compound": "Jenis ban",
}


def race_rows(race: dict) -> pd.DataFrame:
    slug = race["slug"]
    proc = config.PROCESSED_DIR / slug
    laps = pd.read_parquet(proc / "laps_processed.parquet").sort_values(["driver", "lap_number"])
    weather = pd.read_parquet(config.RAW_DIR / slug / "weather.parquet").sort_values("t")
    try:
        loss = json.loads((proc / "analytics" / "pit_analysis.json").read_text(encoding="utf-8"))["summary"]["median_pit_loss_s"]
    except (OSError, KeyError, ValueError):
        loss = None
    loss = float(loss) if loss else 22.0
    total = int(laps.loc[laps["lap_duration"].notna(), "lap_number"].max())

    laps["clean"] = (laps["is_green"] & ~laps["is_pit_lap"] & ~laps["is_pit_out_lap"]
                     & (laps["lap_number"] > 1) & laps["lap_duration"].notna())
    laps["neutral"] = laps["is_sc"] | laps["is_vsc"] | laps["is_red"]

    by_lap = laps.dropna(subset=["position"]).sort_values(["lap_number", "position"]).copy()
    g = by_lap.groupby("lap_number")["gap_to_leader"]
    by_lap["gap_ahead"] = g.diff()
    by_lap["gap_behind"] = -g.diff(-1)
    by_lap["drv_ahead"] = by_lap.groupby("lap_number")["driver"].shift(1)
    laps = laps.merge(by_lap[["driver", "lap_number", "gap_ahead", "gap_behind", "drv_ahead"]],
                      on=["driver", "lap_number"], how="left")
    pit_laps = laps[laps["is_pit_in_lap"]].groupby("lap_number")["driver"].apply(set).to_dict()
    pits_of = laps[laps["is_pit_in_lap"]].groupby("driver")["lap_number"].apply(list).to_dict()

    w_t = weather["t"].to_numpy()
    rows = []
    for drv, d in laps.groupby("driver"):
        d = d.sort_values("lap_number").reset_index(drop=True)
        my_pits = set(pits_of.get(drv, []))
        last_neutral, used = 0, set()
        for i in range(len(d)):
            cur = d.iloc[i]
            lap = int(cur["lap_number"])
            if cur["neutral"]:
                last_neutral = lap
            if cur["compound"] in DRY:
                used.add(cur["compound"])
            # the car must be on track at the end of lap L (not on its in-lap) and the race not over
            if cur["is_pit_in_lap"] or pd.isna(cur["t_end"]) or lap >= total:
                continue
            if i + 1 >= len(d):   # retired after this lap: its future is unknown, not "no stop"
                continue
            stint_laps = d[(d["stint"] == cur["stint"]) & (d.index <= i)]
            clean = stint_laps[stint_laps["clean"]]
            ref = float(clean["lap_duration"].tail(3).median()) if len(clean) else np.nan
            tail = clean.tail(5)
            trend = float(np.polyfit(tail["lap_number"], tail["lap_duration"], 1)[0]) if len(tail) >= 3 else 0.0
            others_pitted = (pit_laps.get(lap, set()) | pit_laps.get(lap - 1, set())) - {drv}
            wi = max(0, np.searchsorted(w_t, cur["t_end"], side="right") - 1)
            comp = str(cur["compound"] or "UNKNOWN")
            gap_behind = float(cur["gap_behind"]) if pd.notna(cur["gap_behind"]) else 60.0
            label = any(lap < p <= lap + HORIZON for p in my_pits)
            rows.append({
                "slug": slug, "round": race["round"], "driver": drv, "lap": lap, "label": float(label),
                "next_pit": min((p for p in my_pits if p > lap), default=None),
                "compound": comp,
                "tyre_age": float(cur["tyre_age"]) if pd.notna(cur["tyre_age"]) else 0.0,
                "stint_lap": float(lap - stint_laps["lap_number"].min() + 1),
                "stint": float(cur["stint"]) if pd.notna(cur["stint"]) else 1.0,
                "dry_used": float(len(used)),
                "laps_left": float(total - lap), "lap_frac": lap / total,
                "last_pct": (float(cur["lap_duration"]) / ref - 1) * 100 if cur["clean"] and ref == ref else 0.0,
                "trend_pct": trend / ref * 100 if ref == ref else 0.0,
                "neutral_now": float(cur["neutral"]),
                "laps_since_neutral": float(lap - last_neutral) if last_neutral else 99.0,
                "position": float(cur["position"]) if pd.notna(cur["position"]) else 20.0,
                "gap_ahead": min(float(cur["gap_ahead"]), 60.0) if pd.notna(cur["gap_ahead"]) else 60.0,
                "gap_behind": min(gap_behind, 60.0),
                "free_stop": float(np.clip(gap_behind - loss, -30, 30)),
                "pitted_last2": float(len(others_pitted)),
                "ahead_pitted": float(cur["drv_ahead"] in others_pitted) if pd.notna(cur["drv_ahead"]) else 0.0,
                "rain": float(weather["rainfall"].iloc[wi] or 0),
                "is_wet": float(comp in ("INTERMEDIATE", "WET")),
            })
    return pd.DataFrame(rows)


def pipeline() -> Pipeline:
    return Pipeline(stages=[
        StringIndexer(inputCol="compound", outputCol="compound_ix", handleInvalid="keep"),
        OneHotEncoder(inputCols=["compound_ix"], outputCols=["compound_oh"]),
        VectorAssembler(inputCols=NUM_FEATURES + ["compound_oh"], outputCol="features", handleInvalid="keep"),
        GBTClassifier(featuresCol="features", labelCol="label", maxIter=40, maxDepth=4, stepSize=0.1,
                      minInstancesPerNode=30, subsamplingRate=0.8, seed=12),
    ])


def auc(y, p) -> float:
    """ROC AUC by ranks (ties averaged)."""
    y, p = np.asarray(y), np.asarray(p)
    pos, neg = y.sum(), len(y) - y.sum()
    if pos == 0 or neg == 0:
        return float("nan")
    ranks = pd.Series(p).rank().to_numpy()
    return float((ranks[y == 1].sum() - pos * (pos + 1) / 2) / (pos * neg))


def avg_precision(y, p) -> float:
    order = np.argsort(-np.asarray(p), kind="stable")
    y = np.asarray(y)[order]
    hits = np.cumsum(y)
    prec = hits / np.arange(1, len(y) + 1)
    return float((prec * y).sum() / max(1, y.sum()))


def hazard_baseline(train: pd.DataFrame, test: pd.DataFrame) -> np.ndarray:
    """Pit rate by compound and 3-lap tyre-age bucket in the training races."""
    key = lambda df: df["compound"] + ":" + (df["tyre_age"] // 3).astype(int).astype(str)  # noqa: E731
    rate = train.groupby(key(train))["label"].mean()
    comp_rate = train.groupby("compound")["label"].mean()
    out = key(test).map(rate)
    return out.fillna(test["compound"].map(comp_rate)).fillna(train["label"].mean()).to_numpy()


def scores(y, p) -> dict:
    return {"auc": round(auc(y, p), 3), "ap": round(avg_precision(y, p), 3), "brier": round(float(np.mean((p - y) ** 2)), 4)}


def main() -> None:
    t_run = time.time()
    rs = races()
    print(f"Building features for {len(rs)} races ...")
    feats = pd.concat([race_rows(r) for r in rs], ignore_index=True)
    feats["fold"] = feats["round"] % FOLDS
    print(f"  {len(feats):,} car-laps, {int(feats['label'].sum()):,} with a stop in the next {HORIZON} laps "
          f"({feats['label'].mean():.1%})")

    spark = (SparkSession.builder.master("local[*]").appName("pitwall-pit-model")
             .config("spark.ui.enabled", "false").config("spark.sql.shuffle.partitions", "8")
             .config("spark.driver.memory", "2g").config("spark.ui.showConsoleProgress", "false")
             .config("spark.sql.execution.arrow.pyspark.enabled", "true")
             .config("spark.sql.execution.arrow.pyspark.fallback.enabled", "false").getOrCreate())
    spark.sparkContext.setLogLevel("ERROR")
    cols = ["slug", "driver", "lap", "label", "compound"] + NUM_FEATURES

    parts = []
    for f in range(FOLDS):
        t = time.time()
        train, test = feats[feats["fold"] != f], feats[feats["fold"] == f]
        model = pipeline().fit(to_spark(spark, train[cols]))
        out = (model.transform(to_spark(spark, test[cols]))
               .select("slug", "driver", "lap", vector_to_array("probability")[1].alias("prob")).toPandas())
        out["lap"] = out["lap"].astype(int)
        out = out.merge(test[["slug", "driver", "lap"]].assign(base=hazard_baseline(train, test)),
                        on=["slug", "driver", "lap"])
        parts.append(out)
        print(f"  fold {f}: trained on {len(train):,} car-laps, scored {test['slug'].nunique()} races  ({time.time() - t:.0f} s)")
    feats = feats.merge(pd.concat(parts), on=["slug", "driver", "lap"], how="left")

    final = pipeline().fit(to_spark(spark, feats[cols]))
    labels_ix = final.stages[0].labels
    names = NUM_FEATURES + [f"compound={c}" for c in labels_ix[:-1]]
    importance = {}
    for n, v in zip(names, final.stages[-1].featureImportances.toArray()):
        key = "compound" if n.startswith("compound=") else n
        importance[key] = importance.get(key, 0.0) + float(v)
    spark.stop()

    y, p, b = feats["label"].to_numpy(), feats["prob"].to_numpy(), feats["base"].to_numpy()
    index = {r["slug"]: r for r in rs}

    # every real stop: did the model raise the flag (>= 50%) in the 3 laps before it?
    stops = feats.dropna(subset=["next_pit"])
    stops = stops[stops["next_pit"] - stops["lap"] <= HORIZON]
    per_stop = stops.groupby(["slug", "driver", "next_pit"]).agg(model=("prob", "max"), base=("base", "max"),
                                                                 neutral=("neutral_now", "max"))
    caught = {"model": round(float((per_stop["model"] >= 0.5).mean()), 3),
              "baseline": round(float((per_stop["base"] >= 0.5).mean()), 3), "stops": int(len(per_stop))}
    flagged = p >= 0.5
    thresholds = []
    for th in (0.3, 0.5, 0.7):
        fl = p >= th
        thresholds.append({"threshold": th, "flagged_laps": int(fl.sum()),
                           "precision": round(float(y[fl].mean()), 3) if fl.any() else None,
                           "stops_caught": round(float((per_stop["model"] >= th).mean()), 3)})

    bins = np.linspace(0, 1, 11)
    calib = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        m = (p >= lo) & (p < hi if hi < 1 else p <= hi)
        if m.sum() >= 20:
            calib.append({"lo": round(lo, 1), "hi": round(hi, 1), "n": int(m.sum()),
                          "predicted": round(float(p[m].mean()), 3), "observed": round(float(y[m].mean()), 3)})

    per_race = []
    for s, g in feats.groupby("slug"):
        per_race.append({"round": int(index[s]["round"]), "slug": s, "name": index[s]["name"], "n": int(len(g)),
                         "stops": int(per_stop.loc[s].shape[0]) if s in per_stop.index.get_level_values(0) else 0,
                         "model": round(auc(g["label"], g["prob"]), 3), "baseline": round(auc(g["label"], g["base"]), 3)})
    per_race.sort(key=lambda r: r["round"])

    out_dir = config.PROCESSED_DIR / "models"
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {
        "model": "Spark MLlib GBTClassifier (40 pohon, kedalaman 4)",
        "target": f"mobil masuk pit dalam {HORIZON} lap berikutnya",
        "validation": f"{FOLDS}-fold cross-validation dikelompokkan per race (race uji tidak pernah dilihat model)",
        "baseline": "peluang pit menurut jenis ban dan umur ban (per 3 lap) dari race latih, seperti tabel panjang stint",
        "horizon": HORIZON, "season": config.RACE_YEAR, "races": len(rs), "rows": int(len(feats)),
        "positive_rate": round(float(y.mean()), 4),
        "overall": {"model": scores(y, p), "baseline": scores(y, b)},
        "caught": caught, "precision_at_50": round(float(y[flagged].mean()), 3) if flagged.any() else None,
        "thresholds": thresholds, "calibration": calib, "per_race": per_race,
        "importance": sorted(({"feature": k, "label": LABELS.get(k, k), "value": round(v, 4)}
                              for k, v in importance.items()), key=lambda r: -r["value"]),
    }
    (out_dir / "pit_window_model.json").write_text(json.dumps(report, indent=1, allow_nan=False), encoding="utf-8")

    for slug, g in feats.groupby("slug"):
        cars = {drv: [[int(r.lap), round(float(r.prob), 3), round(float(r.base), 3)] for r in d.sort_values("lap").itertuples()]
                for drv, d in g.groupby("driver")}
        laps = pd.read_parquet(config.PROCESSED_DIR / slug / "laps_processed.parquet")
        pits = laps[laps["is_pit_in_lap"]].groupby("driver")["lap_number"].apply(lambda s: sorted(int(v) for v in s)).to_dict()
        payload = {"horizon": HORIZON, "fields": ["lap", "prob", "baseline"],
                   "race_auc": next((r["model"] for r in per_race if r["slug"] == slug), None), "cars": cars, "pits": pits}
        (config.PROCESSED_DIR / slug / "analytics" / "pit_predictions.json").write_text(
            json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")

    o = report["overall"]
    print(f"\nSaved {out_dir / 'pit_window_model.json'} and pit_predictions.json for {feats['slug'].nunique()} races")
    print(f"AUC model {o['model']['auc']} vs baseline {o['baseline']['auc']} | average precision "
          f"{o['model']['ap']} vs {o['baseline']['ap']} (base rate {report['positive_rate']:.1%})")
    print(f"Stops flagged >= 50% in the {HORIZON} laps before: model {caught['model']:.0%}, "
          f"baseline {caught['baseline']:.0%} of {caught['stops']} stops; precision at 50%: {report['precision_at_50']}")
    print("Top features:", ", ".join(f"{r['feature']} {r['value']:.2f}" for r in report["importance"][:6]))
    print(f"Done in {time.time() - t_run:.0f} s")


if __name__ == "__main__":
    main()
