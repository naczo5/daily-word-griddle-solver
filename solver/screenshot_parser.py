#!/usr/bin/env python3
"""Automatic screenshot parser for Daily Word Griddle.

Detects the multiplier grid (default 4x4) and the tile rack (letters + point values)
using margin-sampled vertical-gradient background subtraction, square-frame detection,
saturation-clustered tile segmentation, and Tesseract OCR.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

Image.MAX_IMAGE_PIXELS = 25_000_000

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


def _find_runs(mask: np.ndarray, min_len: int = 1, merge_gap: int = 0) -> list[tuple[int, int]]:
    """Find contiguous True runs [start, end) in a 1D boolean array."""
    idx = np.flatnonzero(mask)
    if idx.size == 0:
        return []
    runs: list[list[int]] = [[int(idx[0]), int(idx[0]) + 1]]
    for x in idx[1:]:
        xi = int(x)
        if xi - runs[-1][1] <= merge_gap:
            runs[-1][1] = xi + 1
        else:
            runs.append([xi, xi + 1])
    return [(a, b) for a, b in runs if b - a >= min_len]


def _run_tesseract(img: Image.Image, psm: int = 6, whitelist: str | None = None) -> str:
    """Invoke tesseract CLI on a PIL image and return stripped stdout."""
    env = os.environ.copy()
    env["OMP_THREAD_LIMIT"] = "1"
    with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
        img.save(tmp.name, format="PNG")
        cmd = [
            "tesseract",
            tmp.name,
            "stdout",
            "--oem", "1",
            "--psm", str(psm),
            "-c", "user_defined_dpi=300",
        ]
        if whitelist:
            cmd.extend(["-c", f"tessedit_char_whitelist={whitelist}"])
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env, timeout=10)
        except FileNotFoundError as exc:
            raise RuntimeError("Tesseract OCR binary not found. Please install tesseract-ocr.") from exc
        except subprocess.TimeoutExpired:
            return ""
        return proc.stdout.strip()


def _prepare_glyph(mask: np.ndarray, target_height: int = 140, pad: int = 36) -> Image.Image | None:
    """Convert a boolean foreground mask (True = glyph) to black-on-white padded PIL image."""
    ys, xs = np.nonzero(mask)
    if ys.size < 4:
        return None
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    crop = mask[y0:y1, x0:x1]
    ch, cw = crop.shape
    if ch == 0 or cw == 0:
        return None
    glyph_arr = np.where(crop, 0, 255).astype(np.uint8)
    gimg = Image.fromarray(glyph_arr, mode="L")
    scale = target_height / max(ch, 1)
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))
    gimg = gimg.resize((nw, nh), Image.Resampling.BICUBIC)
    canvas = Image.new("L", (nw + 2 * pad, nh + 2 * pad), color=255)
    canvas.paste(gimg, (pad, pad))
    arr = np.array(canvas)
    return Image.fromarray(np.where(arr < 160, 0, 255).astype(np.uint8), mode="L")


def _stitch_masks_line(masks: list[np.ndarray], target_height: int = 110, pad: int = 36, gap: int = 44) -> Image.Image | None:
    """Render a list of boolean glyph masks side-by-side onto a crisp single-line canvas."""
    rendered: list[Image.Image] = []
    for m in masks:
        ys, xs = np.nonzero(m)
        if ys.size < 3:
            continue
        crop = m[int(ys.min()):int(ys.max()) + 1, int(xs.min()):int(xs.max()) + 1]
        ch, cw = crop.shape
        gimg = Image.fromarray(np.where(crop, 0, 255).astype(np.uint8), mode="L")
        scale = target_height / max(ch, 1)
        nw = max(1, int(round(cw * scale)))
        gimg = gimg.resize((nw, target_height), Image.Resampling.BICUBIC)
        garr = np.array(gimg)
        rendered.append(Image.fromarray(np.where(garr < 160, 0, 255).astype(np.uint8), mode="L"))
    if not rendered:
        return None
    total_w = sum(im.width for im in rendered) + gap * (len(rendered) - 1) + 2 * pad
    canvas = Image.new("L", (total_w, target_height + 2 * pad), color=255)
    x = pad
    for im in rendered:
        canvas.paste(im, (x, pad))
        x += im.width + gap
    return canvas


def _estimate_bg_and_diff(arr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Fit a robust vertical linear background gradient (H, 3) and return (bg, color_diff)."""
    H, W, _ = arr.shape
    margin = max(6, int(W * 0.05))
    left = arr[:, :margin, :]
    right = arr[:, W - margin:, :]

    ys, r_vals, g_vals, b_vals = [], [], [], []
    for y in range(H):
        l_std = float(left[y].std(axis=0).max())
        r_std = float(right[y].std(axis=0).max())
        if min(l_std, r_std) < 6.0:
            side = left[y] if l_std <= r_std else right[y]
            med = np.median(side, axis=0)
            ys.append(y)
            r_vals.append(med[0])
            g_vals.append(med[1])
            b_vals.append(med[2])

    if len(ys) < 10:
        edges = np.concatenate([left, right], axis=1)
        row_bg = np.median(edges, axis=1)
        return row_bg, np.linalg.norm(arr - row_bg[:, None, :], axis=2)

    ys_arr = np.array(ys, dtype=np.float32)
    all_y = np.arange(H, dtype=np.float32)
    bg = np.zeros((H, 3), dtype=np.float32)
    for ch_i, vals in enumerate((r_vals, g_vals, b_vals)):
        v = np.array(vals, dtype=np.float32)
        a, b = np.polyfit(ys_arr, v, 1)
        resid = np.abs(v - (a * ys_arr + b))
        keep = resid < max(6.0, float(np.median(resid)) * 3.0)
        if keep.sum() >= 5:
            a, b = np.polyfit(ys_arr[keep], v[keep], 1)
        bg[:, ch_i] = a * all_y + b

    return bg, np.linalg.norm(arr - bg[:, None, :], axis=2)


