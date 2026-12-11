"""Shared settings for the Pit-Wall Replay pipeline.

Change RACE_* to replay a different Grand Prix; everything downstream reads from here.
run_season.py runs every script once per race by setting PITWALL_RACE (and PITWALL_YEAR).
"""
import os
import unicodedata
from pathlib import Path

# ---- Race to replay ----------------------------------------------------------
HERO_RACE = "Mexico City"   # the race the demo opens on
RACE_YEAR = int(os.environ.get("PITWALL_YEAR", 2024))
RACE_NAME = os.environ.get("PITWALL_RACE", HERO_RACE)   # OpenF1 "location" of the race weekend
SESSION = "R"               # R = Race (used in folder names)

# ---- Replay settings ---------------------------------------------------------
TICK_SECONDS = 2            # one frame every N seconds of race time (handoff §4)
SAMPLE_LAPS = 5             # replay_sample.json stops when the leader finishes this lap

# ---- Paths -------------------------------------------------------------------
ROOT = Path(__file__).resolve().parent
CACHE_DIR = ROOT / "data" / "cache"          # cached OpenF1 API responses (git-ignored)
RAW_DIR = ROOT / "data" / "raw"              # untouched extracts from OpenF1 (Parquet)
PROCESSED_DIR = ROOT / "data" / "processed"  # frames, per-lap tables, replay JSON


def slug_for(year: int, location: str, session: str = SESSION) -> str:
    """Folder name for a race, ASCII only: 2024, "São Paulo" -> 2024_sao_paulo_r."""
    ascii_name = unicodedata.normalize("NFKD", location).encode("ascii", "ignore").decode()
    clean = "".join(ch if ch.isalnum() else "_" for ch in ascii_name.lower()).strip("_")
    return f"{year}_{clean}_{session.lower()}"


def race_slug() -> str:
    return slug_for(RACE_YEAR, RACE_NAME)


def raw_dir() -> Path:
    return RAW_DIR / race_slug()


def processed_dir() -> Path:
    return PROCESSED_DIR / race_slug()
