// One chat service for every kind of object that has a contract (src/chat-kinds.mjs, src/chat-service.mjs, src/chat-presses.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';
import { readChat, sendChat } from '../src/question-chat.mjs';
import { kinds, kindOf, registerKind, contractFaults, routeOf, QUESTION, PROOF } from '../src/chat-kinds.mjs';
import { readMessages, prepareChat } from '../src/chat-service.mjs';
import { pressStart, pressEnd, readAnyPresses, readPresses, chatOpens } from '../src/chat-presses.mjs';
import { spawnSync } from 'node:child_process';

// A kind that exists only in these tests: it joins with its contract alone.
const things = new Map([['t1', { open: true }]]);
const SAMPLE = {
  kind: 'sample-thing', noun: 'thing', example: 'What is this thing?', files: { accepts: ['text/plain'], max: 2 },
  reads: (db, id) => ({ blocks: [`[thing] ${id}`] }),
  closed: (db, id) => things.has(id) ? { closed: !things.get(id).open, words: 'This thing is done. Its chat is read only.' } : null,
  params: (db, id) => ({ id }),
  acts: [{ id: 'poke', label: 'Poke it', route: 'POST /api/things/:id/poke', needsReason: false, quick: true, by: 'owner' }, { id: 'open-form', label: 'Open the form', form: 'thing-form', needsReason: true, quick: false, by: 'owner' }],
};
const unregister = registerKind(SAMPLE);

const Q = text => ({ text, choices: ['Blue', 'Green'], need: { kind: 'ticket' }, suggestion: 'Blue', evidence: ['a test'] });
function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', Q('Which colour?'));
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('O-1', [{ text: 'The page is written', key: 'page' }]);
  return db;
}
const OBJECTS = [['question', 'A-1'], ['proof', 'O-1:page'], ['sample-thing', 't1']];
const say = (text, o = {}) => ({ prompts: [], complete(p) { this.prompts.push(p); return text; }, ...o });
// Run one send and collect its chunks.
async function send(db, agent, kind, id, o = {}) {
  const p = prepareChat(db, agent, { kind, id, ...o, log: () => {} });
  if (p.error) return { ...p, chunks: [] };
  const chunks = [];
  await p.run(c => chunks.push(c));
  return { id: p.id, chunks };
}
const types = r => r.chunks.map(c => c.type);

test('the contract holds on every kind, the sample kind included', () => {
  assert.deepEqual(kinds().map(k => k.kind).sort(), ['proof', 'question', 'sample-thing']);
  const db = board();
  for (const c of kinds()) {
    assert.deepEqual(contractFaults(c), [], c.kind);
    for (const a of c.acts) {
      assert.equal(a.by, 'owner', `${c.kind}/${a.id} runs only when the owner presses it`);
      if (a.route) assert.match(routeOf(c, db, OBJECTS.find(o => o[0] === c.kind)[1], a), /^(GET|POST|PUT|PATCH|DELETE) \/api\/[^:]+$/, `${c.kind}/${a.id} has an engine route with its ids filled in`);
    }
    assert.ok(c.closed(db, OBJECTS.find(o => o[0] === c.kind)[1]), `${c.kind}: its object is found`);
    assert.equal(c.closed(db, 'no-such'), null, `${c.kind}: an object that is not there is null`);
    assert.ok(c.reads(db, OBJECTS.find(o => o[0] === c.kind)[1]).blocks.length >= 1, `${c.kind}: reads gives the agent its context`);
  }
});

test('the contract test fails for a missing part, an action with no route or form, and an action a reply can run by itself', () => {
  for (const part of ['noun', 'reads', 'example', 'files', 'closed', 'acts']) {
    const { [part]: _, ...rest } = SAMPLE;
    assert.ok(contractFaults(rest).some(f => f.includes(`no ${part}`)), `a contract with no ${part} is refused`);
  }
  const act = a => ({ ...SAMPLE, acts: [{ id: 'x', label: 'X', needsReason: false, quick: true, by: 'owner', route: 'POST /api/x', ...a }] });
  assert.ok(contractFaults(act({ route: undefined })).some(f => f.includes('neither an engine route nor a named app form')));
  assert.ok(contractFaults(act({ by: 'reply' })).some(f => f.includes('can run without the owner pressing it')));
  assert.ok(contractFaults(act({ by: undefined })).some(f => f.includes('can run without the owner pressing it')));
  assert.ok(contractFaults(act({ quick: undefined })).some(f => f.includes('quick action')));
  assert.ok(contractFaults(act({ route: 'not a route' })).some(f => f.includes('route that is not')));
  assert.throws(() => registerKind({ ...SAMPLE, kind: 'broken', acts: [{ id: 'x', label: 'X', needsReason: false, quick: true, by: 'owner' }] }), /neither an engine route/);
  assert.equal(kindOf('broken'), null);
});

