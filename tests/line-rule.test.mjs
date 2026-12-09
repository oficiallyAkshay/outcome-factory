// One rule, one decider: a ticket's line names a real Done-when line of its outcome, however the line arrives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';

test('the events door drops a line its outcome lacks, and a goal that shrinks clears the lines past its end', async () => {
  const db = open();
  const srv = createApi(db, { token: undefined }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ctl = createController(db, { lanes: [], slots: 1, runbooks: { build: { id: 'build', steps: [] }, review: { id: 'review', steps: [] } } });
  const post = async (key, payload) => { const s = (await fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify({ key, type: 'ticket.upsert', payload }) })).status; await ctl.tick(); await ctl.settle(); return s; };
  const goal = lines => ({ id: 'U-1', title: 'G', body: `G\n\nDone when:\n${lines.map(l => `- [ ] ${l}`).join('\n')}`, job: 'review' });
  const child = (id, line) => ({ id, title: id, parent: 'U-1', job: 'build', line });
  try {
    assert.equal(await post('g', goal(['one', 'two'])), 201);
    assert.equal(await post('c1', child('U-2', 99)), 201);
    assert.equal(db.ticket('U-2').line, null, 'a line the outcome has no row for is not stored');
    const put = await fetch(`${base}/api/tickets/U-2/line`, { method: 'PUT', body: JSON.stringify({ line: 99 }) });
    assert.equal(put.status, 400); assert.equal((await put.json()).code, 'no_line');
    assert.equal(await post('c2', child('U-3', 2)), 201);
    assert.equal(db.ticket('U-3').line, 2);
    assert.equal(await post('g2', goal(['one'])), 201);
    assert.equal(db.lines('U-1').length, 1);
    assert.equal(db.ticket('U-3').line, null, 'the line past the new end is cleared');
    assert.equal((await (await fetch(`${base}/api/tickets/U-3`)).json()).line, null, 'the API gives the same answer');
  } finally { srv.close(); }
});