def _compute_bg_diff(arr: np.ndarray) -> np.ndarray:
    """Compute per-pixel Euclidean color distance from the robustly fitted vertical bg gradient."""
    _bg, diff = _estimate_bg_and_diff(arr)
    return diff


def _detect_board_with_mask(
    mask: np.ndarray,
    H: int,
    W: int,
    row_thresh: float = 0.10,
    col_thresh: float = 0.12,
) -> tuple[tuple[int, int, int, int], tuple[int, int, int, int] | None] | None:
    row_frac = mask.mean(axis=1)
    bands = _find_runs(row_frac > row_thresh, min_len=max(16, int(H * 0.04)), merge_gap=max(6, int(H * 0.015)))
    if not bands:
        return None

    # Score candidate (band, col_run) pairs by area * squareness so wide thin buttons
    # (like "Submit", ~4.7:1) never beat the square game board.
    best_cand = None
    best_score = -1.0
    for by0_i, by1_i in bands:
        bh_i = by1_i - by0_i
        if bh_i < max(40, int(H * 0.15)):
            continue
        col_frac = mask[by0_i:by1_i, :].mean(axis=0)
        col_runs = _find_runs(col_frac > col_thresh, min_len=max(60, int(W * 0.12)), merge_gap=max(10, int(W * 0.02)))
        for bx0_i, bx1_i in col_runs:
            bw_i = bx1_i - bx0_i
            # Expand vertically inside [bx0_i, bx1_i] before scoring squareness
            full_col = mask[:, bx0_i:bx1_i].mean(axis=1)
            ry_all = _find_runs(full_col > 0.05, min_len=10, merge_gap=min(28, max(12, int(H * 0.045))))
            ey0, ey1 = by0_i, by1_i
            if ry_all:
                overlapping = [r for r in ry_all if r[1] > by0_i and r[0] < by1_i]
                if overlapping:
                    ey0, ey1 = overlapping[0][0], overlapping[-1][1]
            # Tighten horizontally inside [ey0, ey1]
            sub = mask[ey0:ey1, bx0_i:bx1_i]
            rx = _find_runs(sub.mean(axis=0) > min(col_thresh, 0.08), min_len=10, merge_gap=min(20, max(10, int(W * 0.03))))
            ex0, ex1 = (bx0_i + rx[0][0], bx0_i + rx[-1][1]) if rx else (bx0_i, bx1_i)
            ew, eh = ex1 - ex0, ey1 - ey0
            if ew < 40 or eh < 40:
                continue
            aspect = ew / eh
            if aspect < 0.65 or aspect > 1.50:
                continue
            sq = min(aspect, 1.0 / aspect)
            score = (ew * eh) * (sq ** 2.0)
            if score > best_score:
                best_score = score
                best_cand = (ex0, ey0, ex1, ey1)

    if best_cand is None:
        return None
    bx0, by0, bx1, by1 = best_cand

    # Locate rack strip strictly below the board (always check at standard density so pale noise stays out)
    rack_bbox = None
    rack_bands = _find_runs(row_frac > 0.10, min_len=max(16, int(H * 0.04)), merge_gap=max(6, int(H * 0.015)))
    below_bands = [b for b in rack_bands if b[0] >= by1 - 4]
    if below_bands:
        ry0, ry1 = max(below_bands, key=lambda b: (b[1] - b[0]) * float(row_frac[b[0]:b[1]].mean()))
        rcols = _find_runs(mask[ry0:ry1, :].mean(axis=0) > 0.15, min_len=max(20, int(W * 0.05)), merge_gap=max(8, int(W * 0.02)))
        if rcols:
            rack_bbox = (rcols[0][0], ry0, rcols[-1][1], ry1)

    return (bx0, by0, bx1, by1), rack_bbox


