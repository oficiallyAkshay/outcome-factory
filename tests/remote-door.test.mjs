// One client for local engine calls (src/remote-door.mjs): the command line and a job both call the engine through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { engineCall, remoteDoor } from '../src/remote-door.mjs';
import { open } from '../src/db.mjs';
import { END_CHECKS } from '../src/end-checks.mjs';
import { receiptText } from '../src/filing-door.mjs';

test('engineCall sends the token and the body, and a get sends no body', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => (seen.push({ url, init }), { ok: true });
  await engineCall({ url: 'http://x:1', token: 'made-up' }, '/api/a', { method: 'POST', body: { n: 1 }, fetchImpl });
  await engineCall({ port: 2 }, '/api/b', { fetchImpl });
  assert.equal(seen[0].url, 'http://x:1/api/a');
  assert.equal(seen[0].init.headers.authorization, 'Bearer made-up');
  assert.equal(seen[0].init.body, '{"n":1}');
  assert.equal(seen[1].url, 'http://127.0.0.1:2/api/b');
  assert.deepEqual(seen[1].init.headers, {});
  assert.equal(seen[1].init.body, undefined);
});

test('remoteDoor with no engine tells the waiter once, then fails with the start hint', async () => {
  const told = [];
  const door = remoteDoor({ home: '/nonexistent-of-home', wait: 30, poll: 5, onWait: w => told.push(w) });
  await assert.rejects(() => door({}), /start it with outcome-factory serve/);
  assert.deepEqual(told, [30]);
});

test('the command line holds no engine token: it calls the shared client', () => {
  const src = readFileSync(new URL('../bin/of.mjs', import.meta.url), 'utf8');
  assert.equal((src.match(/engine\.token/g) ?? []).length, 0);
  assert.match(src, /remoteDoor\(/);
});

test('remoteDoor waits out an engine the front process reports away, then files the plan', async () => {
  let calls = 0;
  const fetchImpl = async () => (++calls < 3
    ? { status: 503, json: async () => ({ error: 'engine away', engineAway: true }) }
    : { status: 200, json: async () => ({ receipt: 'r1' }) });
  const engine = { url: 'http://x:1' };
  const door = remoteDoor({ home: '/unused', wait: 2000, poll: 5, fetchImpl, running: async () => engine });
  assert.deepEqual(await door({}), { receipt: 'r1' });
  assert.equal(calls, 3);
});

test('remoteDoor that finds the engine away for the whole wait raises engine-away, not a bare error', async () => {
  const fetchImpl = async () => ({ status: 503, json: async () => ({ error: 'engine away', engineAway: true }) });
  const door = remoteDoor({ home: '/unused', wait: 30, poll: 5, fetchImpl, running: async () => ({ url: 'http://x:1' }) });
  await assert.rejects(() => door({}), e => e.faultCause === 'engine-away');
});

test('remoteDoor replays an away answer that carries only the words, waits, and ends with engine-away', async () => {
  let calls = 0;
  const fetchImpl = async () => (++calls < 3
    ? { status: 503, json: async () => ({ error: 'engine away' }) }
    : { status: 200, json: async () => ({ receipt: 'r2' }) });
  const ok = remoteDoor({ home: '/unused', wait: 2000, poll: 5, fetchImpl, running: async () => ({ url: 'http://x:1' }) });
  assert.deepEqual(await ok({}), { receipt: 'r2' });
  const never = async () => ({ status: 503, json: async () => ({ error: 'engine away' }) });
  const door = remoteDoor({ home: '/unused', wait: 30, poll: 5, fetchImpl: never, running: async () => ({ url: 'http://x:1' }) });
  await assert.rejects(() => door({}), e => e.faultCause === 'engine-away');
});

test('a plan the engine refuses for its field types comes back as a refusal, not a bare error', async () => {
  const error = 'body is invalid: $.outcome: expected object, got string; $.tickets[0]: expected object, got string';
  const fetchImpl = async () => ({ status: 400, json: async () => ({ error }) });
  const door = remoteDoor({ home: '/unused', wait: 30, poll: 5, fetchImpl, running: async () => ({ url: 'http://x:1' }) });
  const a = await door({ outcome: 'a goal', tickets: ['one'] });
  assert.equal(a.status, 'refused');
  assert.match(receiptText(a), /expected object, got string/);
});

test('a plan refused again after its send-back ends the step with the filing-refused cause', async () => {
  const error = 'body is invalid: $.outcome: expected object, got string';
  const fetchImpl = async () => ({ status: 400, json: async () => ({ error }) });
  const door = remoteDoor({ home: '/unused', wait: 30, poll: 5, fetchImpl, running: async () => ({ url: 'http://x:1' }) });
  const filePlan = END_CHECKS.find(f => f.name === 'filePlan');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Audit', body: 'Audit.\n\n## Done when\n- The fixes are filed as tickets', job: 'build', intent: 'open', repo: 'r' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const sent = [];
  const mk = () => ({ db, run: 'r1', at: 'r1:build/make', step: { id: 'make', kind: 'agent' }, ticket: db.ticket('T-1'), adapters: { door },
    out: { status: 'done', result: 'x', filing: { outcome: 'a goal', tickets: ['one'] } }, refuse: (key, text) => (sent.includes(key) ? false : (sent.push(key), text)) });
  const first = await filePlan(mk());
  assert.match(first.back.text, /expected object, got string/);
  const second = await filePlan(mk());
  assert.equal(second.back.otherwise.faultCause, 'filing-refused');
});
