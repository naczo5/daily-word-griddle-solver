/* Client-side screenshot parser for Daily Word Griddle (100% static browser version).
 * Ports the exact background-subtraction + segmentation pipeline from solver/screenshot_parser.py
 * to HTML5 Canvas and runs OCR via Tesseract.js (loaded on demand from CDN).
 */
(function (root) {
  "use strict";

  const TESSERACT_CDN = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
  const WWF_VALUES = {
    A: 1, B: 4, C: 4, D: 2, E: 1, F: 4, G: 3, H: 3, I: 1,
    J: 10, K: 5, L: 2, M: 4, N: 2, O: 1, P: 4, Q: 10, R: 1,
    S: 1, T: 1, U: 2, V: 5, W: 4, X: 8, Y: 3, Z: 10,
  };

  let tesseractLoadPromise = null;
  let workerPromise = null;

  function loadTesseractLib() {
    if (root.Tesseract) return Promise.resolve(root.Tesseract);
    if (tesseractLoadPromise) return tesseractLoadPromise;
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = TESSERACT_CDN;
      s.async = true;
      s.onload = () => (root.Tesseract ? resolve(root.Tesseract) : reject(new Error("Tesseract.js failed to initialize.")));
      s.onerror = () => reject(new Error("Could not load Tesseract.js from CDN (offline or blocked)."));
      document.head.appendChild(s);
    });
    return tesseractLoadPromise;
  }

  async function getWorker() {
    if (workerPromise) return workerPromise;
    workerPromise = (async () => {
      const Tess = await loadTesseractLib();
      return Tess.createWorker("eng", 1);
    })();
    return workerPromise;
  }

  function median(arr) {
    if (arr.length === 0) return 0;
    const copy = Array.from(arr).sort((a, b) => a - b);
    const mid = copy.length >> 1;
    return copy.length & 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
  }

  function percentile(arr, p) {
    if (arr.length === 0) return 0;
    const copy = Array.from(arr).sort((a, b) => a - b);
    const idx = Math.min(copy.length - 1, Math.max(0, Math.round((p / 100) * (copy.length - 1))));
    return copy[idx];
  }

  function findRuns(mask, minLen = 1, mergeGap = 0) {
    const runs = [];
    let start = -1;
    let end = -1;
    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        if (start === -1) {
          start = i;
          end = i + 1;
        } else if (i - end <= mergeGap) {
          end = i + 1;
        } else {
          if (end - start >= minLen) runs.push([start, end]);
          start = i;
          end = i + 1;
        }
      }
    }
    if (start !== -1 && end - start >= minLen) runs.push([start, end]);
    return runs;
  }

  function linearFit(xs, ys) {
    const n = xs.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const x = xs[i], y = ys[i];
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-6) return { a: 0, b: sy / Math.max(n, 1) };
    const a = (n * sxy - sx * sy) / denom;
    const b = (sy - a * sx) / n;
    return { a, b };
  }

  function estimateBgAndDiff(rgb, W, H) {
    const margin = Math.max(6, Math.floor(W * 0.05));
    const sampleSideMaxStd = (y, x0, x1) => {
      const cnt = x1 - x0;
      let mr = 0, mg = 0, mb = 0;
      const rs = [], gs = [], bs = [];
      const rowOff = y * W;
      for (let x = x0; x < x1; x++) {
        const i = (rowOff + x) * 3;
        const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
        mr += r; mg += g; mb += b;
        rs.push(r); gs.push(g); bs.push(b);
      }
      mr /= cnt; mg /= cnt; mb /= cnt;
      let vr = 0, vg = 0, vb = 0;
      for (let k = 0; k < cnt; k++) {
        vr += (rs[k] - mr) * (rs[k] - mr);
        vg += (gs[k] - mg) * (gs[k] - mg);
        vb += (bs[k] - mb) * (bs[k] - mb);
      }
      return {
        maxStd: Math.sqrt(Math.max(vr, vg, vb) / cnt),
        med: [median(rs), median(gs), median(bs)],
      };
    };

    const ys = [], rVals = [], gVals = [], bVals = [];
    for (let y = 0; y < H; y++) {
      const l = sampleSideMaxStd(y, 0, margin);
      const r = sampleSideMaxStd(y, W - margin, W);
      if (Math.min(l.maxStd, r.maxStd) < 6.0) {
        const med = l.maxStd <= r.maxStd ? l.med : r.med;
        ys.push(y); rVals.push(med[0]); gVals.push(med[1]); bVals.push(med[2]);
      }
    }

    const bg = new Float32Array(H * 3);
    if (ys.length >= 10) {
      const channels = [rVals, gVals, bVals];
      for (let c = 0; c < 3; c++) {
        const vals = channels[c];
        let fit = linearFit(ys, vals);
        const resids = ys.map((y, idx) => Math.abs(vals[idx] - (fit.a * y + fit.b)));
        const thresh = Math.max(6.0, median(resids) * 3.0);
        const kxs = [], kys = [];
        for (let i = 0; i < ys.length; i++) {
          if (resids[i] < thresh) { kxs.push(ys[i]); kys.push(vals[i]); }
        }
        if (kxs.length >= 5) fit = linearFit(kxs, kys);
        for (let y = 0; y < H; y++) bg[y * 3 + c] = fit.a * y + fit.b;
      }
    } else {
      for (let y = 0; y < H; y++) {
        const l = sampleSideMaxStd(y, 0, margin);
        const r = sampleSideMaxStd(y, W - margin, W);
        const med = l.maxStd <= r.maxStd ? l.med : r.med;
        bg[y * 3] = med[0]; bg[y * 3 + 1] = med[1]; bg[y * 3 + 2] = med[2];
      }
    }

    const diff = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const rowOff = y * W;
      const br = bg[y * 3], bgg = bg[y * 3 + 1], bb = bg[y * 3 + 2];
      for (let x = 0; x < W; x++) {
        const i = (rowOff + x) * 3;
        const dr = rgb[i] - br, dg = rgb[i + 1] - bgg, db = rgb[i + 2] - bb;
        diff[rowOff + x] = Math.sqrt(dr * dr + dg * dg + db * db);
      }
    }
    return { bg, diff };
  }

  function detectWithMask(mask, W, H, rowThresh = 0.10, colThresh = 0.12) {
    const rowFrac = new Float32Array(H);
    const rowMask = new Uint8Array(H);
    const rackRowMask = new Uint8Array(H);
    for (let y = 0; y < H; y++) {
      let cnt = 0;
      const off = y * W;
      for (let x = 0; x < W; x++) cnt += mask[off + x];
      rowFrac[y] = cnt / W;
      rowMask[y] = rowFrac[y] > rowThresh ? 1 : 0;
      rackRowMask[y] = rowFrac[y] > 0.10 ? 1 : 0;
    }
    const minBand = Math.max(16, Math.floor(H * 0.04));
    const mergeBand = Math.max(6, Math.floor(H * 0.015));
    const bands = findRuns(rowMask, minBand, mergeBand);
    if (bands.length === 0) return null;

    let bestCand = null;
    let bestScore = -1;
    const minH = Math.max(40, Math.floor(H * 0.15));
    const minColLen = Math.max(60, Math.floor(W * 0.12));
    const colMerge = Math.max(10, Math.floor(W * 0.02));
    const vMerge = Math.min(28, Math.max(12, Math.floor(H * 0.045)));
    const hMerge = Math.min(20, Math.max(10, Math.floor(W * 0.03)));
    const tightenColTh = Math.min(colThresh, 0.08);

    for (const [by0I, by1I] of bands) {
      const bhI = by1I - by0I;
      if (bhI < minH) continue;
      const colMask = new Uint8Array(W);
      for (let x = 0; x < W; x++) {
        let cnt = 0;
        for (let y = by0I; y < by1I; y++) cnt += mask[y * W + x];
        colMask[x] = cnt / bhI > colThresh ? 1 : 0;
      }
      const colRuns = findRuns(colMask, minColLen, colMerge);
      for (const [bx0I, bx1I] of colRuns) {
        const bwI = bx1I - bx0I;
        const fullRowMask = new Uint8Array(H);
        for (let y = 0; y < H; y++) {
          let cnt = 0;
          const off = y * W;
          for (let x = bx0I; x < bx1I; x++) cnt += mask[off + x];
          fullRowMask[y] = cnt / bwI > 0.05 ? 1 : 0;
        }
        const ryAll = findRuns(fullRowMask, 10, vMerge);
        let ey0 = by0I, ey1 = by1I;
        const overlapping = ryAll.filter((r) => r[1] > by0I && r[0] < by1I);
        if (overlapping.length > 0) {
          ey0 = overlapping[0][0];
          ey1 = overlapping[overlapping.length - 1][1];
        }
        const eh = ey1 - ey0;
        if (eh < 40) continue;
        const txMask = new Uint8Array(bwI);
        for (let x = bx0I; x < bx1I; x++) {
          let cnt = 0;
          for (let y = ey0; y < ey1; y++) cnt += mask[y * W + x];
          txMask[x - bx0I] = cnt / eh > tightenColTh ? 1 : 0;
        }
        const rx = findRuns(txMask, 10, hMerge);
        const ex0 = rx.length > 0 ? bx0I + rx[0][0] : bx0I;
        const ex1 = rx.length > 0 ? bx0I + rx[rx.length - 1][1] : bx1I;
        const ew = ex1 - ex0;
        if (ew < 40) continue;
        const aspect = ew / eh;
        if (aspect < 0.65 || aspect > 1.5) continue;
        const sq = Math.min(aspect, 1 / aspect);
        const score = ew * eh * sq * sq;
        if (score > bestScore) {
          bestScore = score;
          bestCand = [ex0, ey0, ex1, ey1];
        }
      }
    }

    if (!bestCand) return null;
    const [bx0, by0, bx1, by1] = bestCand;

    let rackBbox = null;
    const rackBands = findRuns(rackRowMask, minBand, mergeBand);
    const below = rackBands.filter((b) => b[0] >= by1 - 4);
    if (below.length > 0) {
      const [ry0, ry1] = below.reduce((best, b) => {
        const s = (h) => {
          let sum = 0;
          for (let y = h[0]; y < h[1]; y++) sum += rowFrac[y];
          return sum;
        };
        return s(b) > s(best) ? b : best;
      });
      const rh = ry1 - ry0;
      const rcMask = new Uint8Array(W);
      for (let x = 0; x < W; x++) {
        let cnt = 0;
        for (let y = ry0; y < ry1; y++) cnt += mask[y * W + x];
        rcMask[x] = cnt / rh > 0.15 ? 1 : 0;
      }
      const rcols = findRuns(rcMask, Math.max(20, Math.floor(W * 0.05)), Math.max(8, Math.floor(W * 0.02)));
      if (rcols.length > 0) rackBbox = [rcols[0][0], ry0, rcols[rcols.length - 1][1], ry1];
    }

    return { boardBbox: [bx0, by0, bx1, by1], rackBbox };
  }

  function detectBoardAndRack(rgb, bg, diff, W, H) {
    // Prefer darker-than-background pixels so pale translucent watermarks vanish;
    // retry with lower density when few/no multipliers exist on the board.
    const darkMask = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const bgLum = 0.299 * bg[y * 3] + 0.587 * bg[y * 3 + 1] + 0.114 * bg[y * 3 + 2];
      const off = y * W;
      for (let x = 0; x < W; x++) {
        const i = (off + x) * 3;
        const lum = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
        darkMask[off + x] = bgLum - lum > 15.0 ? 1 : 0;
      }
    }
    for (const [rTh, cTh] of [[0.10, 0.12], [0.05, 0.08]]) {
      const res = detectWithMask(darkMask, W, H, rTh, cTh);
      if (res) return res;
    }

    // Dark-mode / inverted theme fallback
    const absMask = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) absMask[i] = diff[i] > 15.0 ? 1 : 0;
    for (const [rTh, cTh] of [[0.10, 0.12], [0.05, 0.08]]) {
      const fb = detectWithMask(absMask, W, H, rTh, cTh);
      if (fb) return fb;
    }
    throw new Error("Could not locate any game board region in screenshot.");
  }

  function segmentGridCells(rgb, W, boardBbox, rows, cols) {
    const [bx0, by0, bx1, by1] = boardBbox;
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    const rowEdge = new Float32Array(bh);
    const colEdge = new Float32Array(bw);
    const lum = (x, y) => {
      const i = (y * W + x) * 3;
      return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
    };
    for (let y = 1; y < bh; y++) {
      let s = 0;
      for (let x = 0; x < bw; x++) s += Math.abs(lum(bx0 + x, by0 + y) - lum(bx0 + x, by0 + y - 1));
      rowEdge[y] = s / bw;
    }
    for (let x = 1; x < bw; x++) {
      let s = 0;
      for (let y = 0; y < bh; y++) s += Math.abs(lum(bx0 + x, by0 + y) - lum(bx0 + x - 1, by0 + y));
      colEdge[x] = s / bh;
    }
    const inset = (edge, size, defFrac) => {
      const lo = Math.max(2, Math.floor(size * 0.03));
      const hi = Math.max(lo + 1, Math.floor(size * 0.09));
      let lp = lo;
      for (let i = lo; i < hi; i++) if (edge[i] > edge[lp]) lp = i;
      let rp = size - hi;
      for (let i = size - hi; i < size - lo; i++) if (edge[i] > edge[rp]) rp = i;
      if (Math.abs(lp - (size - rp)) <= Math.floor(size * 0.03)) return [lp, rp];
      const pad = Math.round(size * defFrac);
      return [pad, size - pad];
    };
    const [ix0, ix1] = inset(colEdge, bw, 0.055);
    const [iy0, iy1] = inset(rowEdge, bh, 0.054);
    const cw = (ix1 - ix0) / cols;
    const ch = (iy1 - iy0) / rows;
    const cells = [];
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) {
        row.push([
          bx0 + Math.round(ix0 + c * cw),
          by0 + Math.round(iy0 + r * ch),
          bx0 + Math.round(ix0 + (c + 1) * cw),
          by0 + Math.round(iy0 + (r + 1) * ch),
        ]);
      }
      cells.push(row);
    }
    return cells;
  }

  function renderMaskToCanvas(mask, mw, mh, targetHeight = 140, pad = 36) {
    let x0 = mw, y0 = mh, x1 = -1, y1 = -1;
    let count = 0;
    for (let y = 0; y < mh; y++) {
      for (let x = 0; x < mw; x++) {
        if (mask[y * mw + x]) {
          count++;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (count < 4 || x1 < x0 || y1 < y0) return null;
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;
    const src = document.createElement("canvas");
    src.width = cw;
    src.height = ch;
    const sctx = src.getContext("2d");
    const imgData = sctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const val = mask[(y0 + y) * mw + (x0 + x)] ? 0 : 255;
        const off = (y * cw + x) * 4;
        imgData.data[off] = val;
        imgData.data[off + 1] = val;
        imgData.data[off + 2] = val;
        imgData.data[off + 3] = 255;
      }
    }
    sctx.putImageData(imgData, 0, 0);

    const scale = targetHeight / Math.max(ch, 1);
    const nw = Math.max(1, Math.round(cw * scale));
    const out = document.createElement("canvas");
    out.width = nw + 2 * pad;
    out.height = targetHeight + 2 * pad;
    const octx = out.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, out.width, out.height);
    octx.imageSmoothingEnabled = true;
    octx.drawImage(src, pad, pad, nw, targetHeight);
    // Re-binarize upscaled glyph for crisp Tesseract edges
    const odata = octx.getImageData(0, 0, out.width, out.height);
    const od = odata.data;
    for (let i = 0; i < od.length; i += 4) {
      const bin = od[i] < 160 ? 0 : 255;
      od[i] = bin; od[i + 1] = bin; od[i + 2] = bin; od[i + 3] = 255;
    }
    octx.putImageData(odata, 0, 0);
    return out;
  }

  function stitchMasksLine(items, targetHeight = 110, pad = 36, gap = 44) {
    const pieces = [];
    for (const it of items) {
      const c = renderMaskToCanvas(it.mask, it.w, it.h, targetHeight, 0);
      if (c) pieces.push(c);
    }
    if (pieces.length === 0) return null;
    const totalW = pieces.reduce((s, p) => s + p.width, 0) + gap * (pieces.length - 1) + 2 * pad;
    const out = document.createElement("canvas");
    out.width = totalW;
    out.height = targetHeight + 2 * pad;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    let x = pad;
    for (const p of pieces) {
      ctx.drawImage(p, x, pad);
      x += p.width + gap;
    }
    return out;
  }

  function segmentRackTiles(rgb, W, diff, rackBbox) {
    const [rx0, ry0, rx1, ry1] = rackBbox;
    const sw = rx1 - rx0;
    const sh = ry1 - ry0;
    const sats = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const i = ((ry0 + y) * W + (rx0 + x)) * 3;
        const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
        sats[y * sw + x] = Math.max(r, g, b) - Math.min(r, g, b);
      }
    }
    const satThresh = Math.max(80, percentile(sats, 60) * 0.6);
    const tileMask = new Uint8Array(sw * sh);
    let active = 0;
    for (let i = 0; i < sw * sh; i++) {
      const v = sats[i] > satThresh ? 1 : 0;
      tileMask[i] = v;
      active += v;
    }
    if (active / (sw * sh) < 0.12) {
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          tileMask[y * sw + x] = diff[(ry0 + y) * W + (rx0 + x)] > 25 ? 1 : 0;
        }
      }
    }

    const colMask = new Uint8Array(sw);
    for (let x = 0; x < sw; x++) {
      let c = 0;
      for (let y = 0; y < sh; y++) c += tileMask[y * sw + x];
      colMask[x] = c / sh > 0.45 ? 1 : 0;
    }
    const clusters = findRuns(colMask, Math.max(16, Math.floor(sh * 0.35)), Math.max(3, Math.floor(sh * 0.08)));
    if (clusters.length === 0) return [];
    const [cx0, cx1] = clusters.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    const rackW = cx1 - cx0;

    const yMask = new Uint8Array(sh);
    for (let y = 0; y < sh; y++) {
      let c = 0;
      for (let x = cx0; x < cx1; x++) c += tileMask[y * sw + x];
      yMask[y] = c / rackW > 0.45 ? 1 : 0;
    }
    const yRuns = findRuns(yMask, Math.max(20, Math.floor(sh * 0.4)), 4);
    if (yRuns.length === 0) return [];
    const ty0 = yRuns[0][0];
    const ty1 = yRuns[yRuns.length - 1][1];
    const tileH = ty1 - ty0;

    const lbandY0 = Math.floor(tileH * 0.20);
    const lbandY1 = Math.floor(tileH * 0.94);
    const lCol = new Uint8Array(rackW);
    const lRow = new Uint8Array(Math.max(1, lbandY1 - lbandY0));
    for (let x = 0; x < rackW; x++) {
      for (let y = lbandY0; y < lbandY1; y++) {
        const i = ((ry0 + ty0 + y) * W + (rx0 + cx0 + x)) * 3;
        const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum > 205 && sat < 75) {
          lCol[x] = 1;
          lRow[y - lbandY0] = 1;
        }
      }
    }
    const lRuns = findRuns(lCol, 3, 3);

    // Regular white-letter spacing detector: immune to dark/low-saturation tile themes
    // and thick outer rack borders that inflate tileH and undercount tiles (e.g. 8 instead of 10).
    if (lRuns.length >= 3) {
      const centers = lRuns.map(([a, b]) => 0.5 * (a + b));
      const gaps = [];
      for (let i = 0; i < centers.length - 1; i++) gaps.push(centers[i + 1] - centers[i]);
      const medGap = median(gaps);
      const regular = medGap >= 16 && gaps.every((g) => g >= 0.75 * medGap && g <= 1.25 * medGap);
      if (regular) {
        const half = 0.5 * medGap;
        let vTy0 = ty0;
        let vTy1 = ty1;
        const lRowRuns = findRuns(lRow, 4, 3);
        if (lRowRuns.length > 0) {
          const lr0 = lbandY0 + lRowRuns[0][0];
          const lr1 = lbandY0 + lRowRuns[lRowRuns.length - 1][1];
          const lh = Math.max(1, lr1 - lr0);
          const lMid = 0.5 * (lr0 + lr1);
          const cand0 = Math.max(ty0, Math.round(Math.min(lMid - 0.56 * medGap, lr0 - 0.45 * lh)));
          const cand1 = Math.min(ty1, Math.round(Math.max(lMid + 0.52 * medGap, lr1 + 0.28 * lh)));
          if (cand1 - cand0 >= 0.65 * medGap) {
            vTy0 = cand0;
            vTy1 = cand1;
          }
        }
        return centers.map((ctr) => [
          rx0 + Math.max(0, Math.round(cx0 + ctr - half)),
          ry0 + vTy0,
          rx0 + Math.min(sw, Math.round(cx0 + ctr + half)),
          ry0 + vTy1,
        ]);
      }
    }

    const estN = Math.max(1, Math.round(rackW / Math.max(tileH * 1.03, 1)));
    const nTiles = lRuns.length >= 2 && Math.abs(lRuns.length - estN) <= 1 ? lRuns.length : estN;
    const step = rackW / nTiles;
    const tiles = [];
    for (let k = 0; k < nTiles; k++) {
      tiles.push([
        rx0 + Math.round(cx0 + k * step),
        ry0 + ty0,
        rx0 + Math.round(cx0 + (k + 1) * step),
        ry0 + ty1,
      ]);
    }
    return tiles;
  }

  function extractLetterMask(rgb, W, bbox) {
    const [x0, y0, x1, y1] = bbox;
    const tw = x1 - x0;
    const th = y1 - y0;
    const lx0 = x0 + Math.floor(tw * 0.1);
    const lx1 = x0 + Math.floor(tw * 0.88);
    const ly0 = y0 + Math.floor(th * 0.20);
    const ly1 = y0 + Math.floor(th * 0.96);
    const pw = Math.max(1, lx1 - lx0);
    const ph = Math.max(1, ly1 - ly0);
    const mask = new Uint8Array(pw * ph);
    let cnt = 0;
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const i = ((ly0 + y) * W + (lx0 + x)) * 3;
        const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum > 215 && sat < 65) { mask[y * pw + x] = 1; cnt++; }
      }
    }
    if (cnt / (pw * ph) < 0.025) {
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          const i = ((ly0 + y) * W + (lx0 + x)) * 3;
          const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          if (lum > 185 && sat < 95) mask[y * pw + x] = 1;
        }
      }
    }
    return { mask, w: pw, h: ph };
  }

  function extractValueMask(rgb, W, bbox) {
    const [x0, y0, x1, y1] = bbox;
    const tw = x1 - x0;
    const th = y1 - y0;
    const vx0 = x0 + Math.floor(tw * 0.64);
    const vx1 = x0 + Math.floor(tw * 0.92);
    const vy0 = y0 + Math.max(2, Math.floor(th * 0.05));
    const vy1 = y0 + Math.max(12, Math.floor(th * 0.24));
    const pw = Math.max(1, vx1 - vx0);
    const ph = Math.max(1, vy1 - vy0);
    const lums = new Float32Array(pw * ph);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const i = ((vy0 + y) * W + (vx0 + x)) * 3;
        lums[y * pw + x] = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
      }
    }
    const med = median(lums);
    const mask = new Uint8Array(pw * ph);
    for (let i = 0; i < pw * ph; i++) mask[i] = lums[i] > med + 25 ? 1 : 0;
    return { mask, w: pw, h: ph };
  }

  async function ocrCanvas(worker, canvas, psm, whitelist) {
    await worker.setParameters({
      tessedit_pageseg_mode: String(psm),
      tessedit_char_whitelist: whitelist || "",
    });
    const { data } = await worker.recognize(canvas);
    return (data.text || "").trim();
  }

  function drawOverlay(img, boardBbox, cells, multipliers, rackBbox, tileBboxes, rackItems) {
    const scale = img.width > 880 ? 880 / img.width : 1;
    const cw = Math.round(img.width * scale);
    const ch = Math.round(img.height * scale);
    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, cw, ch);

    const rect = (b, color, lw) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.strokeRect(b[0] * scale, b[1] * scale, (b[2] - b[0]) * scale, (b[3] - b[1]) * scale);
    };
    rect(boardBbox, "#16a34a", 3);
    cells.forEach((row, r) => row.forEach((b, col) => {
      const m = multipliers[r][col];
      rect(b, m ? "#2563eb" : "#64748b", m ? 3 : 1);
      if (m) {
        ctx.fillStyle = "#2563eb";
        ctx.fillRect(b[0] * scale + 2, b[1] * scale + 2, 26, 16);
        ctx.fillStyle = "#fff";
        ctx.font = "bold 11px sans-serif";
        ctx.fillText(m, b[0] * scale + 6, b[1] * scale + 14);
      }
    }));
    if (rackBbox) rect(rackBbox, "#d97706", 2);
    tileBboxes.forEach((b, i) => {
      const it = rackItems[i];
      const color = it.letter !== "?" && it.confidence >= 0.5 ? "#16a34a" : "#dc2626";
      rect(b, color, 2);
      const top = Math.max(0, b[1] * scale - 16);
      ctx.fillStyle = color;
      ctx.fillRect(b[0] * scale, top, 28, 16);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 11px sans-serif";
      ctx.fillText(`${it.letter}${it.value}`, b[0] * scale + 3, top + 12);
    });
    return c.toDataURL("image/png");
  }

  async function parseScreenshotBrowser(file, rows = 4, cols = 4) {
    const imgUrl = URL.createObjectURL(file);
    let img;
    try {
      img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not decode image file."));
        el.src = imgUrl;
      });
    } finally {
      URL.revokeObjectURL(imgUrl);
    }

    const W = img.naturalWidth;
    const H = img.naturalHeight;
    if (W * H > 25_000_000) throw new Error("Screenshot exceeds 25 megapixels.");

    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const rgba = ctx.getImageData(0, 0, W, H).data;
    const rgb = new Float32Array(W * H * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    }

    const { bg, diff } = estimateBgAndDiff(rgb, W, H);
    const { boardBbox, rackBbox } = detectBoardAndRack(rgb, bg, diff, W, H);
    const cells = segmentGridCells(rgb, W, boardBbox, rows, cols);

    // Median blank cell fill color
    const mrs = [], mgs = [], mbs = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const [x0, y0, x1, y1] = cells[r][c];
        const px = Math.min(Math.floor((x1 - x0) * 0.16), Math.max(0, Math.floor((x1 - x0 - 2) / 2)));
        const py = Math.min(Math.floor((y1 - y0) * 0.16), Math.max(0, Math.floor((y1 - y0 - 2) / 2)));
        const rs = [], gs = [], bs = [];
        for (let y = y0 + py; y < y1 - py; y += 2) {
          for (let x = x0 + px; x < x1 - px; x += 2) {
            const i = (y * W + x) * 3;
            rs.push(rgb[i]); gs.push(rgb[i + 1]); bs.push(rgb[i + 2]);
          }
        }
        if (rs.length > 0) {
          mrs.push(median(rs)); mgs.push(median(gs)); mbs.push(median(bs));
        }
      }
    }
    const blankR = median(mrs), blankG = median(mgs), blankB = median(mbs);

    const worker = await getWorker();
    const multipliers = [];
    const warnings = [];

    for (let r = 0; r < rows; r++) {
      const mrow = [];
      for (let c = 0; c < cols; c++) {
        const [x0, y0, x1, y1] = cells[r][c];
        const cw = x1 - x0, ch = y1 - y0;
        const px = Math.min(Math.max(2, Math.floor(cw * 0.16)), Math.max(0, Math.floor((cw - 2) / 2)));
        const py = Math.min(Math.max(2, Math.floor(ch * 0.16)), Math.max(0, Math.floor((ch - 2) / 2)));
        const iw = Math.max(0, cw - 2 * px);
        const ih = Math.max(0, ch - 2 * py);
        if (iw === 0 || ih === 0) { mrow.push(""); continue; }

        const rs = [], gs = [], bs = [], lums = new Float32Array(iw * ih);
        for (let y = 0; y < ih; y++) {
          for (let x = 0; x < iw; x++) {
            const i = ((y0 + py + y) * W + (x0 + px + x)) * 3;
            const rv = rgb[i], gv = rgb[i + 1], bv = rgb[i + 2];
            rs.push(rv); gs.push(gv); bs.push(bv);
            lums[y * iw + x] = 0.299 * rv + 0.587 * gv + 0.114 * bv;
          }
        }
        const mr = median(rs), mg = median(gs), mb = median(bs);
        const dr = mr - blankR;
        const dg = mg - blankG;
        const db = mb - blankB;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (dist < 16) { mrow.push(""); continue; }
        const cellLum = 0.299 * mr + 0.587 * mg + 0.114 * mb;
        const blankLum = 0.299 * blankR + 0.587 * blankG + 0.114 * blankB;
        if (cellLum > blankLum + 6 && dist < 32) { mrow.push(""); continue; }

        const fillLum = median(lums);
        let found = "";
        let lastRaw = "";
        for (const delta of [32, 22, 42]) {
          const mask = new Uint8Array(iw * ih);
          let cnt = 0;
          for (let i = 0; i < iw * ih; i++) {
            if (lums[i] > fillLum + delta) { mask[i] = 1; cnt++; }
          }
          const frac = cnt / (iw * ih);
          if (frac < 0.02 || frac > 0.5) continue;
          const mcanvas = renderMaskToCanvas(mask, iw, ih, 160, 36);
          if (!mcanvas) continue;
          const raw = await ocrCanvas(worker, mcanvas, 6, "");
          if (!lastRaw && raw) lastRaw = raw.replace(/\s+/g, " ").trim();
          const cleaned = raw.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
          let digit = cleaned.includes("3") ? "3" : (cleaned.includes("2") || cleaned.includes("z") ? "2" : "");
          let kind = /(word|wrd|ord|w0rd|wor)/.test(cleaned)
            ? "W"
            : (/(letter|latter|leter|etter|lett|ler)/.test(cleaned)
              ? "L"
              : (cleaned.includes("w") && !cleaned.includes("l") ? "W" : (cleaned.includes("l") && !cleaned.includes("w") ? "L" : "")));

          if (kind && !digit) {
            // Isolate top line digit with whitelist "23"
            const rowHas = new Uint8Array(ih);
            for (let y = 0; y < ih; y++) {
              for (let x = 0; x < iw; x++) if (mask[y * iw + x]) { rowHas[y] = 1; break; }
            }
            const lruns = findRuns(rowHas, 3, 1);
            if (lruns.length > 0) {
              const [ty0, ty1] = lruns[0];
              const colHas = new Uint8Array(iw);
              for (let x = 0; x < iw; x++) {
                for (let y = ty0; y < ty1; y++) if (mask[y * iw + x]) { colHas[x] = 1; break; }
              }
              const cruns = findRuns(colHas, 2, 1);
              if (cruns.length > 0) {
                const [dx0, dx1] = cruns[0];
                const dw = dx1 - dx0, dh = ty1 - ty0;
                const dmask = new Uint8Array(dw * dh);
                for (let y = 0; y < dh; y++) {
                  for (let x = 0; x < dw; x++) dmask[y * dw + x] = mask[(ty0 + y) * iw + (dx0 + x)];
                }
                const dc = renderMaskToCanvas(dmask, dw, dh, 140, 40);
                if (dc) {
                  const draw = await ocrCanvas(worker, dc, 10, "23");
                  const dclean = draw.replace(/[^23]/g, "");
                  if (dclean) digit = dclean[0];
                }
              }
            }
          }

          if (digit && kind) { found = `${digit}${kind}`; break; }
        }
        mrow.push(found);
        if (!found && dist >= 22) {
          warnings.push(`Uncertain multiplier at row ${r + 1}, col ${c + 1} (OCR: '${lastRaw}') — please verify.`);
        }
      }
      multipliers.push(mrow);
    }

    let tileBboxes = [];
    const rackItems = [];
    if (rackBbox) {
      tileBboxes = segmentRackTiles(rgb, W, diff, rackBbox);
      const lMasks = tileBboxes.map((tb) => extractLetterMask(rgb, W, tb));
      const vMasks = tileBboxes.map((tb) => extractValueMask(rgb, W, tb));
      const lineCanvas = stitchMasksLine(lMasks, 110, 36, 44);
      let letters = [];
      if (lineCanvas) {
        for (const psm of [8, 7, 6]) {
          const rawLine = await ocrCanvas(worker, lineCanvas, psm, "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
          const cleaned = rawLine.toUpperCase().replace(/[^A-Z]/g, "");
          if (cleaned.length === tileBboxes.length) {
            letters = cleaned.split("");
            break;
          }
        }
      }
      const confs = [];
      if (letters.length !== tileBboxes.length) {
        letters = [];
        for (const lm of lMasks) {
          const mc = renderMaskToCanvas(lm.mask, lm.w, lm.h, 140, 44);
          if (!mc) { letters.push("?"); confs.push(0); continue; }
          const out = await ocrCanvas(worker, mc, 10, "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
          const ch = (out.toUpperCase().replace(/[^A-Z]/g, "")[0]) || "?";
          letters.push(ch);
          confs.push(ch !== "?" ? 0.9 : 0);
        }
      } else {
        for (let i = 0; i < letters.length; i++) confs.push(0.95);
      }

      const vCanvas = stitchMasksLine(vMasks, 90, 30, 48);
      const rawVals = new Array(tileBboxes.length).fill("");
      if (vCanvas) {
        const rawV = await ocrCanvas(worker, vCanvas, 7, "0123456789 ");
        const tokens = rawV.match(/\d+/g) || [];
        if (tokens.length === tileBboxes.length) {
          tokens.forEach((t, i) => { rawVals[i] = t; });
        } else {
          const joined = tokens.join("");
          if (joined.length === tileBboxes.length) {
            for (let i = 0; i < joined.length; i++) rawVals[i] = joined[i];
          }
        }
      }

      for (let i = 0; i < letters.length; i++) {
        const letter = letters[i];
        const defVal = WWF_VALUES[letter] ?? 1;
        const rv = rawVals[i];
        const parsed = /^\d+$/.test(rv) ? parseInt(rv, 10) : NaN;
        const value = Number.isFinite(parsed) && parsed >= 1 && parsed <= 20 ? parsed : defVal;
        rackItems.push({ letter, value, confidence: confs[i], raw_value_ocr: rv });
        if (letter === "?" || confs[i] < 0.5) {
          warnings.push(`Uncertain letter on rack tile #${i + 1} ('${letter}') — please verify.`);
        }
      }
    } else {
      warnings.push("Could not detect the tile rack below the board — please enter letters manually.");
    }

    const overlay = drawOverlay(img, boardBbox, cells, multipliers, rackBbox, tileBboxes, rackItems);
    return {
      rows,
      cols,
      multipliers,
      rack: rackItems,
      rack_letters: rackItems.map((x) => x.letter).join(""),
      warnings,
      overlay,
    };
  }

  root.GriddleOCR = { parseScreenshotBrowser };
})(typeof self !== "undefined" ? self : globalThis);
