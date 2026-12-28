// One chat for each question of a ticket (src/question-chat.mjs, GET and POST /api/questions/:ticket/chat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, answer, takeNote, answerInstruction } from '../src/questions.mjs';
import { readChat, sendChat, sessionRead, chatPrompt, chatImages } from '../src/question-chat.mjs';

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
  assert.match(a.prompts[0], /\[question\] .*Which colour\?/);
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

// A run the engine started, with the transcript its step recorded (a step on another machine records it the same way).
function withSession(db, { far = false, transcript = 'The agent chose blue because the grid is cold.', result = 'Built the blue theme.' } = {}) {
  assert.ok(db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build', lane: 'x', owner: 'me' }));
  if (far) db.kv('place:A-1#1', 'remote');
  db.recordInputs('A-1#1', 'make', { transcript });
  db.setStep('A-1#1', 'make', 'done', { result });
}

test('the reply prompt holds each source with its fact: option, document, session, earlier round and the no-source rule', async () => {
  const db = board();
  const doc = db.putBlob(Buffer.from('# Plan\nThe palette has 7 hues.'), 'text/markdown');
  assert.ok(answer(db, 'A-1', { round: 1, choice: 'Blue' }));
  ask(db, 'A-1', Q('Which size?'));
  const q = db.openQuestion('A-1');
  q.body.attachments = [{ hash: doc, name: 'plan.md', type: 'text/markdown' }, { hash: 'x', name: 'shot.png', type: 'image/png' }];
  withSession(db, { far: true });
  const p = chatPrompt(db, 'A-1', q, [{ from: 'owner', text: 'Why?' }]);
  assert.match(p, /\[document plan\.md\]\n# Plan\nThe palette has 7 hues/);
  assert.match(p, /\[option 2\] Green: darker/);
  assert.match(p, /\[session A-1#1\/make, ran on another machine\] transcript, its end:\nThe agent chose blue because the grid is cold/);
  assert.match(p, /Built the blue theme/);
  assert.match(p, /Pictures: shot\.png/);
  assert.match(p, /Round 1: Which colour\? Options: Blue \| Green\. Answer: Blue/);
  assert.match(p, /When no source above holds the fact asked for, say so/);
  assert.match(p, /you have no tool/);
});

test('the reply agent is called with the prompt only: no tool, and it cannot write', async () => {
  const db = board();
  const calls = [];
  const agent = { complete(...a) { calls.push(a); return JSON.stringify({ reply: 'Nothing holds that.' }); } };
  await sendChat(db, agent, 'A-1', { text: 'What is the budget?' });
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0][1] ?? {}).filter(k => k !== 'signal'), []);
  assert.deepEqual(db.entries('A-1', 'answer'), []);
});

test('a long transcript is cut to its newest part and the reply is told it is a part', async () => {
  const db = board();
  withSession(db, { transcript: `${'old '.repeat(5000)}NEWEST` });
  const s = sessionRead(db, 'A-1', 1500);
  assert.equal(s.partial, true);
  assert.match(s.text, /Built the blue theme/);
  const p = chatPrompt(db, 'A-1', db.openQuestion('A-1'), []);
  assert.match(p, /NEWEST/);
});

test('a cut transcript sets partial, and every step of a run is read, not only the last', () => {
  const db = board();
  assert.ok(db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('A-1#1', 'make', { transcript: `${'old '.repeat(2000)}END-MAKE` });
  db.recordInputs('A-1#1', 'check', { transcript: 'short check log END-CHECK' });
  db.setStep('A-1#1', 'make', 'done', { result: 'made it' });
  db.setStep('A-1#1', 'check', 'done', { result: 'checked it' });
  const s = sessionRead(db, 'A-1');
  assert.equal(s.partial, true);
  assert.match(s.text, /END-MAKE/);
  assert.match(s.text, /END-CHECK/);
  assert.match(s.text, /made it/);
  assert.match(s.text, /checked it/);
  const whole = board();
  withSession(whole, { transcript: 'a short log' });
  assert.equal(sessionRead(whole, 'A-1').partial, false);
});

test('a step text cut at its limit sets partial, and a run placed on a burst cell is labelled as another machine', () => {
  const db = board();
  withSession(db, { result: 'r'.repeat(900) });
  assert.equal(sessionRead(db, 'A-1').partial, true);
  const far = board();
  withSession(far);
  far.kv('place:A-1#1', 'burst:cell-1');
  assert.match(sessionRead(far, 'A-1').text, /ran on another machine/);
  const here = board();
  withSession(here);
  here.kv('place:A-1#1', 'here');
  assert.doesNotMatch(sessionRead(here, 'A-1').text, /another machine/);
});

test('the question pictures reach the reply agent as images, and only then', async () => {
  const db = board();
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const a = db.putBlob(png, 'image/png'), b = db.putBlob(Buffer.from('89504e470d0a1a0b', 'hex'), 'image/png');
  const q = db.openQuestion('A-1');
  q.body.attachments = [{ hash: a, name: 'shot.png', type: 'image/png' }];
  q.body.choices = [{ label: 'Blue', image: 'shot.png' }, { label: 'Green', images: [{ label: 'wide', image: b }] }];
  const imgs = chatImages(db, q.body);
  assert.deepEqual(imgs.map(i => [i.type, i.caption]), [['image/png', 'shot.png'], ['image/png', 'Green: wide']]);
  assert.equal(Buffer.from(imgs[0].data, 'base64').equals(png), true);
  const calls = [];
  const agent = { complete(...x) { calls.push(x); return JSON.stringify({ reply: 'ok' }); } };
  db.addEntry({ ticket: 'A-1', kind: 'chat', round: 1, key: 'x', body: { from: 'owner', text: 'seen' } });
  const withPics = board();
  const q2 = withPics.openQuestion('A-1');
  assert.deepEqual(chatImages(withPics, q2.body), []);
  await sendChat(withPics, agent, 'A-1', { text: 'hi' });
  assert.equal(calls[0][1].images, undefined);
});

test('a reply that arrives after the answer is in the chat and not in the instruction', async () => {
  const db = board();
  const slow = { complete() { answer(db, 'A-1', { round: 1, choice: 'Blue' }); return JSON.stringify({ reply: 'Too late advice.' }); } };
  await sendChat(db, slow, 'A-1', { text: 'Which one?' });
  assert.ok(readChat(db, 'A-1').some(m => m.from === 'agent' && m.text === 'Too late advice.'));
  assert.doesNotMatch(db.entries('A-1', 'instruction').at(-1).body.text, /Too late advice/);
});

test('the answer instruction carries the chat of the ticket asked about, and says the answer wins', async () => {
  const db = board();
  await sendChat(db, agentSays(), 'A-1', { text: 'Why blue?' });
  const text = answerInstruction('Which colour?', 'Green', '', db, 'A-1');
  assert.match(text, /Owner: Why blue\?/);
  assert.match(text, /his answer wins/);
  assert.doesNotMatch(answerInstruction('Which colour?', 'Green', ''), /chat/);
});

test('a reply that is an object is refused, never stored as [object Object]', async () => {
  const db = board();
  const r = await sendChat(db, { complete: () => JSON.stringify({ reply: { text: 'x' } }) }, 'A-1', { text: 'Why blue?' });
  assert.equal(r.status, 502);
  assert.ok(readChat(db, 'A-1').every(m => !/\[object Object\]/.test(m.text)));
});
