// Joins the passes that arrive together. A wake from another process (the wake file, src/db.mjs) joins the next pass: many job writes
// close together make one pass, not one each. It never waits longer than GAP_MS from the start of the last pass, and never longer than
// three passes take, so a small board stays quick. A wake of this process is not held: `go` runs at once.
export const GAP_MS = 400;
export function pace(run, { now = Date.now, later = setTimeout, stop = clearTimeout } = {}) {
  let began = -Infinity, took = 0, timer = null;
  const go = () => { stop(timer); timer = null; return run(); };
  return {
    // A pass that starts now sees every write made so far, so no joined wake is left to wait for.
    began: () => { began = now(); stop(timer); timer = null; },
    ended: () => { took = now() - began; },
    go,
    soon: () => {
      if (timer) return;
      // Never more than the gap, also when the clock stepped back since the last pass began.
      const gap = Math.min(GAP_MS, 3 * took), left = Math.min(gap, began + gap - now());
      if (left <= 0) return go();
      timer = later(go, left); timer?.unref?.();
    },
    close: () => { stop(timer); timer = null; },
  };
}