for (const [kind, id] of OBJECTS) {
  test(`${kind}: a message, its reply, a failure and a second send survive an engine restart`, async () => {
    const path = `${process.env.TMPDIR ?? '/tmp'}/chat-svc-${kind}-${process.pid}-${Date.now()}.db`;
    let db = board();
    const file = open(path);
    file.upsertTicket({ id: 'A-1', source: 't' }); ask(file, 'A-1', Q('Which colour?'));
    file.upsertTicket({ id: 'O-1', source: 'local', title: 'goal', intent: 'open' }); file.readLines('O-1', [{ text: 'The page is written', key: 'page' }]);
    db = file;
    const first = await send(db, say('It waits for a merge.'), kind, id, { text: 'What does it wait for?' });
    assert.deepEqual(types(first), ['start', 'text-start', 'text-delta', 'text-end', 'finish']);
    const failed = await send(db, say('', { complete() { throw new Error('the model fell over'); } }), kind, id, { text: 'And then?' });
    assert.equal(types(failed).at(-1), 'error');
    const before = readMessages(db, kind, id);
    assert.deepEqual(before.map(m => m.status ?? m.from), ['sent', 'agent', 'failed']);
    assert.match(before[2].error, /fell over/);
    db.close();
    const again = open(path);
    assert.deepEqual(readMessages(again, kind, id), before, 'the chat reads the same after a restart');
    const retry = await send(again, say('Then it is met.'), kind, id, { retry: before[2].id });
    assert.equal(types(retry).at(-1), 'finish');
    const second = await send(again, say('Fine.'), kind, id, { text: 'Thanks' });
    assert.equal(types(second).at(-1), 'finish');
    again.close();
    const last = open(path), msgs = readMessages(last, kind, id);
    assert.deepEqual(msgs.map(m => m.status ?? m.from), ['sent', 'agent', 'sent', 'agent', 'sent', 'agent']);
    assert.equal(msgs[3].text, 'Then it is met.');
    last.close();
  });
}

test('a message the engine was replying to when it restarted ends as failed, and can be sent again', async () => {
  const db = board();
  for (const [kind, id] of OBJECTS) {
    const p = prepareChat(db, say('x'), { kind, id, text: 'Hello?', log: () => {} }); // stored and marked sent by this process, never run
    assert.equal(readMessages(db, kind, id)[0].status, 'waiting');
    db.kv(`chatboot:${p.id}`, 'a-process-that-is-gone');
    const [m] = readMessages(db, kind, id);
    assert.equal(m.status, 'failed');
    assert.match(m.error, /restarted/);
    assert.equal(types(await send(db, say('Back again.'), kind, id, { retry: m.id })).at(-1), 'finish');
  }
});

test('Stop ends the reply and keeps the part that came; a stop before any text is a failure to send again', async () => {
  const db = board();
  for (const [kind, id] of OBJECTS) {
    const ctl = new AbortController();
    const agent = { async *stream() { yield 'First line.\nSecond'; ctl.abort(); await new Promise(r => setTimeout(r, 20)); yield ' never read.\n'; } };
    await send(db, agent, kind, id, { text: 'Tell me', signal: ctl.signal });
    const [m, r] = readMessages(db, kind, id);
    assert.equal(m.status, 'sent');
    assert.equal(r.stopped, true);
    assert.equal(r.text, 'First line.\nSecond');
    const early = new AbortController(); early.abort();
    await send(db, say('unseen'), kind, id, { text: 'Again', signal: early.signal });
    assert.equal(readMessages(db, kind, id).at(-1).status, 'failed');
  }
});

test('a reply that sends nothing for the limit ends as failed with the part that came, and can be tried again', async () => {
  const db = board();
  for (const [kind, id] of OBJECTS) {
    const agent = { async *stream() { yield 'Some words.\nHalf a li'; await new Promise(() => {}); } };
    const r = await send(db, agent, kind, id, { text: 'Go', idleMs: 40 });
    assert.equal(types(r).at(-1), 'error');
    const m = readMessages(db, kind, id)[0];
    assert.equal(m.status, 'failed');
    assert.match(m.error, /nothing came for/);
    assert.equal(m.partial, 'Some words.\nHalf a li');
    assert.equal(types(await send(db, say('Done now.'), kind, id, { retry: m.id })).at(-1), 'finish');
    assert.equal(readMessages(db, kind, id)[0].status, 'sent');
  }
});