def _detect_board_and_rack(arr: np.ndarray) -> tuple[tuple[int, int, int, int], tuple[int, int, int, int] | None]:
    """Locate board bbox (x0, y0, x1, y1) and rack strip bbox (x0, y0, x1, y1).

    Prefers pixels darker than the vertical background gradient so pale translucent
    watermarks (e.g., strawberries, molasses jars) are completely ignored; tries a lower
    density threshold when few/no multipliers are present, then falls back to unsigned
    color distance for dark-mode themes.
    """
    H, W, _ = arr.shape
    bg, diff = _estimate_bg_and_diff(arr)
    bg_lum = 0.299 * bg[:, 0] + 0.587 * bg[:, 1] + 0.114 * bg[:, 2]
    lum = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]

    dark_mask = (bg_lum[:, None] - lum) > 15.0
    for r_th, c_th in ((0.10, 0.12), (0.05, 0.08)):
        res = _detect_board_with_mask(dark_mask, H, W, row_thresh=r_th, col_thresh=c_th)
        if res is not None:
            return res

    # Dark-mode / inverted theme fallback
    for r_th, c_th in ((0.10, 0.12), (0.05, 0.08)):
        fallback = _detect_board_with_mask(diff > 15.0, H, W, row_thresh=r_th, col_thresh=c_th)
        if fallback is not None:
            return fallback
    raise ValueError("Could not locate any game board region in screenshot.")


def _segment_grid_cells(
    arr: np.ndarray,
    board_bbox: tuple[int, int, int, int],
    rows: int = 4,
    cols: int = 4,
) -> list[list[tuple[int, int, int, int]]]:
    """Segment the inner grid of cells within board_bbox."""
    bx0, by0, bx1, by1 = board_bbox
    crop = arr[by0:by1, bx0:bx1]
    bh, bw, _ = crop.shape

    lum = 0.299 * crop[:, :, 0] + 0.587 * crop[:, :, 1] + 0.114 * crop[:, :, 2]
    row_edge = np.abs(np.diff(lum, axis=0, prepend=lum[:1, :])).mean(axis=1)
    col_edge = np.abs(np.diff(lum, axis=1, prepend=lum[:, :1])).mean(axis=0)

    def _find_inner_inset(edge: np.ndarray, size: int, default_frac: float) -> tuple[int, int]:
        lo = max(2, int(size * 0.03))
        hi = max(lo + 1, int(size * 0.09))
        left_peak = lo + int(np.argmax(edge[lo:hi]))
        right_peak = (size - hi) + int(np.argmax(edge[size - hi:size - lo]))
        if abs(left_peak - (size - right_peak)) <= int(size * 0.03):
            return left_peak, right_peak
        pad = int(round(size * default_frac))
        return pad, size - pad

    ix0, ix1 = _find_inner_inset(col_edge, bw, 0.055)
    iy0, iy1 = _find_inner_inset(row_edge, bh, 0.054)

    cell_w = (ix1 - ix0) / cols
    cell_h = (iy1 - iy0) / rows

    cells: list[list[tuple[int, int, int, int]]] = []
    for r in range(rows):
        row_cells = []
        for c in range(cols):
            x0 = bx0 + int(round(ix0 + c * cell_w))
            x1 = bx0 + int(round(ix0 + (c + 1) * cell_w))
            y0 = by0 + int(round(iy0 + r * cell_h))
            y1 = by0 + int(round(iy0 + (r + 1) * cell_h))
            row_cells.append((x0, y0, x1, y1))
        cells.append(row_cells)
    return cells


