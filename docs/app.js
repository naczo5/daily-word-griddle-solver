/* 100% static browser frontend for GitHub Pages (docs/).
 * Runs exact solver in a Web Worker, decodes .lxd files locally, and parses screenshots via Canvas + Tesseract.js.
 */
const MULT_CYCLE = ["", "2L", "3L", "2W", "3W"];
const MULT_LABELS = {
  "": { big: "", sub: "" },
  "2L": { big: "2×", sub: "letter" },
  "3L": { big: "3×", sub: "letter" },
  "2W": { big: "2×", sub: "word" },
  "3W": { big: "3×", sub: "word" },
};

const BUILTIN_DICTS = {
  wwf: { label: "Words With Friends (NWL2023 + 119 2-letter, 31,633 words)", url: "data/wwf_2to6.txt" },
  twl06: { label: "TWL06 (lengths 2–6, 29,872 words)", url: "data/twl06_2to6.txt" },
  enable1: { label: "ENABLE1 (lengths 2–6, 28,839 words)", url: "data/enable1_2to6.txt" },
};

const SAVED_DICT_KEY = "dwg_solver_saved_dict_v1";
const BANNED_WORDS_KEY = "dwg_solver_banned_words_v1";

const EXAMPLE_PUZZLE = {
  rows: 4,
  cols: 4,
  multipliers: [
    ["", "2W", "", "3L"],
    ["", "", "2L", ""],
    ["", "", "", ""],
    ["", "3L", "", ""],
  ],
  rack: "KILTSHOEUA",
  value_preset: "wwf",
};

const state = {
  rows: 4,
  cols: 4,
  multipliers: [],
  rack: "",
  tileValueOverrides: {},
  dictCache: new Map(), // id -> string[]
  customDicts: new Map(), // id -> { label, words }
  bannedWords: new Set(),
  lastResult: null,
  activeSolIdx: 0,
  boardRevealed: false,
  loadingTickerId: null,
  animTimers: [],
  burstRafId: null,
  scoreRafId: null,
  solveSeq: 0,
  parseSeq: 0,
  worker: null,
  workerCallbacks: new Map(),
};

const $ = (id) => document.getElementById(id);

function getWorker() {
  if (state.worker) return state.worker;
  const w = new Worker("solver_worker.js");
  w.onmessage = (e) => {
    const { id, ok, result, error } = e.data || {};
    const cb = state.workerCallbacks.get(id);
    if (!cb) return;
    state.workerCallbacks.delete(id);
    if (ok) cb.resolve(result);
    else cb.reject(new Error(error || "Solver error"));
  };
  w.onerror = (err) => {
    for (const cb of state.workerCallbacks.values()) {
      cb.reject(new Error(err.message || "Worker error"));
    }
    state.workerCallbacks.clear();
  };
  state.worker = w;
  return w;
}

function runSolverInWorker(params) {
  return new Promise((resolve, reject) => {
    const id = `${Date.now()}-${Math.random()}`;
    state.workerCallbacks.set(id, { resolve, reject });
    try {
      getWorker().postMessage({ id, params });
    } catch (err) {
      state.workerCallbacks.delete(id);
      reject(err);
    }
  });
}

function cancelAnimations() {
  if (state.loadingTickerId !== null) {
    clearInterval(state.loadingTickerId);
    state.loadingTickerId = null;
  }
  if (state.scoreRafId !== null) {
    cancelAnimationFrame(state.scoreRafId);
    state.scoreRafId = null;
  }
  if (state.burstRafId !== null) {
    cancelAnimationFrame(state.burstRafId);
    state.burstRafId = null;
  }
  while (state.animTimers.length > 0) clearTimeout(state.animTimers.pop());
}

