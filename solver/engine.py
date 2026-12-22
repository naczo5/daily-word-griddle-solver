#!/usr/bin/env python3
"""Python wrapper around the C++ exact Daily Word Griddle solver binary."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SOLVER_BIN = ROOT_DIR / "solver" / "solver"
DATA_DIR = ROOT_DIR / "data"

WWF_VALUES: dict[str, int] = {
    "A": 1, "B": 4, "C": 4, "D": 2, "E": 1, "F": 4, "G": 3, "H": 3, "I": 1,
    "J": 10, "K": 5, "L": 2, "M": 4, "N": 2, "O": 1, "P": 4, "Q": 10, "R": 1,
    "S": 1, "T": 1, "U": 2, "V": 5, "W": 4, "X": 8, "Y": 3, "Z": 10,
}

SCRABBLE_VALUES: dict[str, int] = {
    "A": 1, "B": 3, "C": 3, "D": 2, "E": 1, "F": 4, "G": 2, "H": 4, "I": 1,
    "J": 8, "K": 5, "L": 1, "M": 3, "N": 1, "O": 1, "P": 3, "Q": 10, "R": 1,
    "S": 1, "T": 1, "U": 1, "V": 4, "W": 4, "X": 8, "Y": 4, "Z": 10,
}

MULT_MAP: dict[str, tuple[int, int]] = {
    "": (1, 1),
    "1x": (1, 1),
    "2L": (2, 1),
    "3L": (3, 1),
    "2W": (1, 2),
    "3W": (1, 3),
}

BUILTIN_DICTS: list[dict[str, str | int]] = [
    {
        "id": "wwf",
        "label": "Words With Friends (NWL2023 + 119 2-letter)",
        "path": str(DATA_DIR / "wwf.txt"),
        "words": 196613,
    },
    {
        "id": "csw24",
        "label": "CSW24 (Collins 2024 — from UKNA.lxd)",
        "path": str(DATA_DIR / "csw24.txt"),
        "words": 280887,
    },
    {
        "id": "twl06",
        "label": "TWL06 (Gist dictionary)",
        "path": str(DATA_DIR / "twl06.txt"),
        "words": 178691,
    },
    {
        "id": "enable1",
        "label": "ENABLE1 (Classic WWF base)",
        "path": str(DATA_DIR / "enable1.txt"),
        "words": 172823,
    },
]


def resolve_dict_path(dict_id: str) -> Path:
    if not isinstance(dict_id, str) or not dict_id.strip():
        raise ValueError("Dictionary id must be a non-empty string.")
    for entry in BUILTIN_DICTS:
        if entry["id"] == dict_id:
            p = Path(str(entry["path"]))
            if not p.is_file():
                raise FileNotFoundError(f"Dictionary file missing: {p}")
            return p
    safe_name = Path(dict_id).name
    if safe_name in ("", ".", ".."):
        raise ValueError(f"Invalid dictionary id: {dict_id}")
    custom_dir = (DATA_DIR / "custom").resolve()
    custom = (custom_dir / safe_name).resolve()
    if custom.is_relative_to(custom_dir) and custom.is_file():
        return custom
    raise ValueError(f"Unknown dictionary id: {dict_id}")


def list_dictionaries() -> list[dict]:
    out = []
    for entry in BUILTIN_DICTS:
        if Path(str(entry["path"])).exists():
            out.append({"id": entry["id"], "label": entry["label"], "words": entry["words"]})
    custom_dir = DATA_DIR / "custom"
    if custom_dir.exists():
        for p in sorted(custom_dir.glob("*.txt")):
            out.append({"id": p.name, "label": f"Custom: {p.name}", "words": None})
    return out


def solve_puzzle(
    multipliers: list[list[str]],
    rack: str,
    *,
    dict_id: str = "wwf",
    tile_values: dict[str, int] | None = None,
    value_preset: str = "wwf",
    min_word_len: int = 2,
    require_connected: bool = True,
    require_all_tiles: bool = False,
    all_tiles_bonus: int = 0,
    word_mult_mode: str = "multiplicative",
    top_k: int = 5,
    time_limit_ms: int = 15000,
) -> dict:
    if not SOLVER_BIN.exists():
        raise FileNotFoundError(f"Compiled solver binary not found at {SOLVER_BIN}")

    rows = len(multipliers)
    cols = len(multipliers[0]) if rows > 0 else 0
    if not (2 <= rows <= 8 and 2 <= cols <= 8):
        raise ValueError("Grid dimensions must be between 2x2 and 8x8.")

    cleaned_rack = "".join(ch for ch in rack.upper() if "A" <= ch <= "Z")
    if not cleaned_rack:
        raise ValueError("Rack must contain at least one letter (A-Z).")
    if len(cleaned_rack) > 64:
        raise ValueError("Rack cannot exceed 64 tiles.")

    dict_path = resolve_dict_path(dict_id)

    base_vals = dict(SCRABBLE_VALUES if value_preset == "scrabble" else WWF_VALUES)
    if tile_values:
        for k, v in tile_values.items():
            ku = str(k).upper()
            if len(ku) == 1 and "A" <= ku <= "Z":
                base_vals[ku] = max(0, min(100, int(v)))

    norm_mults: list[list[str]] = []
    lm_rows: list[str] = []
    wm_rows: list[str] = []
    for r in range(rows):
        if len(multipliers[r]) != cols:
            raise ValueError("All rows in multipliers grid must have the same length.")
        norm_row, lms, wms = [], [], []
        for c in range(cols):
            code = (multipliers[r][c] or "").strip().upper()
            if code not in MULT_MAP:
                code = ""
            norm_row.append("" if code == "1x" else code)
            lm, wm = MULT_MAP[code]
            lms.append(str(lm))
            wms.append(str(wm))
        norm_mults.append(norm_row)
        lm_rows.append(" ".join(lms))
        wm_rows.append(" ".join(wms))

    clamped_min_len = max(2, min(max(rows, cols), int(min_word_len)))
    clamped_bonus = max(0, min(500, int(all_tiles_bonus)))
    clamped_top_k = max(1, min(50, int(top_k)))
    clamped_limit_ms = max(500, min(60000, int(time_limit_ms)))

    vals_line = " ".join(str(base_vals[chr(ord("A") + i)]) for i in range(26))
    wm_mode = 1 if word_mult_mode == "additive" else 0
    opts_line = (
        f"{clamped_min_len} "
        f"{1 if require_connected else 0} "
        f"{1 if require_all_tiles else 0} "
        f"{clamped_bonus} "
        f"{wm_mode} "
        f"{clamped_top_k} "
        f"{clamped_limit_ms}"
    )

    stdin_payload = "\n".join([
        f"{rows} {cols}",
        str(dict_path),
        cleaned_rack,
        vals_line,
        opts_line,
        *lm_rows,
        *wm_rows,
    ]) + "\n"

    proc = subprocess.run(
        [str(SOLVER_BIN)],
        input=stdin_payload,
        capture_output=True,
        text=True,
        check=False,
        timeout=(clamped_limit_ms / 1000.0) + 10.0,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Solver failed (exit {proc.returncode}): {proc.stderr.strip()}")

    data = json.loads(proc.stdout)
    data["dict_id"] = dict_id
    data["rack"] = cleaned_rack
    data["rows"] = rows
    data["cols"] = cols
    data["multipliers"] = norm_mults
    data["tile_values"] = {ch: base_vals[ch] for ch in sorted(set(cleaned_rack))}
    return data
