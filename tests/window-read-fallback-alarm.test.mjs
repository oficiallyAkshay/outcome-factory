// A window read of a reader route that the engine answered at 4 or more jobs is counted by route and raises an alarm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { fallbackRoute, READER_ROUTES } from '../src/window-times.mjs';

const row = (what, extra = {}) => ({ at: 1, kind: 'read', ms: 40, jobs: 4, ok: true, what, by: 'engine', ...extra });

test('each of the eight reader routes answered by the engine at 4 jobs is counted and alarmed; a reader answer or fewer jobs is not', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'wr-')), 'state', 'w.jsonl'), db = open();
  const srv = createApi(db, { windowTimes: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const post = rows => fetch(`${base}/api/window-times`, { method: 'POST', body: JSON.stringify({ rows }) });
    assert.deepEqual(READER_ROUTES, ['stats', 'runs', 'cells', 'questions', 'meters', 'config', 'next', 'lanes', 'tickets', 'tickets/{id}']);
    await post([...READER_ROUTES.map(r => row(`GET ${r}`)), row('GET stats', { by: 'reader' }), row('GET runs', { jobs: 3 })]);
    const got = await (await fetch(`${base}/api/window-times`)).json();
    assert.deepEqual(got.fellBack, Object.fromEntries(READER_ROUTES.map(r => [r, 1])));
    const keys = db.alarms().map(a => a.key);
    for (const r of READER_ROUTES) assert.ok(keys.includes(`engine:read-fell-back:${r}`), r);
    assert.deepEqual(got.answeredBy.stats, { reader: 1, kept: 0, engine: 1, unnamed: 0 });
    assert.deepEqual(got.answeredBy.runs, { reader: 0, kept: 0, engine: 1, unnamed: 0 }, 'a read at 3 jobs is not counted');
  } finally { srv.close(); }
});

test('fallbackRoute names only a reader route answered by the engine', () => {
  assert.equal(fallbackRoute(row('GET cells')), 'cells');
  assert.equal(fallbackRoute(row('GET cells', { by: 'kept' })), null);
  assert.equal(fallbackRoute(row('GET tickets')), 'tickets');
  assert.equal(fallbackRoute(row('GET tickets/{id}', { by: 'reader' })), null);
  assert.equal(fallbackRoute(row('GET save')), null);
});
