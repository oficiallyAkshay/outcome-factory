// The live client load of 2026-12-20 on the replay board (tests/fixtures/serve-idle.mjs, where the page is described): three pages
// of the app, 18 connections, with one job and with three jobs running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_MAX, TICKS_MAX, WINDOW_MS, LIVE_OUTCOMES, replay, report, page } from './fixtures/serve-idle.mjs';

for (const jobs of [1, 3]) test(`the live client load (18 connections, 3 change streams) with ${jobs} job${jobs > 1 ? 's' : ''} running keeps the engine to its counted work in ${WINDOW_MS / 1000} s`, { timeout: 900_000 }, async () => {
  let pages = [];
  const once = async () => { const r = await replay(base => { pages = [page(base), page(base), page(base)]; return () => { for (const p of pages) p.stop(); }; }, LIVE_OUTCOMES, jobs); return { r, reads: pages.reduce((n, p) => n + p.reads(), 0) }; };
  // Pass or fail comes from the work the engine does (the counts below), never from how fast the runner is: a shared runner
  // preempts the engine's window and not the calibration loops (65.8 and 63.1 loops against a bar of 60, with the counts within
  // their limits, the same code at 20 to 28 on a Mac). The loops are printed; only a cost many times the usual one fails.
  const { r, reads } = await once();
  report(r, `${jobs} job(s), 3 pages, ${reads} whole-board reads, ${r.builds} list builds, ${r.steps} step writes`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(reads >= 3, `each page read the board (${reads} reads)`);
  // The budget that does not depend on the machine: an act write, and a step write that leaves every waiting step and every run that
  // only re-checks a wait as it was, change no reason, lane or order, so only the first read builds the ticket list; the acts and
  // steps of all the jobs reuse it (live 2026-12-20: built again by most reads; on main after pull request 427, built again by each
  // running step write, two builds a window and 10.6 percent busy with one job on the CI Mac).
  assert.ok(r.steps >= 1, 'a job wrote a step in the window');
  // The throughput forecast plays the whole queue, so with a window open it is worked out again at most once in 4 s after a change: each
  // of those may build the list once, so the window allows one build for the first read and one for each gap.
  const MAX_BUILDS = 1 + Math.floor(WINDOW_MS / 4000);
  assert.ok(r.builds <= MAX_BUILDS, `the ticket list was built ${r.builds} times (over ${MAX_BUILDS}) for ${r.steps} step writes in the window: an act or a running step write built it again`);
  // Work counts, fixed: the ticks of the window (the 10 s beat and the events) and the whole-board reads of three pages (3 to 4 each).
  assert.ok(r.ticks <= TICKS_MAX, `the engine ticked ${r.ticks} times in the window, over ${TICKS_MAX}`);
  assert.ok(reads <= 15, `the pages read the whole board ${reads} times in the window, over 15`);
  // The test timeout is only a guard against a hang: under full load the replay takes several times its 30 s.
  // The time as a printed number, with a bar only for a cost many times the usual one (the usual is 20 to 28 loops).
  const WAY_OVER = BUSY_MAX * 4;
  assert.ok(r.units <= WAY_OVER, `the engine used ${r.units.toFixed(1)} calibration loops of CPU (${(r.cpuMs / 1000).toFixed(2)} CPU s, loop ${r.calibMs.toFixed(1)} ms, ${r.ticks} ticks, ${reads} whole-board reads), over ${WAY_OVER}`);
});