function scheduleAnim(fn, delayMs) {
  const id = setTimeout(fn, delayMs);
  state.animTimers.push(id);
  return id;
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function fireScoreBurst() {
  if (prefersReducedMotion()) return;
  if (state.burstRafId !== null) {
    cancelAnimationFrame(state.burstRafId);
    state.burstRafId = null;
  }
  const canvas = $("score-burst");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const originX = Math.min(rect.width * 0.34, 150);
  const originY = rect.height * 0.52;
  const palette = ["#facc15", "#e43b44", "#fb7185", "#f97316", "#fde047", "#ffffff"];
  const particles = Array.from({ length: 34 }, (_, i) => {
    const angle = (Math.PI * 2 * i) / 34 + (Math.random() - 0.5) * 0.3;
    const speed = 2.2 + Math.random() * 4.6;
    return {
      x: originX, y: originY,
      vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 0.8,
      size: 3 + Math.random() * 4.5,
      color: palette[i % palette.length],
      life: 1, decay: 0.018 + Math.random() * 0.014,
      rot: Math.random() * Math.PI * 2, vrot: (Math.random() - 0.5) * 0.3,
    };
  });

  const tick = () => {
    ctx.clearRect(0, 0, rect.width, rect.height);
    let alive = false;
    for (const p of particles) {
      if (p.life <= 0) continue;
      alive = true;
      p.x += p.vx; p.y += p.vy; p.vy += 0.11; p.vx *= 0.985; p.rot += p.vrot; p.life -= p.decay;
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.7);
      ctx.restore();
    }
    if (alive) state.burstRafId = requestAnimationFrame(tick);
    else { ctx.clearRect(0, 0, rect.width, rect.height); state.burstRafId = null; }
  };
  state.burstRafId = requestAnimationFrame(tick);
}

function animateScoreCounter(targetScore, metaText, isProven, isTimeout) {
  const scoreEl = $("hero-score");
  const statusEl = $("hero-status");
  const heroCard = $("hero-card");
  const metaLine = $("hero-meta-line");

  heroCard.classList.remove("score-locked");
  scoreEl.classList.remove("pop", "counting");
  metaLine.textContent = metaText || "";

  if (isProven) {
    statusEl.textContent = "PROVEN OPTIMAL";
    statusEl.className = "status-pill pending";
  } else {
    statusEl.textContent = isTimeout ? "TIME LIMIT (BEST FOUND)" : "BEST FOUND";
    statusEl.className = "status-pill timeout pending";
  }

  if (prefersReducedMotion() || targetScore <= 0) {
    scoreEl.textContent = String(targetScore);
    statusEl.classList.remove("pending");
    heroCard.classList.add("score-locked");
    return;
  }

  const duration = 900;
  const start = performance.now();
  scoreEl.classList.add("counting");
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
    let shown = Math.round(targetScore * eased);
    if (t > 0.15 && t < 0.78) {
      shown = Math.max(0, Math.min(targetScore, shown + Math.floor((Math.random() - 0.5) * 4)));
    }
    scoreEl.textContent = String(shown);
    if (t < 1) {
      state.scoreRafId = requestAnimationFrame(step);
    } else {
      state.scoreRafId = null;
      scoreEl.textContent = String(targetScore);
      scoreEl.classList.remove("counting");
      void scoreEl.offsetWidth;
      scoreEl.classList.add("pop");
      statusEl.classList.remove("pending");
      heroCard.classList.add("score-locked");
      fireScoreBurst();
    }
  };
  state.scoreRafId = requestAnimationFrame(step);
}

function getPresetValue(letter) {
  const ch = letter.toUpperCase();
  const map = $("value-preset").value === "scrabble"
    ? window.GriddleSolverJS.SCRABBLE_VALUES
    : window.GriddleSolverJS.WWF_VALUES;
  return map[ch] ?? 1;
}

function getEffectiveValue(letter) {
  const ch = letter.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(state.tileValueOverrides, ch)) {
    return state.tileValueOverrides[ch];
  }
  return getPresetValue(ch);
}

function initGrid(rows, cols, mults = null) {
  state.rows = rows;
  state.cols = cols;
  state.multipliers = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => (mults && mults[r] && mults[r][c]) ? mults[r][c] : "")
  );
  $("grid-size").value = `${rows}x${cols}`;
  renderEditorGrid();
}

