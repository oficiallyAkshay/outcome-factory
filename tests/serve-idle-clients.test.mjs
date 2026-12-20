// The live client load of 2026-12-20 on the replay board (tests/fixtures/serve-idle.mjs, where the page is described): three pages
// of the app, 18 connections, with one job and with three jobs running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_MIN, WINDOW_MS, LIVE_OUTCOMES, replay, report, page } from './fixtures/serve-idle.mjs';

for (const jobs of [1, 3]) test(`the live client load (18 connections, 3 change streams) with ${jobs} job${jobs > 1 ? 's' : ''} running leaves the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 60_000 }, async () => {
  let pages = [];
  const r = await replay(base => { pages = [page(base), page(base), page(base)]; return () => { for (const p of pages) p.stop(); }; }, LIVE_OUTCOMES, jobs);
  const reads = pages.reduce((n, p) => n + p.reads(), 0);
  report(r, `${jobs} job(s), 3 pages, ${reads} whole-board reads, ${r.builds} list builds, ${r.steps} step writes`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(reads >= 3, `each page read the board (${reads} reads)`);
  // The budget that does not depend on the machine: an act write, and a step write that leaves every waiting step and every run that
  // only re-checks a wait as it was, change no reason, lane or order, so only the first read builds the ticket list; the acts and
  // steps of all the jobs reuse it (live 2026-12-20: built again by most reads; on main after pull request 427, built again by each
  // running step write, two builds a window and 10.6 percent busy with one job on the CI Mac).
  assert.ok(r.steps >= 1, 'a job wrote a step in the window');
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times for ${r.steps} step writes in the window: an act or a running step write built it again`);
  assert.ok(r.idle >= IDLE_MIN, `the engine was busy ${(r.busy * 100).toFixed(1)} percent of the window (${r.ticks} ticks, ${reads} whole-board reads): idle under ${IDLE_MIN * 100} percent`);
});