test('a reply may propose an action of the contract: the engine runs none, and an action not in the contract is dropped', async () => {
  const db = board();
  const before = JSON.stringify([db.entries('A-1', 'answer'), db.ticket('A-1').stage, db.lines('O-1').map(l => [l.state, l.removed])]);
  for (const [kind, id] of OBJECTS.filter(([k]) => kindOf(k).acts.length)) {
    const c = kindOf(kind), real = c.acts[0].id;
    const r = await send(db, say(`Do this.\nACTION: {"id":"${real}","why":"it is quick"}\nACTION: {"id":"delete-everything","why":"no"}`), kind, id, { text: 'What now?' });
    const calls = r.chunks.filter(c => c.type === 'tool-input-available');
    assert.deepEqual(calls.map(c => c.toolName), [real]);
    assert.equal(calls[0].input.by, 'owner');
    assert.ok(!r.chunks.some(c => c.type === 'text-delta' && /ACTION/.test(c.delta)), 'the action line is no part of the text');
    const m = readMessages(db, kind, id).at(-1);
    assert.equal(m.text, 'Do this.');
    assert.deepEqual(m.actions, [{ id: real, why: 'it is quick' }]);
  }
  assert.equal(JSON.stringify([db.entries('A-1', 'answer'), db.ticket('A-1').stage, db.lines('O-1').map(l => [l.state, l.removed])]), before, 'no action ran');
});

test('a closed chat reads and takes no message; a met proof that opens again has the same chat', async () => {
  const db = board();
  await send(db, say('It waits.'), 'proof', 'O-1:page', { text: 'Why?' });
  db.judgeLines('O-1', 'r1', [{ line: 1, state: 'met', value: 'yes', evidence: 'seen' }]);
  assert.equal(kindOf('proof').closed(db, 'O-1:page').closed, true);
  const r = await send(db, say('no'), 'proof', 'O-1:page', { text: 'More?' });
  assert.equal(r.status, 409);
  assert.equal(readMessages(db, 'proof', 'O-1:page').length, 2, 'a met proof still reads');
  db.judgeLines('O-1', 'r2', [{ line: 1, state: 'wait', next: null }]);
  assert.equal(kindOf('proof').closed(db, 'O-1:page').closed, false);
  await send(db, say('Again.'), 'proof', 'O-1:page', { text: 'Back?' });
  assert.equal(readMessages(db, 'proof', 'O-1:page').length, 4, 'the same chat opened again');
  db.removeProof('O-1', 1, { by: 'owner', reason: 'not needed' });
  assert.match(kindOf('proof').closed(db, 'O-1:page').words, /removed/);
  assert.equal((await send(db, say('no'), 'proof', 'O-1:page', { text: 'x' })).status, 409);
  things.get('t1').open = false;
  assert.equal((await send(db, say('no'), 'sample-thing', 't1', { text: 'x' })).status, 409);
  things.get('t1').open = true;
  assert.equal((await send(db, say('no'), 'sample-thing', 'nope', { text: 'x' })).status, 404);
  assert.equal((await send(db, say('no'), 'nothing', 'x', { text: 'x' })).status, 404);
  assert.equal((await send(db, say('no'), 'sample-thing', 't1', { text: '  ' })).status, 400);
});

test('a question keeps its stored messages: the old route and the service read and write one chat, and the checks count it', async () => {
  const db = board();
  await sendChat(db, { complete: () => JSON.stringify({ reply: 'Blue, from the question.' }) }, 'A-1', { text: 'Why blue?' });
  const old = readChat(db, 'A-1');
  assert.deepEqual(readMessages(db, 'question', 'A-1').map(m => [m.id, m.from, m.text]), old.map(m => [m.id, m.from, m.text]));
  await send(db, say('Green is darker.'), 'question', 'A-1', { text: 'And green?' });
  assert.deepEqual(readChat(db, 'A-1').map(m => m.from), ['owner', 'agent', 'owner', 'agent']);
  assert.deepEqual(db.entries('A-1', 'chat').map(e => e.body.from), ['owner', 'agent', 'owner', 'agent']);
  assert.equal(db.entries('A-1', 'chat').every(e => e.round === 1), true);
});

