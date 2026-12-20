// The live board and app of 2026-12-20 on the replay (tests/fixtures/serve-idle.mjs, where the board and the app's reads are
// described): the board at its live size, one app window reading every 5 s, one job running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_MIN, WINDOW_MS, LIVE_OUTCOMES, CARDS, replay, report, poller } from './fixtures/serve-idle.mjs';

test(`the live board and app of 2026-12-20 with one job running leave the engine idle at least ${IDLE_MIN * 100} percent of ${WINDOW_MS / 1000} s`, { timeout: 120_000 }, async () => {
  let app;
  const cards = Array.from({ length: CARDS }, (_, i) => `K-${i * 5}-0`);
  const r = await replay(base => { app = poller(base, cards); return app.stop; }, LIVE_OUTCOMES, 1, true);
  report(r, `the live board, one app window reading every 5 s (${app.reads()} reads), ${r.writes} ticket writes, ${r.builds} list builds`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(app.reads() >= 2, `the app read the board (${app.reads()} reads)`);
  // The budget that does not depend on the machine: the outcome its producer pass filled once is not written again.
  assert.equal(r.writes, 0, `the engine wrote tickets ${r.writes} times in the window with nothing new to write`);
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times in the window`);
  assert.ok(r.idle >= IDLE_MIN, `the engine was busy ${(r.busy * 100).toFixed(1)} percent of the window (${r.ticks} ticks): idle under ${IDLE_MIN * 100} percent`);
});
