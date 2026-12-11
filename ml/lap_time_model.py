"""
Stage 1 prediction: the next lap time of every car, trained on the whole 2024 season.

Question the pit wall asks at the end of each lap: "how fast will this car go next lap, and how much
will it slow down over the next five on these tyres?"

How it works
  - one row per (race, driver, lap L) where lap L+1 is a clean green-flag lap in the same stint
  - target: % change of lap L+1 against the car's last clean lap (its current pace if lap L was not clean),
    so Monaco (75 s) and Spa (105 s) share one model; the model learns the correction to "same as last lap"
  - no absolute features that name the race (air/track temperature, lap time level): with them the trees
    memorised each circuit and lost to the baselines on races they had not seen
  - features are known at the end of lap L only (tyre, stint, fuel proxy, last-lap delta, pace trend,
    traffic, weather, laps since a neutralisation); nothing from the future
  - model: Spark MLlib gradient-boosted trees with absolute loss (robust to traffic and mistake laps); evaluated with 4-fold cross-validation grouped by race,
    so every race is predicted by a model that never saw it
  - compared against two baselines: "same as last lap" and "same as current pace"

Inputs : data/processed/<slug>/laps_processed.parquet  (+ data/raw/<slug>/weather.parquet)
Outputs: data/processed/<slug>/analytics/lap_predictions.json   per-car predictions for the replay
         data/processed/models/lap_time_model.json              evaluation for dashboard/model.html

Run: python ml/lap_time_model.py      (needs Java 17+, like the Spark ETL)
"""
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402

os.environ.setdefault("PYSPARK_PYTHON", sys.executable)
from pyspark.ml import Pipeline  # noqa: E402
from pyspark.ml.feature import OneHotEncoder, StringIndexer, VectorAssembler  # noqa: E402
from pyspark.ml.regression import GBTRegressor  # noqa: E402
from pyspark.sql import SparkSession  # noqa: E402

FOLDS = 4
HORIZON = 5            # laps ahead for the tyre outlook
REF_LAPS = 3           # clean laps that define the car's current pace
NUM_FEATURES = ["tyre_age_next", "stint_lap_next", "lap_frac_next", "laps_left", "last_pct", "trend_pct",
                "gap_ahead", "rain", "laps_since_neutral", "is_wet"]
CAT_FEATURES = ["compound"]
LABELS = {  # Indonesian labels for the model page
    "tyre_age_next": "Umur ban", "stint_lap_next": "Lap ke- dalam stint", "lap_frac_next": "Progres race",
    "laps_left": "Sisa lap", "last_pct": "Lap terakhir vs pace", "trend_pct": "Tren pace 5 lap",
    "position": "Posisi", "gap_ahead": "Jarak ke mobil depan", "track_temp": "Suhu lintasan",
    "air_temp": "Suhu udara", "rain": "Hujan", "laps_since_neutral": "Lap sejak SC/VSC", "is_wet": "Ban basah",
    "compound": "Jenis ban",
}


def races() -> list[dict]:
    index = json.loads((config.PROCESSED_DIR / "races.json").read_text(encoding="utf-8"))
    return [r for r in index["races"] if r["ready"]]