function renderEditorGrid() {
  const el = $("editor-grid");
  el.dataset.size = String(Math.max(state.rows, state.cols));
  el.style.gridTemplateColumns = `repeat(${state.cols}, 1fr)`;
  el.innerHTML = "";
  for (let r = 0; r < state.rows; r++) {
    for (let c = 0; c < state.cols; c++) {
      const m = state.multipliers[r][c];
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "cell" + (m ? ` mult-${m}` : "");
      cell.title = `Row ${r + 1}, Col ${c + 1} (${m || "normal"}) — click to cycle`;
      const lbl = MULT_LABELS[m] || { big: "", sub: "" };
      if (lbl.big) {
        cell.innerHTML = `<span class="cell-mult-big">${lbl.big}</span><span class="cell-mult-sub">${lbl.sub}</span>`;
      }
      cell.addEventListener("click", () => {
        const idx = MULT_CYCLE.indexOf(state.multipliers[r][c]);
        state.multipliers[r][c] = MULT_CYCLE[(idx + 1) % MULT_CYCLE.length];
        renderEditorGrid();
      });
      cell.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const idx = MULT_CYCLE.indexOf(state.multipliers[r][c]);
        state.multipliers[r][c] = MULT_CYCLE[(idx - 1 + MULT_CYCLE.length) % MULT_CYCLE.length];
        renderEditorGrid();
      });
      el.appendChild(cell);
    }
  }
}

