// The reader's held board is compared with a full read. A board that moves every second tears a read made of pages (a row slips from one
// page to the next between two requests), so the full read must come in one answer, and a held board is never built from a torn read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createSampler } from '../src/front-sample.mjs';

test('GET /api/tickets?all=1 answers the whole list in one response, beyond the page limit', async () => {
  const db = open();
  for (let i = 0; i < 7; i++) db.upsertTicket({ id: `W-${i}`, source: 't', title: `ticket ${i}`, job: 'build', body: 'text' });
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const paged = await (await fetch(`${base}/api/tickets?limit=3&offset=3`)).json();
    assert.equal(paged.length, 3);
    const r = await fetch(`${base}/api/tickets?all=1&limit=3`);
    assert.equal(r.status, 200);
    const rows = await r.json();
    assert.equal(rows.length, Number(r.headers.get('x-total-count')));
    assert.equal(rows.length, 7);
    assert.ok(r.headers.get('x-change'));
  } finally { srv.close(); }
});

test('a held board is never built from a torn read: the sample waits for a whole one', async () => {
  const rows = [{ id: 'A', v: 1 }, { id: 'B', v: 1 }, { id: 'C', v: 1 }];
  let torn = true;
  const read = async () => (torn ? { rows: [rows[0], rows[0], rows[2]], change: 7, steady: false } : { rows, change: 7, steady: true });
  const s = createSampler({ read, peek: async () => 7, sleep: async () => {} });
  await s.fill();
  assert.equal(s.held.size, 0, 'a torn read is not the held board');
  assert.equal(await s.sample(), null, 'with no whole read there is no reading, so no bad one');
  torn = false;
  await s.fill();
  assert.deepEqual([...s.held.keys()].sort(), ['A', 'B', 'C']);
  const r = await s.sample();
  assert.equal(r.ok, true);
  assert.equal(r.differences, 0);
});
