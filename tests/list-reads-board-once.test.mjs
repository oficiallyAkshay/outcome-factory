// The pages of one ticket list, and the polls of several windows, share one read of the board while nothing has changed.
// Rebuilding the board for every page kept the engine too busy to finish its tick (owner's board, 2026-12-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('list-reads-board-once: repeated list pages read every ticket once until the database changes', async () => {
  const db = open();
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
  let reads = 0; const tickets = db.tickets.bind(db); db.tickets = (...a) => (reads++, tickets(...a));
  const srv = createApi(db, {}).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/tickets?limit=10&offset=0`)).status, 200);
    const once = reads;
    for (const off of [10, 20, 0]) assert.equal((await fetch(`${base}/api/tickets?limit=10&offset=${off}`)).status, 200);
    const first = reads;
    assert.equal(first - once, 0, `three more pages read every ticket ${first - once} more times`);
    db.upsertTicket({ id: 'T-new', source: 't', job: 'build', intent: 'open' });
    const r = await (await fetch(`${base}/api/tickets/T-new`)).json();
    assert.equal(r.id, 'T-new');
    assert.ok(reads > first, 'a change reads the board again');
  } finally { srv.close(); }
});
