// The live client load of 2026-12-20 on the replay board (tests/fixtures/serve-idle.mjs, where the page is described): three pages
// of the app, 18 connections, with one job and with three jobs running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_MAX, TICKS_MAX, WINDOW_MS, LIVE_OUTCOMES, replay, report, page } from './fixtures/serve-idle.mjs';

const WINDOWS = 5;
for (const jobs of [1, 3]) test(`the live client load (18 connections, 3 change streams) with ${jobs} job${jobs > 1 ? 's' : ''} running keeps the engine under ${BUSY_MAX} calibration loops of CPU in ${WINDOW_MS / 1000} s`, { timeout: 200_000 }, async () => {
  let pages = [];
  const once = async () => { const r = await replay(base => { pages = [page(base), page(base), page(base)]; return () => { for (const p of pages) p.stop(); }; }, LIVE_OUTCOMES, jobs); return { r, reads: pages.reduce((n, p) => n + p.reads(), 0) }; };
  // A shared CI runner can preempt the engine's window and not the calibration loops (65.8 loops once on a runner, 20 to 28 on a Mac):
  // a window over the bar is measured again, up to five windows, and the lowest count counts (60.8 and 60.9 loops against 60 on a runner in
  // three windows each, the same code at 20 to 28 on a Mac). A run that does more work is over the bar in every window.
  let { r, reads } = await once();
  for (let n = 1; n < WINDOWS && r.units > BUSY_MAX; n++) { const again = await once(); if (again.r.units < r.units) ({ r, reads } = again); }
  report(r, `${jobs} job(s), 3 pages, ${reads} whole-board reads, ${r.builds} list builds, ${r.steps} step writes`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(reads >= 3, `each page read the board (${reads} reads)`);
  // The budget that does not depend on the machine: an act write, and a step write that leaves every waiting step and every run that
  // only re-checks a wait as it was, change no reason, lane or order, so only the first read builds the ticket list; the acts and
  // steps of all the jobs reuse it (live 2026-12-20: built again by most reads; on main after pull request 427, built again by each
  // running step write, two builds a window and 10.6 percent busy with one job on the CI Mac).
  assert.ok(r.steps >= 1, 'a job wrote a step in the window');
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times for ${r.steps} step writes in the window: an act or a running step write built it again`);
  // Work counts, fixed: the ticks of the window (the 10 s beat and the events) and the whole-board reads of three pages (3 to 4 each).
  assert.ok(r.ticks <= TICKS_MAX, `the engine ticked ${r.ticks} times in the window, over ${TICKS_MAX}`);
  assert.ok(reads <= 15, `the pages read the whole board ${reads} times in the window, over 15`);
  // The time bar: the engine's CPU in the window against a loop the same process measured at the same moment.
  assert.ok(r.units <= BUSY_MAX, `the engine used ${r.units.toFixed(1)} calibration loops of CPU (${(r.cpuMs / 1000).toFixed(2)} CPU s, loop ${r.calibMs.toFixed(1)} ms, ${r.ticks} ticks, ${reads} whole-board reads), over ${BUSY_MAX}`);
});
