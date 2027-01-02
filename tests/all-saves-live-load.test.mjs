// Every save route of the window (an answer, a layout card, a lane, the settings), 40 rounds one after the other, on a board of the live size
// (6,400 tickets, 8 jobs writing, the engine in passes), sent through the front process with the Origin header a browser page adds. Each route
// has at most 1 of 40 saves over 1 s (the same 99-of-100 rule as the layout load test). The table of each route is printed. On macOS the shared runners stall at random, so the limit is enforced elsewhere
// (OF_LOAD_ENFORCE=1 holds it anywhere).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { run, endAll, JOBS, OUTCOMES, PER_OUTCOME } from './fixtures/load-board.mjs';

const enforce = process.platform !== 'darwin' || process.env.OF_LOAD_ENFORCE === '1';
const ROUNDS = 40, LIMIT_MS = 1000;
const ROUTES = ['POST /api/tickets/:id/answer', 'PUT /api/streams/:id/layout/:kind/:item', 'POST /api/lanes/:id', 'POST /api/config'];
after(() => endAll());

test(`every save route on a ${OUTCOMES * (PER_OUTCOME + 1)}-ticket board with ${JOBS} jobs is confirmed within 1 s`, { timeout: 300_000 }, async () => {
  process.env.OF_LOAD_ALL_SAVES = String(ROUNDS);
  let r;
  try { r = await run(); } finally { delete process.env.OF_LOAD_ALL_SAVES; }
  const rows = [`saves through the front, ${r.tickets} tickets, ${r.jobs} jobs`, `${'route'.padEnd(42)} saves  median ms  slowest ms  over 1 s`];
  const over = {};
  for (const route of ROUTES) {
    const ms = r.samples.filter(x => x[0] === route).map(x => x[2]).sort((a, b) => a - b);
    over[route] = ms.filter(x => x > LIMIT_MS).length;
    assert.ok(ms.length > 0, `no ${route} save was made`);
    rows.push(`${route.padEnd(42)} ${String(ms.length).padStart(5)}  ${ms[Math.floor(ms.length / 2)].toFixed(0).padStart(9)}  ${ms.at(-1).toFixed(0).padStart(10)}  ${String(over[route]).padStart(8)}`);
  }
  console.log(rows.join('\n'));
  assert.equal(r.jobs, JOBS);
  if (enforce) for (const route of ROUTES) assert.ok(over[route] <= 1, `${over[route]} ${route} saves took over 1 s`);
});
