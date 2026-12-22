// A step that needs a moment with no run in progress on the other machine (remote slots) says so with "waitsFor": "no-remote-run".
// It needs a condition, not the result of the tickets that run there: named as blockers, those of another outcome made its whole
// outcome wait on outcomes that watch for weeks. The engine holds that one run, looks at its own cells every QUIET_LOOK_MS, and runs
// the step again at the first look that finds no other run there. No ticket and no outcome gets a link, here or in the tracker.
import { cells } from './place.mjs';
import { event } from './until.mjs';

export const QUIET = 'no-remote-run';
export const QUIET_LOOK_MS = 60_000;

// The other runs that hold a cell on the other machine now (a burst cell is one of its cells).
export function farRuns(db, run) {
  const c = cells(db);
  return [...c.remote, ...c.burst].filter(r => r.id !== run);
}

// What ends the wait: the next look, never the tracker.
export const quietUntil = db => event(QUIET, { at: db.now() + QUIET_LOOK_MS });

// Why a quiet wait cannot be taken (a sentence for the agent), or null.
export function quietFault(db, run, { condition, remote }) {
  if (condition !== QUIET) return `"waitsFor" takes only "${QUIET}" (a moment with no run in progress on the other machine), not "${String(condition).slice(0, 80)}"`;
  if (!remote) return 'this engine sends no run to another machine, so there is nothing to wait for';
  if (!farRuns(db, run).length) return 'no other run is in progress on the other machine now, so the moment is here';
  return null;
}

// The instruction the resumed agent reads.
export const quietCame = () => 'No other run is in progress on the other machine now (you waited for that moment). Go on with the work at once: the engine does not keep the machine free, so a new run may start there.';