def _classify_multiplier_cell(
    arr: np.ndarray,
    cell_bbox: tuple[int, int, int, int],
    blank_color: np.ndarray,
) -> tuple[str, float, str]:
    """Return (mult_code, confidence, raw_ocr_text) where mult_code in {'', '2L', '3L', '2W', '3W'}."""
    x0, y0, x1, y1 = cell_bbox
    cw, ch = x1 - x0, y1 - y0
    # Crop well inside the inner rounded highlight border
    pad_x = min(max(2, int(cw * 0.16)), max(0, (cw - 2) // 2))
    pad_y = min(max(2, int(ch * 0.16)), max(0, (ch - 2) // 2))
    inner = arr[y0 + pad_y:y1 - pad_y, x0 + pad_x:x1 - pad_x]
    if inner.size == 0:
        return "", 0.0, ""

    cell_med = np.median(inner.reshape(-1, 3), axis=0)
    dist = float(np.linalg.norm(cell_med - blank_color))
    if dist < 16.0:
        return "", 1.0, ""
    # Pale translucent watermarks (e.g. strawberries) brighten blank cells; real multiplier tiles are darker
    cell_lum = float(0.299 * cell_med[0] + 0.587 * cell_med[1] + 0.114 * cell_med[2])
    blank_lum = float(0.299 * blank_color[0] + 0.587 * blank_color[1] + 0.114 * blank_color[2])
    if cell_lum > blank_lum + 6.0 and dist < 32.0:
        return "", 1.0, ""

    lum = 0.299 * inner[:, :, 0] + 0.587 * inner[:, :, 1] + 0.114 * inner[:, :, 2]
    fill_lum = float(np.median(lum))

    best_text = ""
    for thresh_delta in (32.0, 22.0, 42.0):
        text_mask = lum > (fill_lum + thresh_delta)
        if text_mask.mean() < 0.02 or text_mask.mean() > 0.50:
            continue
        canvas = _prepare_glyph(text_mask, target_height=160, pad=36)
        if canvas is None:
            continue
        raw = _run_tesseract(canvas, psm=6)
        cleaned = re.sub(r"[^A-Za-z0-9]", "", raw).lower()
        if not best_text and raw:
            best_text = raw.replace("\n", " ").strip()

        digit = None
        if "3" in cleaned:
            digit = "3"
        elif "2" in cleaned or "z" in cleaned:
            digit = "2"

        kind = None
        if any(k in cleaned for k in ("word", "wrd", "ord", "w0rd", "wor")):
            kind = "W"
        elif any(k in cleaned for k in ("letter", "latter", "leter", "etter", "lett", "ler", "tetter")):
            kind = "L"
        elif "w" in cleaned and "l" not in cleaned:
            kind = "W"
        elif "l" in cleaned and "w" not in cleaned:
            kind = "L"

        # If word/letter recognized but digit was misread (e.g. 'ax' or 'OX'),
        # run digit-only OCR on the top line of the glyph mask with whitelist "23".
        if kind and not digit:
            ys, xs = np.nonzero(text_mask)
            y0, y1 = int(ys.min()), int(ys.max()) + 1
            x0, x1 = int(xs.min()), int(xs.max()) + 1
            cropped = text_mask[y0:y1, x0:x1]
            row_has = cropped.any(axis=1)
            line_runs = _find_runs(row_has, min_len=3, merge_gap=1)
            if line_runs:
                top_line = cropped[line_runs[0][0]:line_runs[0][1], :]
                # Take the left portion (the digit, before 'x')
                t_ys, t_xs = np.nonzero(top_line)
                if t_xs.size > 0:
                    tx0, tx1 = int(t_xs.min()), int(t_xs.max()) + 1
                    col_runs = _find_runs(top_line[:, tx0:tx1].any(axis=0), min_len=2, merge_gap=1)
                    digit_crop = top_line[:, tx0 + col_runs[0][0]:tx0 + col_runs[0][1]] if col_runs else top_line
                    dcanvas = _prepare_glyph(digit_crop, target_height=140, pad=40)
                    if dcanvas is not None:
                        draw = _run_tesseract(dcanvas, psm=10, whitelist="23")
                        dclean = re.sub(r"[^23]", "", draw)
                        if dclean:
                            digit = dclean[0]

        if digit and kind:
            return f"{digit}{kind}", 0.95, raw.replace("\n", " ").strip()

    if dist >= 22.0:
        return "", 0.0, best_text
    return "", 0.8, best_text


def _segment_rack_tiles(arr: np.ndarray, rack_bbox: tuple[int, int, int, int]) -> list[tuple[int, int, int, int]]:
    """Segment individual square tiles from the rack strip, ignoring side circular buttons.

    Uses bright white letter centroids + median pitch when spacing is regular (theme-proof:
    works identically on vivid red, dark brown/molasses, blue, or grayscale tiles!).
    """
    rx0, ry0, rx1, ry1 = rack_bbox
    strip = arr[ry0:ry1, rx0:rx1]
    sh, sw, _ = strip.shape

    sat = strip.max(axis=2) - strip.min(axis=2)
    tile_mask = sat > max(80.0, float(np.percentile(sat, 60)) * 0.6)
    if tile_mask.mean() < 0.12:
        diff = _compute_bg_diff(strip)
        tile_mask = diff > 25.0

    # Side buttons (shuffle/undo) are separated from the main rack by a clear horizontal gap
    col_frac = tile_mask.mean(axis=0)
    clusters = _find_runs(col_frac > 0.45, min_len=max(16, int(sh * 0.35)), merge_gap=max(3, int(sh * 0.08)))
    if not clusters:
        return []

    cx0, cx1 = max(clusters, key=lambda c: c[1] - c[0])
    rack_slice = tile_mask[:, cx0:cx1]
    y_runs = _find_runs(rack_slice.mean(axis=1) > 0.45, min_len=max(20, int(sh * 0.4)), merge_gap=4)
    if not y_runs:
        return []
    ty0, ty1 = y_runs[0][0], y_runs[-1][1]
    tile_h = ty1 - ty0
    rack_w = cx1 - cx0

    # Find bright white central letters inside the rack cluster (works on any dark/saturated tile!)
    rack_arr = strip[ty0:ty1, cx0:cx1]
    rlum = 0.299 * rack_arr[:, :, 0] + 0.587 * rack_arr[:, :, 1] + 0.114 * rack_arr[:, :, 2]
    rsat = rack_arr.max(axis=2) - rack_arr.min(axis=2)
    lband_y0, lband_y1 = int(tile_h * 0.20), int(tile_h * 0.94)
    letter_band = (rlum[lband_y0:lband_y1, :] > 205) & (rsat[lband_y0:lband_y1, :] < 75)
    letter_runs = _find_runs(letter_band.any(axis=0), min_len=3, merge_gap=3)

    # Check if letter_runs form a clean, regularly spaced row of tiles
    # (prevents dark/thick outer rack frames from inflating tile_h and undercounting tiles!)
    if len(letter_runs) >= 3:
        centers = [0.5 * (a + b) for a, b in letter_runs]
        gaps = np.array([centers[i + 1] - centers[i] for i in range(len(centers) - 1)], dtype=np.float32)
        med_gap = float(np.median(gaps))
        # Regular spacing: every gap within ±25% of the median pitch and pitch looks tile-sized
        if med_gap >= 16.0 and np.all((gaps >= 0.75 * med_gap) & (gaps <= 1.25 * med_gap)):
            half = 0.5 * med_gap
            # Frame vertically so the full letter (including bottom serifs/bars like E, L, Z) fits cleanly
            lrow_runs = _find_runs(letter_band.any(axis=1), min_len=4, merge_gap=3)
            if lrow_runs:
                lr0, lr1 = lband_y0 + lrow_runs[0][0], lband_y0 + lrow_runs[-1][1]
                lh = max(1, lr1 - lr0)
                lmid = 0.5 * (lr0 + lr1)
                # Ensure generous top margin for point-value digit and bottom margin past letter bar
                v_ty0 = max(ty0, int(round(min(lmid - 0.56 * med_gap, lr0 - 0.45 * lh))))
                v_ty1 = min(ty1, int(round(max(lmid + 0.52 * med_gap, lr1 + 0.28 * lh))))
                if v_ty1 - v_ty0 >= 0.65 * med_gap:
                    ty0, ty1 = v_ty0, v_ty1
            tiles: list[tuple[int, int, int, int]] = []
            for ctr in centers:
                a = max(0, int(round(cx0 + ctr - half)))
                b = min(strip.shape[1], int(round(cx0 + ctr + half)))
                tiles.append((rx0 + a, ry0 + ty0, rx0 + b, ry0 + ty1))
            return tiles

    # Fallback: estimate tile count from width/height ratio
    est_n = max(1, int(round(rack_w / max(tile_h * 1.03, 1))))
    n_tiles = len(letter_runs) if (len(letter_runs) >= 2 and abs(len(letter_runs) - est_n) <= 1) else est_n

    step = rack_w / n_tiles
    tiles = []
    for k in range(n_tiles):
        a = int(round(cx0 + k * step))
        b = int(round(cx0 + (k + 1) * step))
        tiles.append((rx0 + a, ry0 + ty0, rx0 + b, ry0 + ty1))
    return tiles


def _extract_letter_mask(arr: np.ndarray, tile_bbox: tuple[int, int, int, int]) -> np.ndarray:
    """Extract clean boolean mask of the main white letter on a tile."""
    x0, y0, x1, y1 = tile_bbox
    tile = arr[y0:y1, x0:x1]
    th, tw, _ = tile.shape
    lpatch = tile[int(th * 0.20):int(th * 0.96), int(tw * 0.10):int(tw * 0.88)]
    if lpatch.size == 0:
        return np.zeros((1, 1), dtype=bool)
    lp_lum = 0.299 * lpatch[:, :, 0] + 0.587 * lpatch[:, :, 1] + 0.114 * lpatch[:, :, 2]
    lp_sat = lpatch.max(axis=2) - lpatch.min(axis=2)
    mask = (lp_lum > 215) & (lp_sat < 65)
    if mask.mean() < 0.025:
        mask = (lp_lum > 185) & (lp_sat < 95)
    if mask.mean() < 0.02:
        med_c = np.median(lpatch.reshape(-1, 3), axis=0)
        mask = np.linalg.norm(lpatch - med_c, axis=2) > 65
    return mask


def _extract_value_mask(arr: np.ndarray, tile_bbox: tuple[int, int, int, int]) -> np.ndarray:
    """Extract clean boolean mask of the tiny point value digit in the tile's top-right corner."""
    x0, y0, x1, y1 = tile_bbox
    tile = arr[y0:y1, x0:x1]
    th, tw, _ = tile.shape
    # Avoid row 0..3% (glossy top bevel) and below 24% (top of main letter)
    vy0, vy1 = max(2, int(th * 0.05)), max(12, int(th * 0.24))
    vx0, vx1 = int(tw * 0.64), int(tw * 0.92)
    vp = tile[vy0:vy1, vx0:vx1]
    if vp.size == 0:
        return np.zeros((1, 1), dtype=bool)
    vl = 0.299 * vp[:, :, 0] + 0.587 * vp[:, :, 1] + 0.114 * vp[:, :, 2]
    vmed = float(np.median(vl))
    light_mask = vl > (vmed + 25.0)
    dark_mask = vl < (vmed - 28.0)
    # Daily Word Griddle uses crisp white digits on red tiles
    return light_mask if light_mask.sum() >= 3 else dark_mask


def _ocr_rack(arr: np.ndarray, tile_bboxes: list[tuple[int, int, int, int]]) -> list[dict]:
    """Read letters and point values across all rack tiles using fast batched single-line OCR."""
    if not tile_bboxes:
        return []

    letter_masks = [_extract_letter_mask(arr, tb) for tb in tile_bboxes]
    value_masks = [_extract_value_mask(arr, tb) for tb in tile_bboxes]

    # Fast path: stitch all letters into ONE line (uniform scale/baseline, ~0.2s total!)
    letters: list[str] = []
    line_img = _stitch_masks_line(letter_masks, target_height=110, pad=36, gap=44)
    if line_img is not None:
        for psm in (8, 7, 6):
            raw_line = _run_tesseract(line_img, psm=psm, whitelist="ABCDEFGHIJKLMNOPQRSTUVWXYZ")
            cleaned = re.sub(r"[^A-Z]", "", raw_line.upper())
            if len(cleaned) == len(tile_bboxes):
                letters = list(cleaned)
                break

    # Per-tile fallback only if batched line length mismatched
    confs: list[float] = []
    if len(letters) != len(tile_bboxes):
        letters = []
        for lm in letter_masks:
            canvas = _prepare_glyph(lm, target_height=140, pad=44)
            if canvas is None:
                letters.append("?")
                confs.append(0.0)
                continue
            ys, xs = np.nonzero(lm)
            aspect = (int(xs.max() - xs.min() + 1)) / max(int(ys.max() - ys.min() + 1), 1)
            out = _run_tesseract(canvas, psm=10, whitelist="ABCDEFGHIJKLMNOPQRSTUVWXYZ")
            cleaned = re.sub(r"[^A-Z]", "", out.upper())
            ch = cleaned[0] if cleaned else "?"
            if aspect < 0.42 and ch in ("?", "J", "L", "T", "F", "H"):
                ch = "I"
            letters.append(ch)
            confs.append(0.9 if ch != "?" else 0.0)
    else:
        confs = [0.95] * len(tile_bboxes)

    # Fast batched OCR for top-right point values (preserve multi-digit tokens like "10")
    raw_vals: list[str] = [""] * len(tile_bboxes)
    vline_img = _stitch_masks_line(value_masks, target_height=90, pad=30, gap=48)
    if vline_img is not None:
        raw_vline = _run_tesseract(vline_img, psm=7, whitelist="0123456789 ")
        tokens = re.findall(r"\d+", raw_vline)
        if len(tokens) == len(tile_bboxes):
            raw_vals = tokens
        else:
            joined = "".join(tokens)
            if len(joined) == len(tile_bboxes):
                raw_vals = list(joined)

    items: list[dict] = []
    for i, letter in enumerate(letters):
        raw_v = raw_vals[i]
        default_val = WWF_VALUES.get(letter, 1)
        if raw_v.isdigit():
            v_int = int(raw_v)
            if 1 <= v_int <= 20:
                val = v_int
            else:
                val = default_val
        else:
            val = default_val
        items.append({
            "letter": letter,
            "value": val,
            "confidence": round(confs[i], 2),
            "raw_value_ocr": raw_v,
        })
    return items


def _make_overlay_data_url(
    img: Image.Image,
    board_bbox: tuple[int, int, int, int],
    cells: list[list[tuple[int, int, int, int]]],
    multipliers: list[list[str]],
    rack_bbox: tuple[int, int, int, int] | None,
    tile_bboxes: list[tuple[int, int, int, int]],
    rack_items: list[dict],
) -> str:
    """Draw detection boxes onto a resized copy of the screenshot and return PNG data URL."""
    overlay = img.convert("RGB").copy()
    draw = ImageDraw.Draw(overlay)

    draw.rectangle(board_bbox, outline=(22, 163, 74), width=3)
    for r, row in enumerate(cells):
        for c, bbox in enumerate(row):
            m = multipliers[r][c]
            color = (37, 99, 235) if m else (100, 116, 139)
            draw.rectangle(bbox, outline=color, width=3 if m else 1)
            if m:
                draw.rectangle((bbox[0] + 2, bbox[1] + 2, bbox[0] + 34, bbox[1] + 20), fill=(37, 99, 235))
                draw.text((bbox[0] + 6, bbox[1] + 4), m, fill=(255, 255, 255))

    if rack_bbox:
        draw.rectangle(rack_bbox, outline=(217, 119, 6), width=2)
    for bbox, item in zip(tile_bboxes, rack_items):
        ok = item["letter"] != "?" and item["confidence"] >= 0.5
        color = (22, 163, 74) if ok else (220, 38, 38)
        draw.rectangle(bbox, outline=color, width=2)
        label = f"{item['letter']}{item['value']}"
        top = max(0, bbox[1] - 18)
        draw.rectangle((bbox[0], top, bbox[0] + 30, top + 18), fill=color)
        draw.text((bbox[0] + 4, top + 2), label, fill=(255, 255, 255))

    max_w = 880
    if overlay.width > max_w:
        nh = int(round(overlay.height * (max_w / overlay.width)))
        overlay = overlay.resize((max_w, nh), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    overlay.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/png;base64,{b64}"


def parse_screenshot(image_source: str | Path | bytes, rows: int = 4, cols: int = 4) -> dict:
    """Parse a Daily Word Griddle screenshot and return structured board & rack data."""
    if isinstance(image_source, (bytes, bytearray)):
        img = Image.open(io.BytesIO(image_source))
    else:
        img = Image.open(image_source)
    img = ImageOps.exif_transpose(img).convert("RGB")
    if img.width * img.height > 25_000_000:
        raise ValueError("Screenshot resolution exceeds 25 megapixels.")

    arr = np.array(img, dtype=np.float32)
    board_bbox, rack_bbox = _detect_board_and_rack(arr)
    cells = _segment_grid_cells(arr, board_bbox, rows=rows, cols=cols)

    cell_meds = []
    for r in range(rows):
        for c in range(cols):
            x0, y0, x1, y1 = cells[r][c]
            cw, ch = x1 - x0, y1 - y0
            px = min(int(cw * 0.16), max(0, (cw - 2) // 2))
            py = min(int(ch * 0.16), max(0, (ch - 2) // 2))
            inner = arr[y0 + py:y1 - py, x0 + px:x1 - px]
            if inner.size > 0:
                cell_meds.append(np.median(inner.reshape(-1, 3), axis=0))
    if not cell_meds:
        raise ValueError("Could not segment valid grid cells from screenshot.")
    blank_color = np.median(np.stack(cell_meds, axis=0), axis=0)

    multipliers: list[list[str]] = []
    warnings: list[str] = []
    for r in range(rows):
        mrow: list[str] = []
        for c in range(cols):
            code, conf, raw = _classify_multiplier_cell(arr, cells[r][c], blank_color)
            mrow.append(code)
            if conf < 0.5:
                warnings.append(f"Uncertain multiplier at row {r + 1}, col {c + 1} (OCR: '{raw}') — please verify.")
        multipliers.append(mrow)

    tile_bboxes: list[tuple[int, int, int, int]] = []
    rack_items: list[dict] = []
    if rack_bbox is not None:
        tile_bboxes = _segment_rack_tiles(arr, rack_bbox)
        rack_items = _ocr_rack(arr, tile_bboxes)
        for idx, item in enumerate(rack_items):
            if item["letter"] == "?" or item["confidence"] < 0.5:
                warnings.append(f"Uncertain letter on rack tile #{idx + 1} ('{item['letter']}') — please verify.")
    else:
        warnings.append("Could not detect the tile rack below the board — please enter letters manually.")

    overlay_url = _make_overlay_data_url(img, board_bbox, cells, multipliers, rack_bbox, tile_bboxes, rack_items)

    return {
        "rows": rows,
        "cols": cols,
        "multipliers": multipliers,
        "rack": rack_items,
        "rack_letters": "".join(item["letter"] for item in rack_items),
        "warnings": warnings,
        "image_size": [img.width, img.height],
        "board_bbox": list(board_bbox),
        "rack_bbox": list(rack_bbox) if rack_bbox else None,
        "overlay": overlay_url,
    }


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: python3 solver/screenshot_parser.py <image_path> [rows] [cols]", file=sys.stderr)
        sys.exit(1)
    rows = int(sys.argv[2]) if len(sys.argv) >= 3 else 4
    cols = int(sys.argv[3]) if len(sys.argv) >= 4 else 4
    result = parse_screenshot(sys.argv[1], rows=rows, cols=cols)
    result.pop("overlay", None)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