test('a start and an end sent for a proof, a question and the sample kind are each stored', () => {
  const db = board();
  const t = 1_000_000_000_000;
  const a = pressStart(db, { kind: 'proof', id: 'O-1:page', place: 'outcome', version: '1.4.0' }, t);
  const b = pressStart(db, { ticket: 'A-1', place: 'needs', version: '1.4.0' }, t + 1);
  const c = pressStart(db, { kind: 'sample-thing', id: 't1', place: 'mac', version: '2' }, t + 2);
  for (const [x, ms] of [[a, 100], [b, 200], [c, 300]]) pressEnd(db, x.id, { outcome: 'ready' }, x.at + ms);
  const all = readAnyPresses(db);
  assert.deepEqual(all.map(p => [p.kind, p.objectId, p.place, p.version, p.end.outcome, p.end.at - p.at]),
    [['proof', 'O-1:page', 'outcome', '1.4.0', 'ready', 100], ['question', 'A-1', 'needs', '1.4.0', 'ready', 200], ['sample-thing', 't1', 'mac', '2', 'ready', 300]]);
  assert.deepEqual(readPresses(db).map(p => [p.ticket, p.place, p.end.outcome]), [['A-1', 'needs', 'ready']], 'a press on a question is also in the question record');
  assert.equal(chatOpens(db, t + 5000).count, 0, 'the question check still wants its four cases');
  assert.throws(() => pressStart(db, { kind: 'proof', id: 'O-1:nope', place: 'outcome' }), { status: 404 });
  assert.throws(() => pressStart(db, { kind: 'nothing', id: 'x', place: 'mac' }), { status: 400 });
  assert.throws(() => pressEnd(db, a.id, { outcome: 'ready' }), { status: 409 });
});

test('the routes list the contracts, read a chat and stream a reply', async () => {
  const db = board();
  const srv = createApi(db, { token: 's', agent: say('It is blue.\nACTION: {"id":"check","why":"the owner asked"}') }).listen(0);
  await new Promise(r => srv.on('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { authorization: 'Bearer s' };
  try {
    const list = await (await fetch(`${base}/api/chats/contracts`, { headers: h })).json();
    assert.deepEqual(list.map(k => k.kind).sort(), ['proof', 'question', 'sample-thing']);
    assert.ok(list.every(k => !('reads' in k) && k.acts.every(a => 'needsReason' in a && 'quick' in a)));
    const q = await fetch(`${base}/api/chats/question/A-1`, { method: 'POST', headers: h, body: JSON.stringify({ text: 'Why?' }) });
    assert.ok(!(await q.text()).includes('tool-input-available'), 'a chat never answers a question: no action is proposed on one');
    const p = await fetch(`${base}/api/chats/proof/O-1%3Apage`, { method: 'POST', headers: h, body: JSON.stringify({ text: 'Why?' }) });
    assert.equal(p.status, 200);
    assert.equal(p.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
    const lines = (await p.text()).split('\n\n').filter(Boolean).map(l => l.replace(/^data: /, ''));
    assert.equal(lines.at(-1), '[DONE]');
    const parts = lines.slice(0, -1).map(l => JSON.parse(l));
    assert.deepEqual(parts.map(c => c.type), ['start', 'text-start', 'text-delta', 'text-end', 'tool-input-available', 'finish']);
    const g = await (await fetch(`${base}/api/chats/proof/O-1%3Apage`, { headers: h })).json();
    assert.equal(g.messages.length, 2);
    assert.equal(g.acts.find(a => a.id === 'check').route, 'POST /api/tickets/O-1/lines/1/check');
    const gq = await (await fetch(`${base}/api/chats/question/A-1`, { headers: h })).json();
    assert.equal(gq.open, true);
    assert.deepEqual(gq.acts, [], 'the question contract lists no action');
    assert.equal((await fetch(`${base}/api/chats/proof/O-1%3Apage`, { headers: h })).status, 200);
    assert.equal((await fetch(`${base}/api/chats/question/NO`, { headers: h })).status, 404);
    assert.equal((await fetch(`${base}/api/chats/question/A-1`, { method: 'POST', headers: h, body: '{}' })).status, 400);
    const pr = await fetch(`${base}/api/chat-presses`, { method: 'POST', headers: h, body: JSON.stringify({ kind: 'proof', id: 'O-1:page', place: 'outcome', version: '3' }) });
    assert.equal(pr.status, 201);
  } finally { srv.close(); }
});

test('chats check prints no number, says what is missing and exits 1', () => {
  for (const what of ['opens', 'answers', 'cases', 'runs']) {
    const r = spawnSync(process.execPath, ['bin/of.mjs', 'chats', 'check', what, '--why'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, new RegExp(`chats check ${what}: not built yet: no `));
  }
  assert.equal(spawnSync(process.execPath, ['bin/of.mjs', 'chats', 'check', 'nope'], { encoding: 'utf8' }).status, 1);
});

test('the test-only kind leaves the registry', () => { unregister(); assert.equal(kindOf('sample-thing'), null); assert.deepEqual(kinds().map(k => k.kind), [QUESTION.kind, PROOF.kind]); });
