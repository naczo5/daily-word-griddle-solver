<img src="assets/icon.svg" width="64" height="64" alt="">

# Daily Word Griddle Solver

An exact mathematical solver for **Daily Word Griddle** available in **two modes**:

1. **100% Static Web App (GitHub Pages ready — [`docs/`](docs/))**
   - Pure JavaScript exact branch-and-bound solver running in a Web Worker (same node count & proof as C++, ~0.5 s on 4×4)
   - Client-side screenshot OCR via HTML5 Canvas + Tesseract.js (nothing uploaded)
   - Client-side `.lxd` / `.txt` dictionary loader — drop your own `UKNA.lxd` (CSW24) privately in your browser
   - Ships compact public word lists (`twl06_2to6.txt`, `enable1_2to6.txt`, 368 KB total)
   - Score-first spoiler gate with animated score rolling, celebration burst, staggered tile drop-ins, and word-by-word score tally

2. **Local Native App (`python3 app.py`)**
   - Compiled C++17 solver (`solver/solver.cpp`, ~135 ms on 4×4)
   - System Tesseract OCR (`solver/screenshot_parser.py`, ~5 s)
   - Loads local `data/csw24.txt` (gitignored so copyrighted Collins CSW24 isn't pushed publicly)

## Quick Start (GitHub Pages)

In your GitHub repository settings: **Settings → Pages → Source: Deploy from a branch → `main` / `/docs`**.

Or preview locally with any static server:
```bash
python3 -m http.server -d docs 8080
```

## Quick Start (Local Native App)

```bash
# 1. Compile the C++ solver
g++ -O3 -std=c++17 solver/solver.cpp -o solver/solver

# 2. (Optional) Decode your own UKNA.lxd (CSW24)
python3 scripts/decode_lxd.py path/to/UKNA.lxd data/csw24.txt

# 3. Launch the local server
python3 app.py
```

Then open [http://127.0.0.1:8765](http://127.0.0.1:8765).

## Dictionaries

- **Bundled out of the box**:
  - **Words With Friends (default)** — `NWL2023` (196,601 words) merged with the 119 official Words With Friends 2-letter words (including `IO`, `OK`, `DA`, `DI`, `EE`, `EO`, `EW`, `FI`, `FU`, `GI`, `JA`, `JE`, `OO`, `OU`, `PO`, `TE`, `VU`, `WO`, `YI`). Accepts `IO`, `LAH`, `OK`, `UTE` and rejects `LUSK` — matches Daily Word Griddle's live validation and hits **102** out of the box!
  - **TWL06** ([gist](https://gist.github.com/deostroll/7693b6f3d48b44a89ee5f57bf750bd32)) — 2006 North American tournament word list
  - **ENABLE1** ([`dolph/dictionary`](https://github.com/dolph/dictionary)) — open word list, base of classic Words With Friends
- **CSW24 (`UKNA.lxd`, optional — not recommended)**:
  - You can optionally load **Collins Word List 2024 for LeXpert** from the [official Collins Scrabble Tools page](https://scrabble.collinsdictionary.com/tools/), though it is **not recommended** for Daily Word Griddle because it includes international Collins words that the game rejects (e.g., `LUSK` on Dec 22, 2026).
  - If you do try a custom dictionary and a word is rejected in-game, click **×** on its word card to exclude it and re-solve automatically.

*(CSW24 is excluded from git because it is licensed by HarperCollins.)*

## Verification (Dec 22, 2026 Board)

- **Rack**: `K(5) I(1) L(2) T(1) S(1) H(3) O(1) E(1) U(2) A(1)` (Words With Friends values)
- **Multipliers**: `(0,1) 2×W`, `(0,3) 3×L`, `(1,2) 2×L`, `(3,1) 3×L`
- **Proven Optimal Score (default WWF = NWL2023 + 119 2-letter)**: **102** (ceiling bound: 104, **100% valid in-game**)
  - `#1`: `LEK(36) + UTA(5) + IS(2) + OH(10) + IO(2) + LUSH(28) + ET(3) + KA(16)` = **102**
- **TWL06 / ENABLE1**: **100** (missing `IO`, `LAH`, `OK`)
