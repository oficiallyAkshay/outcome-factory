// A bad reading of the reader writes each difference (route, ticket, field, held value, full-read value) to a file in the board state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSampler } from '../src/front-sample.mjs';
import { keepReading, DIFFERENCES_FILE } from '../src/front-watch.mjs';

test('each difference is listed by route, ticket and field, and written to the board state', async () => {
  const board = { rows: [{ id: 'T-1', title: 'a', heat: 1 }, { id: 'T-2', title: 'b' }], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  const s = createSampler({ read, peek: async () => board.change, sleep: async () => {}, settleMs: 0 });
  await s.fill();
  board.rows = [{ id: 'T-1', title: 'a2', heat: 2 }, { id: 'T-3', title: 'c' }]; board.change = 6; // no stream message arrives
  s.healed = true; // a second bad reading in a row, so it is not healed
  const r = await s.sample();
  assert.equal(r.ok, false);
  const key = d => `${d.ticket}/${d.field}`;
  assert.deepEqual(r.list.map(key).sort(), ['T-1/heat', 'T-1/title', 'T-2/(row)', 'T-3/(row)']);
  const t = r.list.find(d => key(d) === 'T-1/title');
  assert.deepEqual(t, { route: '/api/tickets', ticket: 'T-1', field: 'title', held: '"a"', full: '"a2"' });
  const dir = mkdtempSync(join(tmpdir(), 'reader-diff-'));
  try {
    const guard = { reading() {}, active: () => true };
    keepReading({ guard, alarm() {}, stateDir: dir }, r);
    const file = JSON.parse(readFileSync(join(dir, DIFFERENCES_FILE), 'utf8'));
    assert.equal(file.differences.length, 4);
    assert.equal(file.count, r.differences);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
