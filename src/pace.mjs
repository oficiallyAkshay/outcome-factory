// Joins the passes that arrive together. A wake from another process (the wake file, src/db.mjs) joins the next pass: many job writes
// close together make one pass, not one each. It never waits longer than GAP_MS from the start of the last pass, and never longer than
// three passes take, so a small board stays quick. A pass that took long is followed by a rest as long as itself, at most REST_MS: on a
// large board a pass took longer than GAP_MS, so with the gap alone passes ran back to back, a whole core was in use and the API waited
// seconds for its turn. A wake of this process is not held: `go` runs at once, also in a rest.
export const GAP_MS = 400;
export const REST_MS = 2_000;
export function pace(run, { now = Date.now, later = setTimeout, stop = clearTimeout } = {}) {
  let began = -Infinity, ended = -Infinity, took = 0, timer = null, running = false, wanted = false;
  const go = () => { stop(timer); timer = null; return run(); };
  const soon = () => {
    if (running) { wanted = true; return; } // how long this pass takes sets the rest after it
    if (timer) return;
    // Never more than the gap or the rest, also when the clock stepped back since the last pass.
    const gap = Math.min(GAP_MS, 3 * took), rest = Math.min(REST_MS, took), at = now();
    const left = Math.max(Math.min(gap, began + gap - at), Math.min(rest, ended + rest - at));
    if (left <= 0) return go();
    timer = later(go, left); timer?.unref?.();
  };
  return {
    // A pass that starts now sees every write made so far, so no joined wake is left to wait for.
    began: () => { began = now(); running = true; wanted = false; stop(timer); timer = null; },
    ended: () => { ended = now(); took = ended - began; running = false; if (wanted) { wanted = false; soon(); } },
    go,
    soon,
    close: () => { stop(timer); timer = null; },
  };
}