function renderRack() {
  const cleaned = ($("rack-input").value || "").toUpperCase().replace(/[^A-Z]/g, "");
  state.rack = cleaned;
  $("rack-count").textContent = `${cleaned.length} tile${cleaned.length === 1 ? "" : "s"}`;
  const wrap = $("rack-chips");
  wrap.innerHTML = "";
  for (const ch of cleaned) {
    const chip = document.createElement("div");
    chip.className = "rack-chip";
    chip.textContent = ch;
    const valBadge = document.createElement("span");
    valBadge.className = "rack-chip-val";
    valBadge.textContent = String(getEffectiveValue(ch));
    valBadge.title = `Click to edit point value for ${ch}`;
    valBadge.addEventListener("click", () => {
      const cur = getEffectiveValue(ch);
      const next = prompt(`Point value for letter "${ch}":`, String(cur));
      if (next === null) return;
      const num = parseInt(next.trim(), 10);
      if (!Number.isNaN(num) && num >= 0 && num <= 100) {
        state.tileValueOverrides[ch] = num;
        renderRack();
      }
    });
    chip.appendChild(valBadge);
    wrap.appendChild(chip);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function showNotice(msg) {
  const box = $("parse-notice");
  if (!msg) { box.classList.add("hidden"); box.textContent = ""; return; }
  box.textContent = msg;
  box.classList.remove("hidden");
}

function showWarnings(list) {
  const box = $("parse-warnings");
  if (!list || list.length === 0) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = list.map((w) => `• ${escapeHtml(w)}`).join("<br />");
}

async function getDictionaryWords(dictId) {
  if (state.customDicts.has(dictId)) return state.customDicts.get(dictId).words;
  if (state.dictCache.has(dictId)) return state.dictCache.get(dictId);
  const meta = BUILTIN_DICTS[dictId];
  if (!meta) throw new Error(`Unknown dictionary: ${dictId}`);
  const res = await fetch(meta.url);
  if (!res.ok) throw new Error(`Failed to load dictionary (${res.status})`);
  const text = await res.text();
  const words = text.split(/\r?\n/).map((w) => w.trim().toUpperCase()).filter((w) => /^[A-Z]+$/.test(w));
  state.dictCache.set(dictId, words);
  return words;
}

function refreshDictSelect(selectedId = null) {
  const sel = $("dict-select");
  const prev = selectedId || sel.value || "wwf";
  sel.innerHTML = "";
  for (const [id, info] of Object.entries(BUILTIN_DICTS)) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = info.label;
    sel.appendChild(opt);
  }
  for (const [id, info] of state.customDicts.entries()) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = info.label;
    sel.appendChild(opt);
  }
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

function applyExample(autoSolve = false) {
  state.tileValueOverrides = {};
  $("value-preset").value = EXAMPLE_PUZZLE.value_preset;
  initGrid(EXAMPLE_PUZZLE.rows, EXAMPLE_PUZZLE.cols, EXAMPLE_PUZZLE.multipliers);
  $("rack-input").value = EXAMPLE_PUZZLE.rack;
  renderRack();
  showNotice("");
  showWarnings([]);
  $("overlay-wrap").classList.add("hidden");
  if (autoSolve) runSolve();
}

async function handleScreenshotFile(file) {
  if (!file || !file.type.startsWith("image/")) return;
  const seq = ++state.parseSeq;
  $("dropzone-title").textContent = "Reading screenshot in browser (OCR)…";
  $("dropzone-sub").textContent = "First run downloads Tesseract.js language data (~10 MB)";
  showNotice("");
  showWarnings([]);
  try {
    const data = await window.GriddleOCR.parseScreenshotBrowser(file, state.rows, state.cols);
    if (seq !== state.parseSeq) return;
    initGrid(data.rows, data.cols, data.multipliers);
    state.tileValueOverrides = {};
    for (const item of data.rack || []) {
      if (item.letter && /^[A-Z]$/.test(item.letter) && typeof item.value === "number") {
        if (item.value !== getPresetValue(item.letter)) {
          state.tileValueOverrides[item.letter] = item.value;
        }
      }
    }
    $("rack-input").value = (data.rack_letters || "").replace(/\?/g, "");
    renderRack();
    showWarnings(data.warnings || []);
    if (data.overlay) {
      $("overlay-img").src = data.overlay;
      $("overlay-wrap").classList.remove("hidden");
      $("overlay-img").classList.remove("hidden");
      $("btn-toggle-overlay").textContent = "Hide";
    }
    $("dropzone-title").textContent = "Screenshot imported! Review & solve";
    $("dropzone-sub").textContent = `Detected ${(data.rack || []).length} rack tiles and multiplier board`;
    if (data.rack_letters && !data.rack_letters.includes("?")) await runSolve();
  } catch (err) {
    if (seq !== state.parseSeq) return;
    $("dropzone-title").textContent = "Could not parse screenshot";
    $("dropzone-sub").textContent = err.message;
    showWarnings([`Screenshot parsing failed: ${err.message}. You can enter the board and rack manually below.`]);
  }
}

function saveLocalDict(id, label, words) {
  try {
    // Only persist lengths 2..6 to stay well under localStorage quota (~270 KB for CSW24)
    const compact = words.filter((w) => w.length >= 2 && w.length <= 6);
    localStorage.setItem(SAVED_DICT_KEY, JSON.stringify({ id, label, words: compact }));
    $("btn-forget-dict").classList.remove("hidden");
    return true;
  } catch {
    return false;
  }
}

function restoreLocalDict() {
  try {
    const raw = localStorage.getItem(SAVED_DICT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.words) || parsed.words.length === 0) {
      return null;
    }
    const cleanWords = parsed.words.filter((w) => typeof w === "string" && /^[A-Z]{2,8}$/.test(w));
    if (cleanWords.length === 0) return null;
    state.customDicts.set(parsed.id, { label: parsed.label || `Saved: ${parsed.id}`, words: cleanWords });
    $("btn-forget-dict").classList.remove("hidden");
    return parsed.id;
  } catch {
    return null;
  }
}

function forgetLocalDict() {
  try {
    localStorage.removeItem(SAVED_DICT_KEY);
  } catch { /* ignore */ }
  state.customDicts.clear();
  $("btn-forget-dict").classList.add("hidden");
  refreshDictSelect("wwf");
  showNotice("Cleared saved local dictionary. Switched back to Words With Friends (NWL2023 + 119 2-letter).");
}

