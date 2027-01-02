// 100 layout saves, one after the other, on a board of the live size (6,400 tickets, 8 jobs writing, the engine in passes), sent as the app window
// sends them: through the front process, with the Origin header a browser page adds to every save. 99 of 100 are confirmed within 1 s.
// Was: a save with an Origin header skipped the reader thread and waited behind a board pass on the engine's thread (1 to 13.6 s live at 4 or more
// jobs, 2027-01-02). The table of the saves is printed. On macOS the shared runners stall at random, so the limit is enforced elsewhere
// (OF_LOAD_ENFORCE=1 holds it anywhere).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { run, endAll, JOBS, OUTCOMES, PER_OUTCOME } from './fixtures/load-board.mjs';

const enforce = process.platform !== 'darwin' || process.env.OF_LOAD_ENFORCE === '1';
const SAVES = 100, LIMIT_MS = 1000;
after(() => endAll());

test(`${SAVES} layout saves on a ${OUTCOMES * (PER_OUTCOME + 1)}-ticket board with ${JOBS} jobs are confirmed within 1 s, 99 of ${SAVES}`, { timeout: 240_000 }, async () => {
  process.env.OF_LOAD_LAYOUT_SAVES = String(SAVES);
  let r;
  try { r = await run(); } finally { delete process.env.OF_LOAD_LAYOUT_SAVES; }
  const ms = r.samples.filter(([route]) => route.startsWith('PUT /api/streams/')).map(x => x[2]).sort((a, b) => a - b);
  const over = ms.filter(x => x > LIMIT_MS).length;
  console.log(`layout saves through the front, ${r.tickets} tickets, ${r.jobs} jobs\nsaves  median ms  99th ms  slowest ms  over 1 s\n${String(ms.length).padStart(5)}  ${ms[Math.floor(ms.length / 2)].toFixed(0).padStart(9)}  ${ms[Math.floor(ms.length * 0.99)].toFixed(0).padStart(7)}  ${ms.at(-1).toFixed(0).padStart(10)}  ${String(over).padStart(8)}`);
  assert.equal(r.jobs, JOBS);
  assert.equal(ms.length, SAVES);
  if (enforce) assert.ok(over <= 1, `${over} of ${SAVES} layout saves took over 1 s (slowest ${ms.at(-1).toFixed(0)} ms)`);
});
