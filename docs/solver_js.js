/* Exact branch-and-bound Daily Word Griddle solver in pure JavaScript.
 * Uses flat typed arrays (Int32Array / Uint8Array) for near-native speed in browser & Node.
 */
(function (root) {
  "use strict";

  const WWF_VALUES = {
    A: 1, B: 4, C: 4, D: 2, E: 1, F: 4, G: 3, H: 3, I: 1,
    J: 10, K: 5, L: 2, M: 4, N: 2, O: 1, P: 4, Q: 10, R: 1,
    S: 1, T: 1, U: 2, V: 5, W: 4, X: 8, Y: 3, Z: 10,
  };

  const SCRABBLE_VALUES = {
    A: 1, B: 3, C: 3, D: 2, E: 1, F: 4, G: 2, H: 4, I: 1,
    J: 8, K: 5, L: 1, M: 3, N: 1, O: 1, P: 3, Q: 10, R: 1,
    S: 1, T: 1, U: 1, V: 4, W: 4, X: 8, Y: 4, Z: 10,
  };

  const MULT_MAP = {
    "": [1, 1],
    "1X": [1, 1],
    "2L": [2, 1],
    "3L": [3, 1],
    "2W": [1, 2],
    "3W": [1, 3],
  };

  const DR = [-1, 1, 0, 0];
  const DC = [0, 0, -1, 1];

  function solvePuzzleJS(params) {
    const t0 = performance.now();
    const multInput = params.multipliers;
    const R = multInput.length;
    const C = R > 0 ? multInput[0].length : 0;
    if (R < 2 || R > 8 || C < 2 || C > 8) {
      throw new Error("Grid dimensions must be between 2x2 and 8x8.");
    }
    const NCELLS = R * C;

    const cleanedRack = String(params.rack || "").toUpperCase().replace(/[^A-Z]/g, "");
    if (!cleanedRack) {
      throw new Error("Rack must contain at least one letter (A-Z).");
    }
    if (cleanedRack.length > 64) {
      throw new Error("Rack cannot exceed 64 tiles.");
    }

    const baseMap = params.value_preset === "scrabble" ? SCRABBLE_VALUES : WWF_VALUES;
    const VAL = new Int32Array(26);
    for (let i = 0; i < 26; i++) {
      const ch = String.fromCharCode(65 + i);
      VAL[i] = baseMap[ch];
    }
    if (params.tile_values) {
      for (const [k, v] of Object.entries(params.tile_values)) {
        const ku = String(k).toUpperCase();
        if (ku.length === 1 && ku >= "A" && ku <= "Z") {
          const n = Number(v);
          if (Number.isFinite(n)) {
            VAL[ku.charCodeAt(0) - 65] = Math.max(0, Math.min(100, Math.round(n)));
          }
        }
      }
    }

    const minWordLen = Math.max(2, Math.min(Math.max(R, C), Number(params.min_word_len) || 2));
    const requireConnected = params.require_connected !== false;
    const requireAllTiles = Boolean(params.require_all_tiles);
    const allTilesBonus = Math.max(0, Math.min(500, Math.round(Number(params.all_tiles_bonus) || 0)));
    const wordMultMode = params.word_mult_mode === "additive" ? 1 : 0;
    const topK = Math.max(1, Math.min(50, Math.round(Number(params.top_k) || 5)));
    const timeLimitMs = Math.max(500, Math.min(60000, Number(params.time_limit_ms) || 15000));

    const normMults = [];
    const LM = new Int32Array(NCELLS);
    const WM = new Int32Array(NCELLS);
    for (let r = 0; r < R; r++) {
      if (!Array.isArray(multInput[r]) || multInput[r].length !== C) {
        throw new Error("All rows in multipliers grid must have the same length.");
      }
      const normRow = [];
      for (let c = 0; c < C; c++) {
        let code = String(multInput[r][c] || "").trim().toUpperCase();
        if (!Object.prototype.hasOwnProperty.call(MULT_MAP, code)) code = "";
        normRow.push(code === "1X" ? "" : code);
        const [lm, wm] = MULT_MAP[code];
        LM[r * C + c] = lm;
        WM[r * C + c] = wm;
      }
      normMults.push(normRow);
    }

    const rack = new Int32Array(26);
    for (let i = 0; i < cleanedRack.length; i++) {
      rack[cleanedRack.charCodeAt(i) - 65]++;
    }
    const totalTiles = cleanedRack.length;

    const activeLetters = [];
    for (let i = 0; i < 26; i++) {
      if (rack[i] > 0) activeLetters.push(i);
    }
    activeLetters.sort((a, b) => (VAL[a] !== VAL[b] ? VAL[b] - VAL[a] : a - b));
    const numActive = activeLetters.length;

    const combineWm = (cur, wm) => {
      if (wm <= 1) return cur;
      return wordMultMode === 0 ? cur * wm : cur + wm - 1;
    };

    // Upper-bound multipliers per cell
    const rowWmUb = new Int32Array(R);
    const colWmUb = new Int32Array(C);
    for (let r = 0; r < R; r++) {
      let m = 1;
      for (let c = 0; c < C; c++) m = combineWm(m, WM[r * C + c]);
      rowWmUb[r] = m;
    }
    for (let c = 0; c < C; c++) {
      let m = 1;
      for (let r = 0; r < R; r++) m = combineWm(m, WM[r * C + c]);
      colWmUb[c] = m;
    }
    const cellUbMult = new Int32Array(NCELLS);
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        const idx = r * C + c;
        cellUbMult[idx] = LM[idx] * (rowWmUb[r] + colWmUb[c]);
      }
    }

    const suffixCellMults = new Array(NCELLS + 1);
    const suffixCellCnt = new Int32Array(NCELLS + 1);
    for (let p = 0; p <= NCELLS; p++) {
      const ms = [];
      for (let i = p; i < NCELLS; i++) ms.push(cellUbMult[i]);
      ms.sort((a, b) => b - a);
      suffixCellMults[p] = Int32Array.from(ms);
      suffixCellCnt[p] = ms.length;
    }

    // Build flat typed-array Trie containing only playable words from rack
    const maxWLen = Math.max(R, C);
    let trieCap = 2048;
    let trieSize = 1;
    let trieCh = new Int32Array(trieCap * 26).fill(-1);
    let trieWord = new Uint8Array(trieCap);

    const growTrie = () => {
      trieCap *= 2;
      const nch = new Int32Array(trieCap * 26).fill(-1);
      nch.set(trieCh);
      trieCh = nch;
      const nw = new Uint8Array(trieCap);
      nw.set(trieWord);
      trieWord = nw;
    };

    const wordList = params.words || [];
    const cnt = new Int32Array(26);
    let playableWords = 0;
    for (let wi = 0; wi < wordList.length; wi++) {
      const raw = wordList[wi];
      const wl = raw.length;
      if (wl < minWordLen || wl > maxWLen) continue;
      let ok = true;
      cnt.fill(0);
      for (let i = 0; i < wl; i++) {
        const code = raw.charCodeAt(i);
        const idx = code >= 97 ? code - 97 : code - 65;
        if (idx < 0 || idx > 25) { ok = false; break; }
        cnt[idx]++;
        if (cnt[idx] > rack[idx]) { ok = false; break; }
      }
      if (!ok) continue;
      let u = 0;
      for (let i = 0; i < wl; i++) {
        const code = raw.charCodeAt(i);
        const idx = code >= 97 ? code - 97 : code - 65;
        const off = u * 26 + idx;
        let next = trieCh[off];
        if (next === -1) {
          if (trieSize >= trieCap) growTrie();
          next = trieSize++;
          trieCh[off] = next;
        }
        u = next;
      }
      trieWord[u] = 1;
      playableWords++;
    }

    // Active-letter-indexed transitions make inner DFS loop super compact in V8
    const activeCh = new Int32Array(trieSize * numActive);
    for (let u = 0; u < trieSize; u++) {
      const srcBase = u * 26;
      const dstBase = u * numActive;
      for (let ai = 0; ai < numActive; ai++) {
        activeCh[dstBase + ai] = trieCh[srcBase + activeLetters[ai]];
      }
    }

    const board = new Int32Array(NCELLS).fill(-1);
    const colNode = new Int32Array(C);
    const colLen = new Int32Array(C);
    const inWord = new Uint8Array(NCELLS);
    const vis = new Uint8Array(NCELLS);
    const qr = new Int32Array(NCELLS);
    const qc = new Int32Array(NCELLS);
    const remVals = new Int32Array(NCELLS);

    let solutions = [];
    let bestScore = -1;
    let pruneFloor = 0;
    let timedOut = false;
    let nodesVisited = 0;

    const currentCutoff = () =>
      solutions.length >= topK ? Math.max(pruneFloor, solutions[solutions.length - 1].score) : pruneFloor;

    const computeUb = (pos, optScore, remTiles) => {
      let ub = optScore;
      const remCells = NCELLS - pos;
      if (remTiles > 0 && remCells > 0) {
        const cap = suffixCellCnt[pos];
        let nv = 0;
        for (let i = 0; i < numActive && nv < cap; i++) {
          const l = activeLetters[i];
          const cl = rack[l];
          const lv = VAL[l];
          for (let k = 0; k < cl && nv < cap; k++) remVals[nv++] = lv;
        }
        const mults = suffixCellMults[pos];
        for (let i = 0; i < nv; i++) ub += remVals[i] * mults[i];
      }
      if (allTilesBonus > 0 && remTiles <= remCells) {
        ub += allTilesBonus;
      }
      return ub;
    };

    const insertSolution = (sc, used, conn) => {
      const g = new Int32Array(board);
      // Deduplicate identical grids
      for (let i = 0; i < solutions.length; i++) {
        const s = solutions[i];
        if (s.score !== sc) continue;
        let same = true;
        for (let k = 0; k < NCELLS; k++) {
          if (s.grid[k] !== g[k]) { same = false; break; }
        }
        if (same) return;
      }
      solutions.push({ score: sc, tiles_used: used, connected: conn, grid: g });
      solutions.sort((a, b) => {
        if (a.score !== b.score) return b.score - a.score;
        if (a.tiles_used !== b.tiles_used) return b.tiles_used - a.tiles_used;
        for (let k = 0; k < NCELLS; k++) {
          if (a.grid[k] !== b.grid[k]) return a.grid[k] - b.grid[k];
        }
        return 0;
      });
      if (solutions.length > topK) solutions.length = topK;
      if (sc > bestScore) bestScore = sc;
    };

    const scoreExact = (used) => {
      if (used === 0) return null;
      if (requireAllTiles && used !== totalTiles) return null;
      inWord.fill(0);
      let score = 0;
      let wordCount = 0;

      for (let r = 0; r < R; r++) {
        const rowOff = r * C;
        let c = 0;
        while (c < C) {
          if (board[rowOff + c] === -1) { c++; continue; }
          let c2 = c;
          while (c2 < C && board[rowOff + c2] !== -1) c2++;
          const len = c2 - c;
          if (len >= 2) {
            if (len < minWordLen) return null;
            let s = 0;
            let m = 1;
            for (let k = c; k < c2; k++) {
              const idx = rowOff + k;
              s += VAL[board[idx]] * LM[idx];
              m = combineWm(m, WM[idx]);
              inWord[idx] = 1;
            }
            score += s * m;
            wordCount++;
          }
          c = c2;
        }
      }

      for (let c = 0; c < C; c++) {
        let r = 0;
        while (r < R) {
          if (board[r * C + c] === -1) { r++; continue; }
          let r2 = r;
          while (r2 < R && board[r2 * C + c] !== -1) r2++;
          const len = r2 - r;
          if (len >= 2) {
            if (len < minWordLen) return null;
            let s = 0;
            let m = 1;
            for (let k = r; k < r2; k++) {
              const idx = k * C + c;
              s += VAL[board[idx]] * LM[idx];
              m = combineWm(m, WM[idx]);
              inWord[idx] = 1;
            }
            score += s * m;
            wordCount++;
          }
          r = r2;
        }
      }

      if (wordCount === 0) return null;
      let fr = -1;
      let fc = -1;
      for (let r = 0; r < R; r++) {
        for (let c = 0; c < C; c++) {
          const idx = r * C + c;
          if (board[idx] !== -1) {
            if (inWord[idx] === 0) return null;
            if (fr === -1) { fr = r; fc = c; }
          }
        }
      }

      vis.fill(0);
      let qh = 0;
      let qt = 0;
      qr[qt] = fr;
      qc[qt] = fc;
      qt++;
      vis[fr * C + fc] = 1;
      let seen = 0;
      while (qh < qt) {
        const rr = qr[qh];
        const cc = qc[qh];
        qh++;
        seen++;
        for (let d = 0; d < 4; d++) {
          const nr = rr + DR[d];
          const nc = cc + DC[d];
          if (nr >= 0 && nr < R && nc >= 0 && nc < C) {
            const nidx = nr * C + nc;
            if (board[nidx] !== -1 && vis[nidx] === 0) {
              vis[nidx] = 1;
              qr[qt] = nr;
              qc[qt] = nc;
              qt++;
            }
          }
        }
      }
      const conn = seen === used;
      if (requireConnected && !conn) return null;
      if (used === totalTiles) score += allTilesBonus;
      return { score, conn };
    };

    const dfs = (pos, used, rNode, rLen, optScore) => {
      if ((nodesVisited & 65535) === 0 && nodesVisited > 0) {
        if (performance.now() - t0 >= timeLimitMs) {
          timedOut = true;
          return;
        }
      }
      nodesVisited++;

      const remTiles = totalTiles - used;
      const remCells = NCELLS - pos;
      if (requireAllTiles && remTiles > remCells) return;
      if (computeUb(pos, optScore, remTiles) < currentCutoff()) return;

      if (pos === NCELLS) {
        for (let c = 0; c < C; c++) {
          if (colLen[c] >= 2 && (colLen[c] < minWordLen || trieWord[colNode[c]] === 0)) return;
        }
        const res = scoreExact(used);
        if (res && res.score >= currentCutoff()) {
          insertSolution(res.score, used, res.conn);
        }
        return;
      }

      const r = (pos / C) | 0;
      const c = pos % C;
      if (c === 0) { rNode = 0; rLen = 0; }

      // Option 1: place tile (highest value first to raise cutoff quickly)
      if (remTiles > 0) {
        const savedCn = colNode[c];
        const savedCl = colLen[c];
        const rBase = rNode * numActive;
        const cBase = savedCn * numActive;
        const nrLen = rLen + 1;
        const ncLen = savedCl + 1;
        const ubMult = cellUbMult[pos];

        const blockShortH = nrLen >= 2 && nrLen < minWordLen && C - 1 - c < minWordLen - nrLen;
        const blockShortV = ncLen >= 2 && ncLen < minWordLen && R - 1 - r < minWordLen - ncLen;
        const blockCorner = c === C - 1 && r === R - 1 && nrLen === 1 && ncLen === 1;

        if (!blockShortH && !blockShortV && !blockCorner) {
          for (let i = 0; i < numActive; i++) {
            const l = activeLetters[i];
            if (rack[l] === 0) continue;
            const nrn = activeCh[rBase + i];
            if (nrn === -1) continue;
            const ncn = activeCh[cBase + i];
            if (ncn === -1) continue;

            if (c === C - 1 && nrLen >= 2 && (nrLen < minWordLen || trieWord[nrn] === 0)) continue;
            if (r === R - 1 && ncLen >= 2 && (ncLen < minWordLen || trieWord[ncn] === 0)) continue;

            rack[l]--;
            board[pos] = l;
            colNode[c] = ncn;
            colLen[c] = ncLen;
            dfs(pos + 1, used + 1, nrn, nrLen, optScore + VAL[l] * ubMult);
            colNode[c] = savedCn;
            colLen[c] = savedCl;
            rack[l]++;
            if (timedOut) { board[pos] = -1; return; }
          }
          board[pos] = -1;
        }
      }

      // Option 2: leave empty
      let canEmpty = true;
      if (rLen >= 2 && (rLen < minWordLen || trieWord[rNode] === 0)) canEmpty = false;
      if (canEmpty && rLen === 1 && r === R - 1) canEmpty = false;
      if (canEmpty && rLen === 1 && R - 1 - r < minWordLen - 1 && colLen[c - 1] === 1) canEmpty = false;
      if (canEmpty && colLen[c] >= 2 && (colLen[c] < minWordLen || trieWord[colNode[c]] === 0)) canEmpty = false;
      if (canEmpty && colLen[c] === 1) {
        const prevRow = (r - 1) * C;
        const hasH = (c > 0 && board[prevRow + c - 1] !== -1) || (c + 1 < C && board[prevRow + c + 1] !== -1);
        if (!hasH) canEmpty = false;
      }

      if (canEmpty) {
        let adj = 0;
        if (rLen === 1) {
          const prevIdx = pos - 1;
          adj -= VAL[board[prevIdx]] * LM[prevIdx] * rowWmUb[r];
        }
        if (colLen[c] === 1) {
          const upIdx = pos - C;
          adj -= VAL[board[upIdx]] * LM[upIdx] * colWmUb[c];
        }
        const savedCn = colNode[c];
        const savedCl = colLen[c];
        board[pos] = -1;
        colNode[c] = 0;
        colLen[c] = 0;
        dfs(pos + 1, used, 0, 0, optScore + adj);
        colNode[c] = savedCn;
        colLen[c] = savedCl;
      }
    };

    const maxUb = computeUb(0, 0, totalTiles);
    let optimalProven = false;
    let phase2Timeout = false;
    const floorStep = Math.max(8, Math.floor(maxUb / 10));
    let curFloor = Math.max(0, maxUb - floorStep);
    let lastComplete = [];

    while (true) {
      board.fill(-1);
      colNode.fill(0);
      colLen.fill(0);
      pruneFloor = curFloor;
      solutions = [];
      bestScore = -1;

      dfs(0, 0, 0, 0, 0);
      if (timedOut) {
        if (lastComplete.length > 0) solutions = lastComplete;
        if (optimalProven) phase2Timeout = true;
        break;
      }
      lastComplete = solutions.slice();

      if (!optimalProven && bestScore >= curFloor) {
        optimalProven = true;
      }
      if (optimalProven && solutions.length >= topK) break;
      if (curFloor === 0) {
        optimalProven = solutions.length > 0;
        break;
      }
      curFloor = Math.max(0, curFloor - floorStep);
    }

    const elapsedMs = performance.now() - t0;
    let status;
    if (solutions.length === 0) {
      status = timedOut ? "timeout" : "infeasible";
    } else if (optimalProven) {
      status = "optimal";
    } else {
      status = timedOut ? "timeout" : "done";
    }

    const formatSolution = (sol) => {
      const grid = [];
      for (let r = 0; r < R; r++) {
        const row = [];
        for (let c = 0; c < C; c++) {
          const v = sol.grid[r * C + c];
          row.push(v < 0 ? "" : String.fromCharCode(65 + v));
        }
        grid.push(row);
      }

      const words = [];
      const emitWord = (dir, r0, c0, r1, c1) => {
        const dr = dir === "V" ? 1 : 0;
        const dc = dir === "H" ? 1 : 0;
        let rr = r0;
        let cc = c0;
        let w = "";
        let base = 0;
        let mult = 1;
        const tiles = [];
        while (true) {
          const idx = rr * C + cc;
          const l = sol.grid[idx];
          const ch = String.fromCharCode(65 + l);
          w += ch;
          const lv = VAL[l];
          const lm = LM[idx];
          const wm = WM[idx];
          base += lv * lm;
          mult = combineWm(mult, wm);
          tiles.push({ letter: ch, r: rr, c: cc, val: lv, lm, wm });
          if (rr === r1 && cc === c1) break;
          rr += dr;
          cc += dc;
        }
        words.push({ word: w, dir, r0, c0, r1, c1, base, mult, score: base * mult, tiles });
      };

      for (let r = 0; r < R; r++) {
        let c = 0;
        while (c < C) {
          if (sol.grid[r * C + c] === -1) { c++; continue; }
          let c2 = c;
          while (c2 < C && sol.grid[r * C + c2] !== -1) c2++;
          if (c2 - c >= 2) emitWord("H", r, c, r, c2 - 1);
          c = c2;
        }
      }
      for (let c = 0; c < C; c++) {
        let r = 0;
        while (r < R) {
          if (sol.grid[r * C + c] === -1) { r++; continue; }
          let r2 = r;
          while (r2 < R && sol.grid[r2 * C + c] !== -1) r2++;
          if (r2 - r >= 2) emitWord("V", r, c, r2 - 1, c);
          r = r2;
        }
      }

      return {
        score: sol.score,
        tiles_used: sol.tiles_used,
        connected: sol.connected,
        grid,
        words,
        bonus: sol.tiles_used === totalTiles ? allTilesBonus : 0,
      };
    };

    const tileValuesOut = {};
    for (const ch of [...new Set(cleanedRack)].sort()) {
      tileValuesOut[ch] = VAL[ch.charCodeAt(0) - 65];
    }

    return {
      status,
      optimal_proven: optimalProven,
      phase2_timeout: phase2Timeout,
      upper_bound: maxUb,
      nodes: nodesVisited,
      elapsed_ms: elapsedMs,
      playable_words: playableWords,
      solutions: solutions.map(formatSolution),
      dict_id: params.dict_id || "custom",
      rack: cleanedRack,
      rows: R,
      cols: C,
      multipliers: normMults,
      tile_values: tileValuesOut,
    };
  }

  const api = { WWF_VALUES, SCRABBLE_VALUES, solvePuzzleJS };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.GriddleSolverJS = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