async function handleDictUpload(file) {
  if (!file) return;
  showNotice("");
  showWarnings([]);
  try {
    let words = [];
    let label = "";
    if (file.name.toLowerCase().endsWith(".lxd")) {
      const buf = await file.arrayBuffer();
      const decoded = window.LxdDecoder.decodeLxdBuffer(buf);
      words = decoded.words.filter((w) => w.length >= 2 && w.length <= 8);
      label = `Local: ${decoded.meta.name || file.name} (${words.length.toLocaleString()} words, 2–8)`;
    } else {
      const text = await file.text();
      words = Array.from(new Set(
        text.split(/\r?\n/).map((w) => w.trim().toUpperCase()).filter((w) => /^[A-Z]{2,8}$/.test(w))
      )).sort();
      if (words.length === 0) throw new Error("No valid A-Z words (length 2–8) found in file.");
      label = `Local: ${file.name} (${words.length.toLocaleString()} words)`;
    }
    const id = `local:${file.name}`;
    state.customDicts.set(id, { label, words });
    const persisted = saveLocalDict(id, `Saved: ${file.name} (lengths 2–6)`, words);
    refreshDictSelect(id);
    showNotice(
      `Loaded "${file.name}" locally in your browser (${words.length.toLocaleString()} words, length 2–8)` +
      (persisted ? " and saved it as your default on this device." : ".")
    );
  } catch (err) {
    showWarnings([`Dictionary load failed: ${err.message}`]);
  }
}

function saveBannedWords() {
  try {
    localStorage.setItem(BANNED_WORDS_KEY, JSON.stringify([...state.bannedWords].sort()));
  } catch { /* ignore */ }
  updateBannedBtn();
}

function restoreBannedWords() {
  try {
    const raw = localStorage.getItem(BANNED_WORDS_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      for (const w of arr) {
        if (typeof w === "string" && /^[A-Z]+$/.test(w)) state.bannedWords.add(w);
      }
    }
  } catch { /* ignore */ }
  updateBannedBtn();
}

function updateBannedBtn() {
  const btn = $("btn-clear-banned");
  if (!btn) return;
  const n = state.bannedWords.size;
  btn.textContent = `Reset excluded (${n})`;
  btn.classList.toggle("hidden", n === 0);
}

async function runSolve({ keepRevealed = false } = {}) {
  const rack = ($("rack-input").value || "").toUpperCase().replace(/[^A-Z]/g, "");
  if (!rack) {
    $("results-error").textContent = "Please enter at least one rack letter.";
    $("results-error").classList.remove("hidden");
    return;
  }

  const seq = ++state.solveSeq;
  cancelAnimations();
  if (!keepRevealed) state.boardRevealed = false;
  $("results-empty").classList.add("hidden");
  $("results-content").classList.add("hidden");
  $("results-error").classList.add("hidden");
  $("results-loading").classList.remove("hidden");
  $("btn-solve").disabled = true;

  const ticker = $("loading-score-ticker");
  ticker.textContent = "00";
  state.loadingTickerId = setInterval(() => {
    ticker.textContent = String(10 + Math.floor(Math.random() * 98)).padStart(2, "0");
  }, 55);

  const tileValues = {};
  for (const ch of new Set(rack)) tileValues[ch] = getEffectiveValue(ch);

  const rawTopK = parseInt($("top-k").value, 10);
  const rawBonus = parseInt($("all-bonus").value, 10);
  const dictId = $("dict-select").value;

  try {
    const rawWords = await getDictionaryWords(dictId);
    const words = state.bannedWords.size > 0
      ? rawWords.filter((w) => !state.bannedWords.has(w))
      : rawWords;
    const data = await runSolverInWorker({
      multipliers: state.multipliers,
      rack,
      dict_id: dictId,
      words,
      tile_values: tileValues,
      value_preset: $("value-preset").value,
      min_word_len: parseInt($("min-len").value, 10) || 2,
      require_connected: $("req-connected").checked,
      require_all_tiles: $("req-all-tiles").checked,
      all_tiles_bonus: Number.isFinite(rawBonus) ? Math.max(0, Math.min(500, rawBonus)) : 0,
      word_mult_mode: $("wm-mode").value,
      top_k: Number.isFinite(rawTopK) ? Math.max(1, Math.min(20, rawTopK)) : 5,
      time_limit_ms: 15000,
    });
    if (seq !== state.solveSeq) return;
    state.lastResult = data;
    state.activeSolIdx = 0;
    state.boardRevealed = keepRevealed;
    renderResults({ animateScore: true, animateBoard: keepRevealed });
  } catch (err) {
    if (seq !== state.solveSeq) return;
    $("results-error").textContent = err.message;
    $("results-error").classList.remove("hidden");
    $("results-empty").classList.remove("hidden");
  } finally {
    if (seq === state.solveSeq) {
      if (state.loadingTickerId !== null) {
        clearInterval(state.loadingTickerId);
        state.loadingTickerId = null;
      }
      $("results-loading").classList.add("hidden");
      $("btn-solve").disabled = false;
    }
  }
}

