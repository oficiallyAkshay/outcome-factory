// The test reply agent and the empty-board engine for the chat case runs (src/test-engine.mjs, adapters/agent/test-reply.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startTestEngine } from '../src/test-engine.mjs';
import { ask } from '../src/questions.mjs';
import { readMessages } from '../src/chat-service.mjs';
import { testReplyAgent, orderOf, ANSWER } from '../adapters/agent/test-reply.mjs';

const Q = { text: 'Which colour?', choices: ['Blue', 'Green'], need: { kind: 'ticket' }, suggestion: 'Blue', evidence: ['a test'] };

test('the engine starts on an empty board and its chat answers each of the five orders', async () => {
  const e = await startTestEngine({ agent: testReplyAgent({ stepMs: 5 }) });
  try {
    assert.deepEqual(e.db.tickets?.() ?? [], [], 'the board is empty');
    e.db.upsertTicket({ id: 'T-1', source: 't' });
    ask(e.db, 'T-1', Q);
    const send = async text => {
      const r = await fetch(`${e.url}/api/chats/question/T-1`, { method: 'POST', headers: { authorization: `Bearer ${e.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
      return { status: r.status, body: await r.text() };
    };
    const last = () => readMessages(e.db, 'question', 'T-1').filter(m => m.from === 'owner').at(-1);
    const agentLast = () => readMessages(e.db, 'question', 'T-1').filter(m => m.from === 'agent').at(-1);

    const a = await send('hello [test:answer]');
    assert.equal(a.status, 200);
    assert.match(a.body, new RegExp(ANSWER));
    assert.equal(last().status, 'sent');

    const s = await send('go [test:slow]');
    assert.ok((s.body.match(/"type":"text-delta"/g) ?? []).length >= 6, 'a slow reply streams in parts');
    assert.equal(last().status, 'sent');
    assert.match(agentLast().text, /Part 6 of the slow test reply/);

    await send('go [test:halfway]');
    assert.equal(last().status, 'failed');
    assert.match(last().partial, /Part 3 of/);
    assert.doesNotMatch(last().partial, /Part 4 of/);
    assert.match(last().error, /stopped halfway/);

    await send('go [test:fail]');
    assert.equal(last().status, 'failed');
    assert.match(last().error, /failed on order/);

    await send('go [test:silent]');
    assert.equal(last().status, 'failed');
    assert.match(last().error, /sent no reply/);
  } finally { e.close(); }
});

test('the order is read from the newest owner line only, and no order answers', () => {
  assert.equal(orderOf('Owner: a [test:fail]\nYou: x\nOwner: b'), 'answer');
  assert.equal(orderOf('Owner: a\nOwner: b [test:slow]'), 'slow');
  assert.equal(orderOf('Owner: [test:nonsense]'), 'answer');
});

test('the command prints the address of an engine on a new board', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), 'test-engine'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const line = await new Promise((ok, no) => { let s = ''; child.stdout.on('data', d => { s += d; if (s.includes('\n')) ok(s); }); child.on('exit', c => no(new Error(`exit ${c}`))); setTimeout(() => no(new Error('no address')), 20000).unref(); });
    const { url, token } = JSON.parse(line);
    const r = await fetch(`${url}/api/chats/contracts`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
  } finally { child.kill(); }
});
