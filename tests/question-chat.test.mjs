// One chat for each question of a ticket (src/question-chat.mjs, GET and POST /api/questions/:ticket/chat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, answer, takeNote } from '../src/questions.mjs';
import { readChat, sendChat, sessionRead } from '../src/question-chat.mjs';

const Q = text => ({ text, choices: ['Blue', { label: 'Green', description: 'darker' }], need: { kind: 'ticket' }, suggestion: 'Blue', evidence: ['a test'] });
const agentSays = (reply = 'It is blue because of the document.') => ({ prompts: [], complete(p) { this.prompts.push(p); return JSON.stringify({ reply }); } });
function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', Q('Which colour?'));
  return db;
}

test('a message on an open question records no answer, starts no round and keeps the work held', async () => {
  const db = board();
  const stage = db.ticket('A-1').stage;
  const r = await sendChat(db, agentSays(), 'A-1', { text: 'Why blue?' });
  assert.equal(r.status, 200);
  assert.deepEqual(readChat(db, 'A-1').map(m => m.from), ['owner', 'agent']);
  assert.equal(db.entries('A-1', 'answer').length, 0);
  assert.equal(db.entries('A-1', 'question').length, 1);
  assert.equal(db.entries('A-1', 'note').length, 0);
  assert.equal(db.openQuestion('A-1').round, 1);
  assert.equal(db.ticket('A-1').stage, stage);
  assert.ok(readChat(db, 'A-1').every(m => m.at > 0));
});

test('the chat reads the same after a restart and after a new round opens', async () => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/qchat-${process.pid}-${Date.now()}.db`;
  const db = open(path);
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', Q('Which colour?'));
  await sendChat(db, agentSays(), 'A-1', { text: 'Why blue?' });
  const before = readChat(db, 'A-1');
  assert.ok(answer(db, 'A-1', { round: 1, choice: 'Blue' }));
  ask(db, 'A-1', Q('Which size?'));
  assert.deepEqual(readChat(db, 'A-1'), before);
  const again = open(path);
  assert.deepEqual(readChat(again, 'A-1'), before);
});

test('a closed question refuses a new message and still gives its chat', async () => {
  const db = board();
  await sendChat(db, agentSays(), 'A-1', { text: 'Why blue?' });
  answer(db, 'A-1', { round: 1, choice: 'Blue' });
  const r = await sendChat(db, agentSays(), 'A-1', { text: 'And now?' });
  assert.equal(r.status, 409);
  assert.equal(readChat(db, 'A-1').length, 2);
});

test('a failed reply leaves the message, marked failed, and it can be sent again', async () => {
  const db = board();
  const down = { complete() { throw new Error('agent down'); } };
  const r = await sendChat(db, down, 'A-1', { text: 'Why blue?' });
  assert.equal(r.status, 502);
  const [m] = readChat(db, 'A-1');
  assert.equal(readChat(db, 'A-1').length, 1);
  assert.equal(m.status, 'failed');
  const ok = await sendChat(db, agentSays(), 'A-1', { retry: m.id });
  assert.equal(ok.status, 200);
  assert.deepEqual(readChat(db, 'A-1').map(x => x.status ?? x.from), ['sent', 'agent']);
  assert.equal((await sendChat(db, agentSays(), 'A-1', { retry: m.id })).status, 409);
});

test('an answer sends the chat as it stands, with whose words they are; a later reply does not reach the cell agent', async () => {
  const db = board();
  await sendChat(db, agentSays('Pick green.'), 'A-1', { text: 'Is green good?' });
  const withReply = db.entries('A-1', 'chat').length;
  assert.ok(answer(db, 'A-1', { round: 1, choice: 'Blue' }));
  const text = db.entries('A-1', 'instruction').at(-1).body.text;
  assert.match(text, /Owner: Is green good\?/);
  assert.match(text, /Reply agent: Pick green\./);
  assert.match(text, /only lines marked "Owner" are his words/);
  assert.match(text, /The owner answered: Blue/); // he goes against the advice: the answer stays first
  assert.ok(withReply === 2);
  assert.equal((await sendChat(db, agentSays(), 'A-1', { text: 'late' })).status, 409);
  assert.doesNotMatch(db.entries('A-1', 'instruction').at(-1).body.text, /late/);
});

test('a message never goes through takeNote: words typed as a note still work as before', async () => {
  const db = board();
  await sendChat(db, agentSays(), 'A-1', { text: 'Why blue?' });
  assert.equal(db.entries('A-1', 'answer').length, 0);
  await takeNote(db, 'A-1', { id: 'n1', text: 'Green' });
  assert.equal(db.entries('A-1', 'answer').length, 1);
});

test('a long session record is cut: every result stays, the newest part of the rest, and the prompt says so', async () => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, state: 'done', output: i % 10 === 9 ? { result: `result ${i}` } : { error: `log ${i} ${'x'.repeat(300)}` } }));
  const fake = { runsOf: () => [{ id: 'r-other-machine' }], runSteps: () => steps };
  const s = sessionRead(fake, 'A-1', 1500);
  assert.equal(s.partial, true);
  for (const i of [9, 19, 29]) assert.match(s.text, new RegExp(`result ${i}`));
  assert.ok(s.text.length <= 1500);
  assert.equal(sessionRead(fake, 'A-1', 1e6).partial, false);
  const db = board();
  const a = agentSays();
  await sendChat(db, a, 'A-1', { text: 'What happened?' });
  assert.match(a.prompts[0], /Question: .*Which colour\?/);
  assert.match(a.prompts[0], /Owner: What happened\?/);
});

test('the routes read and send, 404 on an unknown ticket', async () => {
  const db = board();
  const srv = createApi(db, { token: 's', agent: agentSays() }).listen(0);
  await new Promise(r => srv.on('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const h = { authorization: 'Bearer s' };
  try {
    assert.equal((await fetch(`${base}/api/questions/NO/chat`, { headers: h })).status, 404);
    const p = await fetch(`${base}/api/questions/A-1/chat`, { method: 'POST', headers: h, body: JSON.stringify({ text: 'Why?' }) });
    assert.equal(p.status, 200);
    const g = await (await fetch(`${base}/api/questions/A-1/chat`, { headers: h })).json();
    assert.equal(g.open, true);
    assert.equal(g.messages.length, 2);
    assert.equal((await fetch(`${base}/api/questions/A-1/chat`, { method: 'POST', headers: h, body: '{}' })).status, 400);
  } finally { srv.close(); }
});
