/* Web Worker running the exact JS branch-and-bound solver off the main thread. */
importScripts("solver_js.js");

self.onmessage = function (e) {
  const { id, params } = e.data || {};
  try {
    const result = self.GriddleSolverJS.solvePuzzleJS(params);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
