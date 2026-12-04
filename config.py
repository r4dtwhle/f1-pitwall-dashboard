"""Shared settings for the Pit-Wall Replay pipeline.

Change RACE_* to replay a different Grand Prix; everything downstream reads from here.
"""
from pathlib import Path

# ---- Race to replay ----------------------------------------------------------
RACE_YEAR = 2024
RACE_NAME = "Mexico City"   # OpenF1 "location" of the race weekend
SESSION = "R"               # R = Race (used in folder names)

# ---- Replay settings ---------------------------------------------------------
TICK_SECONDS = 2            # one frame every N seconds of race time (handoff §4)
SAMPLE_LAPS = 5             # replay_sample.json stops when the leader finishes this lap

# ---- Paths -------------------------------------------------------------------
ROOT = Path(__file__).resolve().parent
CACHE_DIR = ROOT / "data" / "cache"          # cached OpenF1 API responses (git-ignored)
RAW_DIR = ROOT / "data" / "raw"              # untouched extracts from OpenF1 (Parquet)
PROCESSED_DIR = ROOT / "data" / "processed"  # frames, per-lap tables, replay JSON


def race_slug() -> str:
    return f"{RACE_YEAR}_{RACE_NAME.lower().replace(' ', '_')}_{SESSION.lower()}"


def raw_dir() -> Path:
    return RAW_DIR / race_slug()


def processed_dir() -> Path:
    return PROCESSED_DIR / race_slug()
