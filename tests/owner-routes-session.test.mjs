// The owner's answer and note routes refuse a build session: it could answer its own question and pass the merge-look gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';

async function start(caller) {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] });
  const srv = createApi(db, { lanes: [], token: '', log: () => {}, caller }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const post = (path, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/A-1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { db, srv, post };
}

test('a process with the run marker gets 403 from the answer and notes routes and stores no event', async () => {
  const s = await start(async () => ({ run: 'run-42', by: 'process' }));
  try {
    for (const [path, b] of [['answer', { round: 1, choice: 'Blue' }], ['notes', { text: 'looks fine' }]]) {
      const r = await s.post(path, b);
      assert.equal(r.status, 403, path);
      assert.equal((await r.json()).code, 'owner_only', path);
    }
    assert.equal(s.db.event('ui:answer:A-1:1'), undefined, 'no answer event');
  } finally { s.srv.close(); }
});

test('the same calls from the app are accepted', async () => {
  const s = await start(async () => null);
  try {
    assert.equal((await s.post('answer', { round: 1, choice: 'Blue' })).status, 201);
    assert.equal((await s.post('notes', { text: 'looks fine' })).status, 201);
  } finally { s.srv.close(); }
});
