"""[B]+[C] ETL on Apache Spark (PySpark) — same outputs as etl/build_frames.py.

The pandas version and this one write identical files (laps_processed / laps_clean / frames Parquet,
replay.json, replay_sample.json); the dashboard does not care which engine produced them.
Spark does the heavy, data-parallel work with DataFrame operations only (no Python UDFs):

  1. per-lap table   window functions (lap end time, carry-forward of tyre stint), range join
                     laps x stints, as-of join of the position feed, gap to the first car per lap,
                     overlap join with safety-car periods
  2. time alignment  a tick table (one row per TICK_SECONDS) crossed with the 20 drivers, then
                     - X/Y: ~516k location samples interpolated onto the ticks
                       (previous/next sample per tick with window functions, linear interpolation)
                     - as-of joins for position, gap to leader, laps completed, weather, track status
                     - range join with pit-lane intervals
  3. serving layer   the aligned table (~61k rows) is collected and written by the same function
                     as the pandas ETL (write_outputs in build_frames.py)

Every Spark step is partitioned by driver, so the same code runs unchanged on more races or a
cluster: only the input path changes.

Run from the project root:   python etl/build_frames_spark.py [--out DIR]
Needs Java 17+ (JAVA_HOME) and pyspark (requirements.txt).
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config  # noqa: E402
from etl.build_frames import (COMPOUND_CODE, clean, track_outline,  # noqa: E402
                              track_status_timeline, write_outputs)

from pyspark.sql import DataFrame, SparkSession, Window  # noqa: E402
from pyspark.sql import functions as F  # noqa: E402

FAR_FUTURE = 1e12  # stands in for a missing time, so it sorts after every sample (like numpy's NaN)


# ----------------------------------------------------------------------------
# Generic Spark building blocks
# ----------------------------------------------------------------------------
def asof(left: DataFrame, right: DataFrame, key, left_t: str, right_t: str, values: list,
         qid: str, prefix: str = "") -> DataFrame:
    """Backward as-of join: for every left row, the right row with the latest time <= left time.

    Done as a union + window: both sides are sorted on one time axis per key, and each left row
    takes the last right row seen so far. Right rows sort before left rows at equal times
    (a sample exactly at the query time counts), and a null right value is kept, not skipped.
    """
    keys = [key] if isinstance(key, str) else list(key)
    r = (right.where(F.col(right_t).isNotNull())
         .select(*keys, F.col(right_t).alias("_t"), F.lit(0).alias("_q"),
                 F.lit(None).cast("long").alias("_qid"),
                 F.struct(*[F.col(v) for v in values]).alias("_v")))
    l_ = left.select(*keys, F.coalesce(F.col(left_t), F.lit(FAR_FUTURE)).alias("_t"), F.lit(1).alias("_q"),
                     F.col(qid).cast("long").alias("_qid"), F.lit(None).cast(r.schema["_v"].dataType).alias("_v"))
    part = [F.col(k) for k in keys] if keys else [F.lit(1)]
    w = Window.partitionBy(*part).orderBy("_t", "_q").rowsBetween(Window.unboundedPreceding, 0)
    hits = (l_.unionByName(r).withColumn("_last", F.last("_v", ignorenulls=True).over(w))
            .where("_q = 1").select(F.col("_qid").alias(qid), *[F.col(f"_last.{v}").alias(prefix + v) for v in values]))
    return left.join(hits, qid, "left")


def interpolate_xy(queries: DataFrame, location: DataFrame) -> DataFrame:
    """Linear interpolation of x/y at each query time from the location samples (like numpy.interp)."""
    s = location.select("driver_number", "t", F.lit(0).alias("_q"), F.lit(None).cast("long").alias("qid"),
                        F.struct("t", "x", "y").alias("_s"))
    q = queries.select("driver_number", F.col("t_sess").alias("t"), F.lit(1).alias("_q"), "qid",
                       F.lit(None).cast(s.schema["_s"].dataType).alias("_s"))
    # previous sample: running window forward in time; next sample: the same running window
    # backward in time (a frame to the end of the partition would be recomputed per row, O(n^2))
    fwd = Window.partitionBy("driver_number").orderBy("t", "_q").rowsBetween(Window.unboundedPreceding, 0)
    bwd = Window.partitionBy("driver_number").orderBy(F.desc("t"), "_q").rowsBetween(Window.unboundedPreceding, 0)
    u = (q.unionByName(s)
         .withColumn("prev", F.last("_s", ignorenulls=True).over(fwd))
         .withColumn("next", F.last("_s", ignorenulls=True).over(bwd))
         .where("_q = 1"))
    span = F.col("next.t") - F.col("prev.t")
    frac = F.when(span > 0, (F.col("t") - F.col("prev.t")) / span).otherwise(F.lit(0.0))

    def lerp(c):
        return (F.when(F.col("prev").isNull(), F.col(f"next.{c}"))
                .when(F.col("next").isNull(), F.col(f"prev.{c}"))
                .otherwise(F.col(f"prev.{c}") + (F.col(f"next.{c}") - F.col(f"prev.{c}")) * frac))
    return u.select("qid", lerp("x").alias("x"), lerp("y").alias("y"))


# ----------------------------------------------------------------------------
# 1. Per-lap table
# ----------------------------------------------------------------------------
def process_laps(laps, stints, pit, position, drivers, status_iv, t0):
    by_lap = Window.partitionBy("driver_number").orderBy("lap_number")
    laps = (laps.drop(*[c for c in laps.columns if c.startswith("segments_")])
            .join(drivers.select("driver_number", F.col("name_acronym").alias("driver")), "driver_number", "left")
            .withColumn("t_start", F.when((F.col("lap_number") == 1) & F.col("t_start").isNull(), F.lit(t0))
                        .otherwise(F.col("t_start")))
            .withColumn("t_end", F.coalesce(F.col("t_start") + F.col("lap_duration"), F.lead("t_start").over(by_lap))))

    # range join laps x stints: the stint whose lap range covers the lap
    st = stints.select(F.col("driver_number").alias("s_drv"), F.col("stint_number").cast("double").alias("stint"),
                       "compound", "lap_start", "lap_end", "tyre_age_at_start")
    laps = (laps.join(st, (laps.driver_number == st.s_drv) & laps.lap_number.between(st.lap_start, st.lap_end), "left")
            .withColumn("tyre_age", (F.col("tyre_age_at_start") + F.col("lap_number") - F.col("lap_start")).cast("double"))
            .drop("s_drv", "lap_start", "lap_end", "tyre_age_at_start"))
    # laps outside every stint (retiring into the pits): carry the last stint forward
    upto = by_lap.rowsBetween(Window.unboundedPreceding, 0)
    known_lap = F.last(F.when(F.col("tyre_age").isNotNull(), F.col("lap_number")), ignorenulls=True).over(upto)
    laps = (laps.withColumn("tyre_age", F.last("tyre_age", ignorenulls=True).over(upto) + F.col("lap_number") - known_lap)
            .withColumn("compound", F.last("compound", ignorenulls=True).over(upto))
            .withColumn("stint", F.last("stint", ignorenulls=True).over(upto)))
    code = F.create_map(*[F.lit(x) for kv in COMPOUND_CODE.items() for x in kv])
    laps = laps.withColumn("compound_code", F.coalesce(code[F.col("compound")], F.lit("?")))

    # position at the line (as-of the timestamped position feed)
    laps = laps.withColumn("_qid", F.col("driver_number") * 1000 + F.col("lap_number"))
    laps = asof(laps, position, "driver_number", "t_end", "t", ["position"], "_qid")
    laps = laps.withColumn("position", F.col("position").cast("double"))

    # gap to leader at the line = lap-end time minus the first car to finish that lap
    laps = laps.withColumn("gap_to_leader", F.col("t_end") - F.min("t_end").over(Window.partitionBy("lap_number")))

    # pit flags
    pit_in = pit.select("driver_number", "lap_number").distinct().withColumn("is_pit_in_lap", F.lit(True))
    laps = (laps.join(pit_in, ["driver_number", "lap_number"], "left")
            .withColumn("is_pit_in_lap", F.coalesce("is_pit_in_lap", F.lit(False)))
            .withColumn("is_pit_lap", F.col("is_pit_in_lap") | F.coalesce(F.col("is_pit_out_lap").cast("boolean"), F.lit(False))))

    # overlap join with track-status periods: which statuses did each lap touch?
    ov = (laps.select("_qid", "t_start", "t_end").where(F.col("t_start").isNotNull() & F.col("t_end").isNotNull())
          # the status in force at the lap start, plus any change strictly inside the lap
          .join(status_iv, ((F.col("s_from") <= F.col("t_start")) & (F.col("s_to") > F.col("t_start")))
                | ((F.col("s_from") > F.col("t_start")) & (F.col("s_from") < F.col("t_end"))))
          .groupBy("_qid").agg(F.collect_set("status").alias("_seen")))
    laps = laps.join(ov, "_qid", "left").withColumn("_seen", F.coalesce("_seen", F.array().cast("array<string>")))
    for flag in ["SC", "VSC", "RED"]:
        laps = laps.withColumn(f"is_{flag.lower()}", F.array_contains("_seen", flag))
    laps = laps.withColumn("is_green", ~(F.col("is_sc") | F.col("is_vsc") | F.col("is_red")))

    # starting grid = first snapshot of the position feed
    first = (position.withColumn("_r", F.row_number().over(Window.partitionBy("driver_number").orderBy("t")))
             .where("_r = 1").select("driver_number", F.col("position").cast("double").alias("grid_position")))
    return laps.join(first, "driver_number", "left").drop("_seen")


# ----------------------------------------------------------------------------
# 2. Time alignment (frames)
# ----------------------------------------------------------------------------
def build_long(spark, laps, location, position, intervals, pit, weather, status_tl, drivers, t0, tick):
    total = laps.agg(F.max("lap_number")).first()[0]
    winner_end = laps.where(F.col("lap_number") == total).agg(F.min("t_end")).first()[0]

    # when does each car leave the replay? finishers: last lap end; DNFs: when the car stops moving
    by_t = Window.partitionBy("driver_number").orderBy("t")
    moving = (location.where(F.col("t") >= t0)
              .withColumn("d", F.hypot(F.col("x") - F.lag("x").over(by_t), F.col("y") - F.lag("y").over(by_t)))
              .groupBy("driver_number")
              .agg(F.max(F.when(F.col("d") > 5.0, F.col("t"))).alias("last_move"), F.min("t").alias("first_t")))
    ends = laps.groupBy("driver_number").agg(F.max("t_end").alias("last_end"))
    life = (drivers.select("driver_number").join(ends, "driver_number", "left").join(moving, "driver_number", "left")
            .withColumn("finished", F.coalesce(F.col("last_end") >= winner_end - 1, F.lit(False)))
            .withColumn("stop", F.when(F.col("finished"), F.col("last_end"))
                        .otherwise(F.greatest(F.coalesce("last_move", "first_t"), F.coalesce("last_end", F.lit(t0)))))).cache()
    t_last = life.where("finished").agg(F.max("stop")).first()[0]
    n_ticks = len(np.arange(t0, t_last + tick, tick))

    ticks = spark.range(n_ticks).select(F.col("id").alias("tick"), (F.lit(t0) + F.col("id") * tick).alias("t_sess"))
    cars = (ticks.crossJoin(life.select("driver_number", "stop", "finished"))
            .withColumn("qid", F.col("tick") * 100 + F.col("driver_number")))
    # each join below re-plans everything above it; checkpoints cut that lineage so the
    # 516k-sample interpolation is computed once
    cars = cars.join(interpolate_xy(cars, location), "qid", "left").localCheckpoint()

    lap_ends = (laps.where(F.col("t_end").isNotNull())
                .withColumn("done", F.row_number().over(Window.partitionBy("driver_number").orderBy("t_end")))
                .select("driver_number", "t_end", "done"))
    cars = asof(cars, lap_ends, "driver_number", "t_sess", "t_end", ["done"], "qid")
    cars = asof(cars, position, "driver_number", "t_sess", "t", ["position"], "qid")
    cars = asof(cars, intervals, "driver_number", "t_sess", "t", ["gap_to_leader", "gap_to_leader_laps_down"], "qid")
    cars = cars.localCheckpoint()

    # before the first interval sample the gap is 0 (pandas default); keep real nulls after it
    first_iv = intervals.groupBy("driver_number").agg(F.min("t").alias("iv0"))
    cars = (cars.join(first_iv, "driver_number", "left")
            .withColumn("gap_to_leader", F.when(F.col("t_sess") < F.col("iv0"), F.lit(0.0)).otherwise(F.col("gap_to_leader"))))

    # OpenF1 stamps a stop when the car leaves the pit lane, so the interval ends at t
    pit_iv = pit.select(F.col("driver_number").alias("p_drv"),
                        (F.col("t") - F.coalesce("lane_duration", F.lit(25.0))).alias("p_from"), F.col("t").alias("p_to"))
    in_pit = (cars.select("qid", "driver_number", "t_sess")
              .join(pit_iv, (F.col("driver_number") == F.col("p_drv")) & F.col("t_sess").between(F.col("p_from"), F.col("p_to")))
              .select("qid").distinct().withColumn("pit_now", F.lit(True)))
    cars = cars.join(in_pit, "qid", "left")

    lap_info = laps.select("driver_number", F.col("lap_number").alias("cur_lap"), "compound_code", "tyre_age")
    last_lap = (laps.withColumn("_r", F.row_number().over(Window.partitionBy("driver_number").orderBy(F.desc("lap_number"))))
                .where("_r = 1").select("driver_number", F.col("compound_code").alias("cc_last"), F.col("tyre_age").alias("ta_last")))
    cars = (cars.withColumn("cur_lap", F.least(F.coalesce("done", F.lit(0)) + 1, F.lit(total)))
            .join(lap_info, ["driver_number", "cur_lap"], "left").join(last_lap, "driver_number", "left")
            .withColumn("compound_code", F.coalesce("compound_code", "cc_last"))
            .withColumn("tyre_age", F.coalesce("tyre_age", "ta_last")))

    running = F.col("t_sess") <= F.col("stop")
    acr = drivers.select("driver_number", F.col("name_acronym").alias("drv"))
    long = (cars.join(acr, "driver_number", "left").select(
        "tick", "t_sess", "driver_number", "drv",
        F.when(running, F.round("x", 0)).alias("x"), F.when(running, F.round("y", 0)).alias("y"),
        F.col("position").cast("double").alias("pos"), F.col("compound_code").alias("compound"), "tyre_age",
        F.when(F.col("gap_to_leader_laps_down").isNull(), F.round("gap_to_leader", 3)).alias("gap_leader"),
        F.col("gap_to_leader_laps_down").cast("int").alias("laps_down"),
        (F.coalesce("pit_now", F.lit(False)) & running).alias("in_pit"),
        F.col("cur_lap").cast("int").alias("lap"),
        F.when(running, "running").when(F.col("finished"), "finished").otherwise("out").alias("status")))

    # per-tick weather and track status (as-of, weather falls back to its first sample)
    tq = ticks.withColumn("k", F.lit(1)).withColumn("qid", F.col("tick"))
    wcols = ["track_temperature", "air_temperature", "humidity", "wind_speed", "rainfall"]
    tq = asof(tq, weather.withColumn("k", F.lit(1)), "k", "t_sess", "t", wcols, "qid")
    w0 = weather.orderBy("t").first()
    for c in wcols:
        tq = tq.withColumn(c, F.coalesce(F.col(c), F.lit(w0[c])))
    st = spark.createDataFrame(status_tl).withColumn("k", F.lit(1))
    tq = asof(tq, st, "k", "t_sess", "t", ["status"], "qid")
    tq = tq.withColumn("status", F.coalesce("status", F.lit("GREEN")))
    return long, tq.drop("k", "qid")


def nest_frames(long_pd: pd.DataFrame, ticks_pd: pd.DataFrame, t0: float):
    """Collected Spark rows -> the frames list of the replay contract (same shape as the pandas ETL)."""
    long_pd = long_pd.sort_values(["tick", "driver_number"])
    car_cols = ["drv", "x", "y", "pos", "compound", "tyre_age", "gap_leader", "laps_down", "in_pit", "lap", "status"]
    frames, rows = [], []
    ticks_pd = ticks_pd.sort_values("tick").set_index("tick")
    for tick, g in long_pd.groupby("tick", sort=True):
        cars = []
        for r in g.itertuples(index=False):
            car = {
                "drv": r.drv, "x": clean(r.x, 0), "y": clean(r.y, 0), "pos": clean(r.pos),
                "compound": r.compound, "tyre_age": clean(r.tyre_age),
                "gap_leader": clean(r.gap_leader, 3), "laps_down": None if pd.isna(r.laps_down) else int(r.laps_down),
                "in_pit": bool(r.in_pit), "lap": int(r.lap), "status": r.status,
            }
            cars.append(car)
            rows.append({"t": int(tick), "session_s": float(r.t_sess), **car})
        cars.sort(key=lambda c: c["pos"] if c["pos"] is not None else 99)
        w = ticks_pd.loc[tick]
        frames.append({
            "t": int(tick),
            "clock_s": round(float(w.t_sess - t0), 1),
            "lap": int(cars[0]["lap"]),
            "track_status": w.status,
            "cars": cars,
            "weather": {"track_temp": clean(w.track_temperature, 1), "air_temp": clean(w.air_temperature, 1),
                        "humidity": clean(w.humidity, 1), "wind_speed": clean(w.wind_speed, 1),
                        "rain": bool(w.rainfall)},
        })
    return frames, pd.DataFrame(rows, columns=["t", "session_s"] + car_cols)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, default=config.processed_dir(), help="output folder (default: data/processed/<race>)")
    args = ap.parse_args()
    raw = config.raw_dir()
    if not (raw / "laps.parquet").exists():
        sys.exit(f"Raw data not found in {raw}. Run ingestion/fetch_race.py first.")
    os.environ.setdefault("PYARROW_IGNORE_TIMEZONE", "1")
    timings = {}
    t_start = time.perf_counter()

    spark = (SparkSession.builder.master("local[*]").appName("pitwall-etl")
             .config("spark.ui.enabled", "false").config("spark.sql.shuffle.partitions", "8")
             .config("spark.driver.memory", "2g").config("spark.sql.session.timeZone", "UTC")
             .config("spark.sql.execution.arrow.pyspark.enabled", "true")
             .config("spark.ui.showConsoleProgress", "false").getOrCreate())
    spark.sparkContext.setLogLevel("ERROR")
    timings["spark start"] = time.perf_counter() - t_start

    t = time.perf_counter()
    read = lambda n: spark.read.parquet(str(raw / f"{n}.parquet"))  # noqa: E731
    drivers, laps, stints, pit = read("drivers"), read("laps"), read("stints"), read("pit")
    position, intervals, weather = read("position"), read("intervals"), read("weather")
    location = read("location").cache()
    rc = pd.read_parquet(raw / "race_control.parquet")          # 120 rows: rules, not volume
    meta = json.loads((raw / "meta.json").read_text(encoding="utf-8"))
    tick = config.TICK_SECONDS
    # race distance = last lap with a time (drops a cool-down lap logged without duration)
    total = int(laps.where(F.col("lap_duration").isNotNull()).agg(F.max("lap_number")).first()[0])
    laps = laps.where(F.col("lap_number") <= total)
    meta["total_laps"] = total
    t0 = float(laps.where("lap_number = 1").agg(F.min("t_start")).first()[0])
    status_tl = track_status_timeline(rc[rc["t"] >= t0 - 60])
    status_iv = spark.createDataFrame(
        pd.DataFrame({"s_from": [-FAR_FUTURE] + status_tl["t"].tolist(),
                      "s_to": status_tl["t"].tolist() + [FAR_FUTURE],
                      "status": ["GREEN"] + status_tl["status"].tolist()}))
    n_loc = location.count()
    timings["read"] = time.perf_counter() - t

    t = time.perf_counter()
    laps_sp = process_laps(laps, stints, pit, position, drivers, status_iv, t0).cache()
    laps_pd = laps_sp.drop("_qid").orderBy("driver_number", "lap_number").toPandas()
    timings["per-lap table"] = time.perf_counter() - t

    t = time.perf_counter()
    long_sp, ticks_sp = build_long(spark, laps_sp, location, position, intervals, pit, weather, status_tl, drivers, t0, tick)
    long_pd, ticks_pd = long_sp.toPandas(), ticks_sp.toPandas()
    timings["time alignment"] = time.perf_counter() - t

    t = time.perf_counter()
    frames, frames_long = nest_frames(long_pd, ticks_pd, t0)
    best = laps_pd.dropna(subset=["lap_duration", "t_start"]).sort_values("lap_duration").iloc[0]
    loc_best = (location.where((F.col("driver_number") == int(best["driver_number"]))
                               & F.col("t").between(float(best["t_start"]), float(best["t_start"] + best["lap_duration"])))
                .orderBy("t").toPandas())
    outline, best = track_outline(laps_pd, loc_best)
    drivers_pd, pit_pd = drivers.toPandas(), pit.toPandas()
    spark.stop()
    write_outputs(args.out, laps_pd, frames, frames_long, outline, best, drivers_pd, rc, meta, status_tl, t0, tick,
                  engine="pyspark", pit=pit_pd)
    timings["serving layer"] = time.perf_counter() - t
    timings["total"] = time.perf_counter() - t_start

    print(f"\nSpark processed {n_loc:,} location samples into {len(frames_long):,} aligned car-ticks")
    print("Timings (s): " + ", ".join(f"{k} {v:.1f}" for k, v in timings.items()))


if __name__ == "__main__":
    main()
