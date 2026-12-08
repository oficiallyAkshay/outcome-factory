import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { stageFacts } from '../src/stage.mjs';
import { openQuestion } from '../src/router.mjs';

// A question of an older round added after a newer, answered one: every reader must agree it is not open.
test('the stage, the router, the kernel and the API agree on one open question, even out of order', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  db.upsertTicket({ id: 'A-2', source: 't' });
  const q = (ticket, round) => db.addEntry({ ticket, kind: 'question', round, key: `q:${ticket}:${round}`, body: { text: 'Q?' } });
  q('A-1', 2);
  db.addEntry({ ticket: 'A-1', kind: 'answer', round: 2, key: 'a:A-1:2', body: { text: 'ok' } });
  q('A-1', 1); // out of order: a late older round
  q('A-2', 1);
  const staged = [...stageFacts(db.raw)].filter(([, f]) => f.asked).map(([id]) => id);
  assert.deepEqual(staged, ['A-2'], 'stage');
  assert.equal(openQuestion(db, 'A-1'), null, 'router');
  assert.equal(db.openQuestion('A-1'), null, 'kernel, one ticket');
  assert.deepEqual(db.openQuestionIds(), ['A-2'], 'kernel, all tickets');
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const rows = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?state=open`)).json();
    assert.deepEqual(rows.map(r => r.ticket), ['A-2'], 'API');
  } finally { srv.close(); }
});