def race_features(race: dict) -> pd.DataFrame:
    """One row per car and lap L whose next lap can be predicted, features known at the end of lap L."""
    slug = race["slug"]
    laps = pd.read_parquet(config.PROCESSED_DIR / slug / "laps_processed.parquet")
    weather = pd.read_parquet(config.RAW_DIR / slug / "weather.parquet").sort_values("t")
    total = int(laps.loc[laps["lap_duration"].notna(), "lap_number"].max())

    laps = laps.sort_values(["driver", "lap_number"]).copy()
    laps["clean"] = (laps["is_green"] & ~laps["is_pit_lap"] & ~laps["is_pit_out_lap"]
                     & (laps["lap_number"] > 1) & laps["lap_duration"].notna())
    laps["neutral"] = laps["is_sc"] | laps["is_vsc"] | laps["is_red"]

    # gap to the car one place ahead on the same lap
    by_lap = laps.dropna(subset=["position"]).sort_values(["lap_number", "position"])
    by_lap["gap_ahead"] = by_lap.groupby("lap_number")["gap_to_leader"].diff()
    laps = laps.merge(by_lap[["driver", "lap_number", "gap_ahead"]], on=["driver", "lap_number"], how="left")

    w_t = weather["t"].to_numpy()
    rows = []
    for drv, d in laps.groupby("driver"):
        d = d.sort_values("lap_number").reset_index(drop=True)
        last_neutral = 0
        for i in range(len(d)):
            cur = d.iloc[i]
            if cur["neutral"]:
                last_neutral = int(cur["lap_number"])
            stint_laps = d[(d["stint"] == cur["stint"]) & (d.index <= i)]
            clean = stint_laps[stint_laps["clean"]]
            if len(clean) < 2 or pd.isna(cur["t_end"]):
                continue
            ref = float(clean["lap_duration"].tail(REF_LAPS).median())
            tail = clean.tail(5)
            trend = float(np.polyfit(tail["lap_number"], tail["lap_duration"], 1)[0]) if len(tail) >= 3 else 0.0
            nxt = d.iloc[i + 1] if i + 1 < len(d) else None
            target_ok = (nxt is not None and bool(nxt["clean"]) and nxt["stint"] == cur["stint"]
                         and nxt["lap_number"] == cur["lap_number"] + 1)
            wi = max(0, np.searchsorted(w_t, cur["t_end"], side="right") - 1)
            stint_start = int(stint_laps["lap_number"].min())
            comp = str(cur["compound"] or "UNKNOWN")
            rows.append({
                "slug": slug, "round": race["round"], "driver": drv, "lap": int(cur["lap_number"]),
                "ref": ref, "target": float(nxt["lap_duration"]) - ref if target_ok else np.nan,
                "actual_next": float(nxt["lap_duration"]) if target_ok else np.nan,
                "last_lap": float(cur["lap_duration"]) if cur["clean"] else ref,
                "compound": comp,
                "tyre_age_next": float(cur["tyre_age"]) + 1 if pd.notna(cur["tyre_age"]) else np.nan,
                "stint_lap_next": float(cur["lap_number"] - stint_start + 1),
                "lap_frac_next": (cur["lap_number"] + 1) / total,
                "laps_left": float(total - cur["lap_number"]),
                "last_delta": (float(cur["lap_duration"]) - ref) if cur["clean"] else 0.0,
                "trend": trend,
                "position": float(cur["position"]) if pd.notna(cur["position"]) else 20.0,
                "gap_ahead": min(float(cur["gap_ahead"]), 30.0) if pd.notna(cur["gap_ahead"]) else 30.0,
                "track_temp": float(weather["track_temperature"].iloc[wi]),
                "air_temp": float(weather["air_temperature"].iloc[wi]),
                "rain": float(weather["rainfall"].iloc[wi] or 0),
                "laps_since_neutral": float(cur["lap_number"] - last_neutral) if last_neutral else 99.0,
                "is_wet": float(comp in ("INTERMEDIATE", "WET")),
                "neutral_now": bool(cur["neutral"]),
            })
    return pd.DataFrame(rows)


def ahead(df: pd.DataFrame, k: int) -> pd.DataFrame:
    """The same rows moved k-1 laps further into the stint (tyre outlook); other features held."""
    out = df.copy()
    for c in ("tyre_age_next", "stint_lap_next"):
        out[c] = out[c] + (k - 1)
    out["lap_frac_next"] = out["lap_frac_next"] + (k - 1) * (out["lap_frac_next"] / (out["lap"] + 1))
    out["laps_left"] = (out["laps_left"] - (k - 1)).clip(lower=0)
    out["k"] = k
    return out


def pipeline() -> Pipeline:
    return Pipeline(stages=[
        StringIndexer(inputCol="compound", outputCol="compound_ix", handleInvalid="keep"),
        OneHotEncoder(inputCols=["compound_ix"], outputCols=["compound_oh"]),
        VectorAssembler(inputCols=NUM_FEATURES + ["compound_oh"], outputCol="features", handleInvalid="keep"),
        GBTRegressor(featuresCol="features", labelCol="target_pct", lossType="absolute", maxIter=30, maxDepth=4,
                     stepSize=0.1, minInstancesPerNode=50, subsamplingRate=0.8, seed=12),
    ])