function renderResults({ animateScore = false, animateBoard = false } = {}) {
  cancelAnimations();
  const data = state.lastResult;
  if (!data || !data.solutions || data.solutions.length === 0) {
    $("results-error").textContent = "No valid board solution found with these letters and rules.";
    $("results-error").classList.remove("hidden");
    $("results-empty").classList.remove("hidden");
    return;
  }

  $("results-content").classList.remove("hidden");
  const sol = data.solutions[state.activeSolIdx];
  const tiedCount = data.solutions.filter((s) => s.score === sol.score).length;
  const metaText = `${sol.tiles_used}/${data.rack.length} tiles · ${sol.words.length} words` +
    (tiedCount > 1 ? ` · ${tiedCount} tied at ${sol.score}` : "");

  $("stat-time").textContent = `${data.elapsed_ms.toFixed(1)} ms`;
  $("stat-nodes").textContent = data.nodes.toLocaleString();
  $("stat-words").textContent = data.playable_words.toLocaleString();
  $("stat-ub").textContent = String(data.upper_bound);

  if (animateScore) {
    animateScoreCounter(sol.score, metaText, data.optimal_proven, data.status === "timeout");
  } else {
    $("hero-score").textContent = String(sol.score);
    $("hero-score").className = "hero-score";
    $("hero-meta-line").textContent = metaText;
    const statusEl = $("hero-status");
    if (data.optimal_proven) {
      statusEl.textContent = "PROVEN OPTIMAL";
      statusEl.className = "status-pill";
    } else {
      statusEl.textContent = data.status === "timeout" ? "TIME LIMIT (BEST FOUND)" : "BEST FOUND";
      statusEl.className = "status-pill timeout";
    }
  }

  $("spoiler-target-score").textContent = String(sol.score);
  if (!state.boardRevealed) {
    $("spoiler-gate").classList.remove("hidden");
    $("solution-details").classList.add("hidden");
    return;
  }
  $("spoiler-gate").classList.add("hidden");
  $("solution-details").classList.remove("hidden");

  const tabs = $("sol-tabs");
  tabs.innerHTML = "";
  data.solutions.forEach((s, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sol-tab" + (i === state.activeSolIdx ? " active" : "");
    btn.textContent = `#${i + 1}: ${s.score} pts`;
    btn.addEventListener("click", () => {
      state.activeSolIdx = i;
      renderResults({ animateScore: s.score !== sol.score, animateBoard: true });
    });
    tabs.appendChild(btn);
  });

  const solvedMults = data.multipliers || state.multipliers;
  const g = $("solved-grid");
  g.className = "grid solved-grid";
  g.dataset.size = String(Math.max(data.rows, data.cols));
  g.style.gridTemplateColumns = `repeat(${data.cols}, 1fr)`;
  g.innerHTML = "";
  const cellEls = [];
  const tileEls = [];
  const placedOrder = [];

  for (let r = 0; r < data.rows; r++) {
    const rowEls = [];
    const rowTiles = [];
    for (let c = 0; c < data.cols; c++) {
      const m = (solvedMults[r] && solvedMults[r][c]) || "";
      const cell = document.createElement("div");
      cell.className = "cell" + (m ? ` mult-${m}` : "");
      const letter = sol.grid[r][c];
      let tileEl = null;
      if (!letter) {
        const lbl = MULT_LABELS[m] || { big: "", sub: "" };
        if (lbl.big) {
          cell.innerHTML = `<span class="cell-mult-big">${lbl.big}</span><span class="cell-mult-sub">${lbl.sub}</span>`;
        }
      } else {
        tileEl = document.createElement("div");
        tileEl.className = animateBoard && !prefersReducedMotion() ? "tile-placed pre-drop" : "tile-placed";
        tileEl.textContent = letter;
        const tv = document.createElement("span");
        tv.className = "tile-val";
        tv.textContent = String(data.tile_values[letter] ?? getEffectiveValue(letter));
        tileEl.appendChild(tv);
        if (m) {
          const mc = document.createElement("span");
          mc.className = "tile-mult-chip";
          mc.textContent = m;
          tileEl.appendChild(mc);
        }
        cell.appendChild(tileEl);
        placedOrder.push(tileEl);
      }
      g.appendChild(cell);
      rowEls.push(cell);
      rowTiles.push(tileEl);
    }
    cellEls.push(rowEls);
    tileEls.push(rowTiles);
  }

  const wl = $("word-list");
  wl.innerHTML = "";
  const wordCards = [];
  let sum = sol.bonus || 0;
  for (const w of sol.words) {
    sum += w.score;
    const card = document.createElement("div");
    card.className = animateBoard && !prefersReducedMotion() ? "word-card pre-reveal" : "word-card";
    const parts = w.tiles.map((t) =>
      t.lm > 1 ? `${t.letter}(${t.val}×${t.lm})` : `${t.letter}(${t.val})`
    ).join(" + ");
    const math = w.mult > 1 ? `(${parts}) × ${w.mult}W` : parts;
    card.innerHTML = `
      <div class="word-card-top">
        <div>
          <span class="word-name">${escapeHtml(w.word)}</span>
          <span class="word-dir">${w.dir === "H" ? "Across" : "Down"}</span>
        </div>
        <span class="word-right">
          <span class="word-pts">${w.score}</span>
          <button class="word-ban-btn" type="button" title="Exclude '${escapeHtml(w.word)}' and re-solve">×</button>
        </span>
      </div>
      <div class="word-math">${math}</div>
    `;
    const banBtn = card.querySelector(".word-ban-btn");
    banBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.bannedWords.add(w.word);
      saveBannedWords();
      showNotice(`Excluded "${w.word}" (not accepted by game) and re-solved.`);
      runSolve({ keepRevealed: true });
    });
    card.addEventListener("mouseenter", () => {
      g.classList.add("highlighting");
      for (const t of w.tiles) cellEls[t.r][t.c].classList.add("hl");
    });
    card.addEventListener("mouseleave", () => {
      g.classList.remove("highlighting");
      for (const t of w.tiles) cellEls[t.r][t.c].classList.remove("hl");
    });
    wl.appendChild(card);
    wordCards.push({ card, word: w });
  }

  if (sol.bonus > 0) {
    const bonusCard = document.createElement("div");
    bonusCard.className = animateBoard && !prefersReducedMotion() ? "word-card pre-reveal" : "word-card";
    bonusCard.innerHTML = `
      <div class="word-card-top">
        <span class="word-name">All-tiles bonus</span>
        <span class="word-pts">+${sol.bonus}</span>
      </div>
      <div class="word-math">Used all ${sol.tiles_used} rack tiles</div>
    `;
    wl.appendChild(bonusCard);
    wordCards.push({ card: bonusCard, word: { word: "BONUS", score: sol.bonus, tiles: [] } });
  }

  const runningBar = $("anim-running-bar");
  const runningWord = $("anim-running-word");
  const runningScore = $("anim-running-score");

  if (!animateBoard || prefersReducedMotion()) {
    runningBar.classList.add("hidden");
    $("breakdown-sum").textContent = `Total: ${sum}`;
    return;
  }

  runningBar.classList.remove("hidden");
  runningWord.textContent = "Placing tiles…";
  runningScore.textContent = "0 pts";
  $("breakdown-sum").textContent = "Total: 0";

  const tileDelay = 75;
  placedOrder.forEach((tileEl, idx) => {
    scheduleAnim(() => {
      tileEl.classList.remove("pre-drop");
      tileEl.classList.add("dropping");
    }, 60 + idx * tileDelay);
  });

  const phase2Start = 60 + placedOrder.length * tileDelay + 280;
  const wordDelay = 300;
  let runningTotal = 0;

  wordCards.forEach(({ card, word }, idx) => {
    scheduleAnim(() => {
      runningTotal += word.score;
      runningWord.textContent = `${word.word} (+${word.score})`;
      runningScore.textContent = `${runningTotal} pts`;
      $("breakdown-sum").textContent = `Total: ${runningTotal}`;
      card.classList.remove("pre-reveal");
      card.classList.add("reveal-pop");

      for (const t of word.tiles) {
        const te = tileEls[t.r][t.c];
        if (te) {
          te.classList.remove("dropping", "word-pulse");
          void te.offsetWidth;
          te.classList.add("word-pulse");
        }
      }
      if (word.tiles.length > 0) {
        const mid = word.tiles[Math.floor(word.tiles.length / 2)];
        const host = cellEls[mid.r][mid.c];
        const pop = document.createElement("span");
        pop.className = "tile-score-float";
        pop.textContent = `+${word.score}`;
        host.appendChild(pop);
        scheduleAnim(() => pop.remove(), 980);
      }
    }, phase2Start + idx * wordDelay);
  });

  scheduleAnim(() => {
    runningWord.textContent = "Done! Final total";
    runningScore.textContent = `${sum} pts`;
    $("breakdown-sum").textContent = `Total: ${sum}`;
    fireScoreBurst();
  }, phase2Start + wordCards.length * wordDelay + 120);
}

