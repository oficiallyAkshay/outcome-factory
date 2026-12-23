// The live board and app of 2026-12-20 on the replay (tests/fixtures/serve-idle.mjs, where the board and the app's reads are
// described): the board at its live size, one app window reading every 5 s, one job running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_MAX, TICKS_MAX, WINDOW_MS, LIVE_OUTCOMES, CARDS, replay, report, poller } from './fixtures/serve-idle.mjs';

test(`the live board and app of 2026-12-20 with one job running keep the engine under ${BUSY_MAX} calibration loops of CPU in ${WINDOW_MS / 1000} s`, { timeout: 120_000 }, async () => {
  let app;
  const cards = Array.from({ length: CARDS }, (_, i) => `K-${i * 5}-0`);
  const r = await replay(base => { app = poller(base, cards); return app.stop; }, LIVE_OUTCOMES, 1, true);
  report(r, `the live board, one app window reading every 5 s (${app.reads()} reads), ${r.writes} ticket writes, ${r.builds} list builds`);
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(app.reads() >= 2, `the app read the board (${app.reads()} reads)`);
  // The budget that does not depend on the machine: the outcome its producer pass filled once is not written again.
  assert.equal(r.writes, 0, `the engine wrote tickets ${r.writes} times in the window with nothing new to write`);
  assert.ok(r.builds <= 1, `the ticket list was built ${r.builds} times in the window`);
  assert.ok(r.ticks <= TICKS_MAX, `the engine ticked ${r.ticks} times in the window, over ${TICKS_MAX}`);
  assert.ok(app.reads() <= 5, `the app read the board ${app.reads()} times in the window, over 5 (one read every 5 s)`);
  assert.ok(r.units <= BUSY_MAX, `the engine used ${r.units.toFixed(1)} calibration loops of CPU (${(r.cpuMs / 1000).toFixed(2)} CPU s, loop ${r.calibMs.toFixed(1)} ms, ${r.ticks} ticks), over ${BUSY_MAX}`);
});