def to_spark(spark, df: pd.DataFrame):
    """pandas -> Spark; text columns as plain numpy objects (Arrow-backed strings do not convert)."""
    out = df.copy()
    for c in out.columns:
        if not pd.api.types.is_numeric_dtype(out[c]):
            out[c] = out[c].astype(str).to_numpy(dtype=object)
        else:
            out[c] = out[c].astype("float64").to_numpy()
    return spark.createDataFrame(out)


def mae(a, b) -> float:
    return float(np.mean(np.abs(np.asarray(a) - np.asarray(b))))


def main() -> None:
    t_run = time.time()
    rs = races()
    print(f"Building features for {len(rs)} races ...")
    feats = pd.concat([race_features(r) for r in rs], ignore_index=True)
    feats["fold"] = feats["round"] % FOLDS
    # scale-free inputs and target: relative to the last clean lap (or the current pace)
    feats["base"] = np.where(feats["last_delta"] != 0, feats["ref"] + feats["last_delta"], feats["ref"])
    feats["last_pct"] = feats["last_delta"] / feats["ref"] * 100
    feats["trend_pct"] = feats["trend"] / feats["ref"] * 100
    feats["target_pct"] = (feats["actual_next"] / feats["base"] - 1) * 100
    train_rows = feats[feats["target"].notna()]
    print(f"  {len(feats):,} rows, {len(train_rows):,} with a clean next lap to learn from")

    spark = (SparkSession.builder.master("local[*]").appName("pitwall-lap-model")
             .config("spark.ui.enabled", "false").config("spark.sql.shuffle.partitions", "8")
             .config("spark.driver.memory", "2g").config("spark.ui.showConsoleProgress", "false")
             # pandas <-> Spark through Arrow: no Python worker processes, which on Windows sometimes
             # fail to connect back and kill the run
             .config("spark.sql.execution.arrow.pyspark.enabled", "true")
             .config("spark.sql.execution.arrow.pyspark.fallback.enabled", "false").getOrCreate())
    spark.sparkContext.setLogLevel("ERROR")
    cols = ["slug", "driver", "lap", "k", "target_pct", "compound"] + NUM_FEATURES

    # out-of-fold predictions: each race is predicted by a model trained on the other folds' races
    preds = []
    for f in range(FOLDS):
        t = time.time()
        model = pipeline().fit(to_spark(spark, train_rows[train_rows["fold"] != f].assign(k=1)[cols]))
        test = feats[feats["fold"] == f]
        scored = pd.concat([ahead(test, k) for k in range(1, HORIZON + 1)], ignore_index=True)
        out = model.transform(to_spark(spark, scored[cols])).select("slug", "driver", "lap", "k",
                                                                         "prediction").toPandas()
        out[["lap", "k"]] = out[["lap", "k"]].astype(int)
        preds.append(out)
        print(f"  fold {f}: trained on {int((train_rows['fold'] != f).sum()):,} laps, "
              f"predicted {test['slug'].nunique()} races  ({time.time() - t:.0f} s)")
    pred = pd.concat(preds).pivot_table(index=["slug", "driver", "lap"], columns="k", values="prediction")
    pred.columns = [f"d{k}" for k in pred.columns]
    feats = feats.merge(pred.reset_index(), on=["slug", "driver", "lap"], how="left")

    # final model on every race, for the feature importances shown on the model page
    final = pipeline().fit(to_spark(spark, train_rows.assign(k=1)[cols]))
    gbt = final.stages[-1]
    comp_levels = final.stages[0].labels
    names = NUM_FEATURES + [f"compound={c}" for c in comp_levels[:-1]]
    imp = gbt.featureImportances.toArray()
    importance = {}
    for n, v in zip(names, imp):
        key = "compound" if n.startswith("compound=") else n
        importance[key] = importance.get(key, 0.0) + float(v)
    spark.stop()

    ev = feats[feats["target"].notna()].copy()
    ev["pred"] = ev["base"] * (1 + ev["d1"] / 100)
    ev["b_last"] = ev["last_lap"]
    ev["b_ref"] = ev["ref"]

    def scores(g: pd.DataFrame) -> dict:
        return {"n": int(len(g)), "model": round(mae(g["pred"], g["actual_next"]), 3),
                "last_lap": round(mae(g["b_last"], g["actual_next"]), 3),
                "pace": round(mae(g["b_ref"], g["actual_next"]), 3)}

    index = {r["slug"]: r for r in rs}
    per_race = [{"round": int(index[s]["round"]), "slug": s, "name": index[s]["name"], **scores(g)}
                for s, g in ev.groupby("slug")]
    per_race.sort(key=lambda r: r["round"])
    per_comp = [{"compound": c, **scores(g)} for c, g in ev.groupby("compound") if len(g) >= 30]
    err = (ev["pred"] - ev["actual_next"]).to_numpy()
    edges = np.arange(-3.0, 3.01, 0.25)
    hist, _ = np.histogram(np.clip(err, -3, 3), bins=edges)
    hero = config.slug_for(config.RACE_YEAR, config.HERO_RACE)
    sample = ev[ev["slug"] == hero].sort_values(["driver", "lap"])

    out_dir = config.PROCESSED_DIR / "models"
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {
        "model": "Spark MLlib GBTRegressor (30 pohon, kedalaman 4, loss absolut)",
        "target": "koreksi dalam persen terhadap lap bersih terakhir (fitur tanpa skala sirkuit, jadi satu model untuk semua sirkuit)",
        "validation": f"{FOLDS}-fold cross-validation dikelompokkan per race (race uji tidak pernah dilihat model)",
        "season": config.RACE_YEAR, "races": len(rs), "rows": int(len(ev)),
        "overall": scores(ev),
        "within_0_5s": round(float(np.mean(np.abs(err) <= 0.5)), 3),
        "per_race": per_race, "per_compound": per_comp,
        "importance": sorted(({"feature": k, "label": LABELS.get(k, k), "value": round(v, 4)}
                              for k, v in importance.items()), key=lambda r: -r["value"]),
        "error_hist": {"edges": [round(e, 2) for e in edges], "counts": hist.tolist()},
        "hero": {"slug": hero, "drivers": {
            drv: [[int(r.lap) + 1, round(r.actual_next, 3), round(r.pred, 3)] for r in g.itertuples()]
            for drv, g in sample.groupby("driver")}},
    }
    (out_dir / "lap_time_model.json").write_text(json.dumps(report, indent=1, allow_nan=False), encoding="utf-8")

    # per race: what the replay shows at the end of each lap
    for slug, g in feats.groupby("slug"):
        cars = {}
        for drv, d in g.sort_values("lap").groupby("driver"):
            cars[drv] = [[int(r.lap), round(r.base, 3)]
                         + [round(r.base * (1 + getattr(r, f"d{k}") / 100), 3) for k in range(1, HORIZON + 1)]
                         + [None if pd.isna(r.actual_next) else round(r.actual_next, 3), int(r.neutral_now)]
                         for r in d.itertuples()]
        payload = {"horizon": HORIZON, "fields": ["lap", "base", *[f"p{k}" for k in range(1, HORIZON + 1)],
                                                  "actual_next", "neutral"],
                   "race_mae": next((r["model"] for r in per_race if r["slug"] == slug), None), "cars": cars}
        (config.PROCESSED_DIR / slug / "analytics" / "lap_predictions.json").write_text(
            json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")

    o = report["overall"]
    print(f"\nSaved {out_dir / 'lap_time_model.json'} and lap_predictions.json for {feats['slug'].nunique()} races")
    print(f"Next-lap MAE: model {o['model']} s | 'same as last lap' {o['last_lap']} s | "
          f"'same as pace' {o['pace']} s   ({o['n']:,} laps, {report['within_0_5s']:.0%} within 0.5 s)")
    print("Top features:", ", ".join(f"{r['feature']} {r['value']:.2f}" for r in report["importance"][:5]))
    print(f"Done in {time.time() - t_run:.0f} s")


if __name__ == "__main__":
    main()
