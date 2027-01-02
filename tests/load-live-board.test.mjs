// The load test of the live board's size (tests/fixtures/load-board.mjs): 6,400 tickets, 8 jobs writing, and a client in its own
// process reading and saving as the app window does. It prints one table of how long the window waits.
// A read whose slowest 1 in 100 waits over the limit fails the gate on Linux. On macOS the table is only printed: the shared macOS runners
// stall every route at random, and this test was 13 of the 17 failed macOS legs of pull requests in 4 hours, against 1 of 90 failed Linux
// legs (2026-12-28). OF_LOAD_ENFORCE=1 holds the limit anywhere.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { run, table, endAll, OUTCOMES, PER_OUTCOME, JOBS, WINDOW_MS } from './fixtures/load-board.mjs';

const enforce = process.platform !== 'darwin' || process.env.OF_LOAD_ENFORCE === '1';

// A failed or timed out test leaves its engine, front and client running: end them, so the shard ends with the test's result.
after(() => endAll());

test(`the window of a ${OUTCOMES * (PER_OUTCOME + 1)}-ticket board with ${JOBS} jobs writing is answered, and its waits are printed`, { timeout: 240_000 }, async () => {
  let r = await run(), t = table(r.samples, r.calibMs);
  const slowReads = x => x.rows.filter(y => y.slow && y.route.startsWith('GET ')).map(y => y.route);
  // A stall of a shared runner slows every route for a while, at random, and it can outlast one window (GET /api/version, 100 reads, middle 4 to
  // 11 ms, slowest 1 in 100 at 350 to 440 ms in both windows, 3 times in 7 days on Linux). A read that is really slow is slow in every window,
  // so a read fails the gate only when it is slow in 3 windows in a row.
  let still = new Set(slowReads(t));
  for (let w = 1; enforce && w < 3 && still.size; w++) {
    console.log(`window ${w}, slow reads: ${[...still].join(', ')}; another window runs`);
    r = await run(); t = table(r.samples, r.calibMs);
    still = new Set(slowReads(t).filter(x => still.has(x)));
  }
  if (enforce) t = { ...t, rows: t.rows.map(y => ({ ...y, slow: y.slow && still.has(y.route) })) };
  console.log(`load of the live board: ${r.tickets} tickets, ${r.jobs} jobs, ${WINDOW_MS / 1000} s window, board built in ${(r.built / 1000).toFixed(1)} s, ${enforce ? 'enforced' : 'reports only'}\n${t.text}`);
  const saves = r.samples.filter(([route]) => !route.startsWith('GET '));
  // The saves in a row that were confirmed within 1 s (the proof counts this run; its target is 50).
  let row = 0, best = 0;
  for (const [, , ms] of saves) { row = ms <= 1000 ? row + 1 : 0; best = Math.max(best, row); }
  console.log(`save route${' '.repeat(33)}n  slowest ms\n${[...new Set(saves.map(x => x[0]))].map(r => { const m = saves.filter(x => x[0] === r); return `${r.padEnd(40)} ${String(m.length).padStart(2)}  ${Math.max(...m.map(x => x[2])).toFixed(0).padStart(6)}`; }).join('\n')}`);
  console.log(`saves in a row confirmed within 1 s: ${best} of ${saves.length} (slowest ${Math.max(0, ...saves.map(s => s[2])).toFixed(0)} ms)`);
  assert.equal(r.jobs, JOBS);
  for (const route of ['GET /api/version', 'GET /api/tickets (500)', 'GET /api/tickets/:id', 'GET /api/tickets/:id (cold)', 'POST /api/tickets/:id/notes', 'GET /api/questions (open)', 'GET /api/stats', 'GET /api/runs (200)', 'GET /api/meters', 'GET /api/cells'])
    assert.ok(t.rows.some(x => x.route === route && x.n >= 1), `the client got answers on ${route}`);
  // No read of a window route falls back to the engine: each is answered by the reader or the front's own held copy (x-read-by names the process; a fall-back says engine).
  const NAMED = new Set(['GET /api/tickets (500)', 'GET /api/tickets/:id', 'GET /api/questions (open)', 'GET /api/stats', 'GET /api/runs (200)', 'GET /api/meters', 'GET /api/cells', 'GET /api/config', 'GET /api/lanes', 'GET /api/next', 'GET /api/tickets (whole)', 'GET /api/tickets (open)', 'GET /api/waiting', 'GET /api/tickets/:id/ci', 'GET /api/tickets/:id/proofs']);
  assert.deepEqual([...new Set(r.samples.filter(([route, , , by]) => NAMED.has(route) && by === 'engine').map(([route]) => route))], [], 'window reads answered by the engine');
  for (const route of NAMED) assert.ok(t.rows.some(x => x.route === route && x.n >= 1), `the client got answers on ${route}`);
  // A read that waits over the limit fails the gate. A save (POST) is printed, not enforced: the target is the reads.
  if (enforce) assert.deepEqual(slowReads(t), [], 'reads whose slowest 1 in 100 waited over the limit');
  // Every save of the window is confirmed inside 1 s, also while the tracker takes 3 s and the engine is in the middle of a pass (the proof
  // "Saves land at once" counts a save over 1 s as a miss). The limit is a fixed 1 s, not a count of loops.
  for (const route of ['PUT /api/tickets/:id/sign', 'PUT /api/tickets/:id/blockers', 'PUT /api/outcomes/:id/place', 'PUT /api/tickets/:id/line', 'POST /api/tickets/:id/answer', 'PUT /api/streams/:id/layout/:kind/:item', 'POST /api/lanes/:id', 'POST /api/config'])
    assert.ok(saves.some(([x]) => x === route), `the client made a save on ${route}`);
  if (enforce) assert.deepEqual(saves.filter(([, , ms]) => ms > 1000).map(([route, , ms]) => `${route} ${ms} ms`), [], 'saves confirmed after 1 s');
});