// Event bindings
$("grid-size").addEventListener("change", (e) => {
  const [r, c] = e.target.value.split("x").map(Number);
  initGrid(r, c);
});
$("rack-input").addEventListener("input", renderRack);
$("value-preset").addEventListener("change", () => {
  state.tileValueOverrides = {};
  renderRack();
});
$("btn-solve").addEventListener("click", runSolve);
$("btn-example").addEventListener("click", () => applyExample(true));
$("btn-reveal-board").addEventListener("click", () => {
  state.boardRevealed = true;
  renderResults({ animateScore: false, animateBoard: true });
});
$("btn-replay-anim").addEventListener("click", () => renderResults({ animateScore: false, animateBoard: true }));
$("btn-hide-board").addEventListener("click", () => {
  state.boardRevealed = false;
  renderResults({ animateScore: false, animateBoard: false });
});
$("btn-clear").addEventListener("click", () => {
  cancelAnimations();
  state.boardRevealed = false;
  state.lastResult = null;
  initGrid(state.rows, state.cols);
  $("rack-input").value = "";
  state.tileValueOverrides = {};
  renderRack();
  showNotice("");
  showWarnings([]);
  $("overlay-wrap").classList.add("hidden");
  $("results-content").classList.add("hidden");
  $("results-error").classList.add("hidden");
  $("results-empty").classList.remove("hidden");
});
$("btn-toggle-overlay").addEventListener("click", () => {
  const img = $("overlay-img");
  $("btn-toggle-overlay").textContent = img.classList.toggle("hidden") ? "Show" : "Hide";
});
$("file-screenshot").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) handleScreenshotFile(f);
  e.target.value = "";
});
$("file-dict").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) handleDictUpload(f);
  e.target.value = "";
});

const dz = $("dropzone");
["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("dragover"); }));
["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("dragover"); }));
dz.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) handleScreenshotFile(f);
});

window.addEventListener("paste", (e) => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const item of items) {
    if (item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) { e.preventDefault(); handleScreenshotFile(f); break; }
    }
  }
});
$("btn-forget-dict").addEventListener("click", forgetLocalDict);
$("btn-clear-banned").addEventListener("click", () => {
  state.bannedWords.clear();
  saveBannedWords();
  showNotice("Cleared all excluded words.");
  if (state.lastResult) runSolve({ keepRevealed: state.boardRevealed });
});
$("rack-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") runSolve();
});

restoreBannedWords();
const savedDictId = restoreLocalDict();
refreshDictSelect(savedDictId || "wwf");
applyExample(false);
