// GitHub's messages in place of the timed reads: what a message says, when a repository is trusted, and when it is not any more.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { open } from '../src/db.mjs';
import { hookHealth, LATE_MS, GRACE_MS } from '../src/hook-health.mjs';
import { hookDoor } from '../src/hook-door.mjs';
import { createHooks } from '../src/intake.mjs';
import { hookTold, githubHook } from '../adapters/github.mjs';
import { githubPoll } from '../src/github-poll.mjs';

const MIN = 60_000, repository = { full_name: 'o/r', default_branch: 'main' };
const clock = () => { let t = 10_000_000; const db = open(':memory:', { now: () => t }); return { db, now: () => t, later: ms => { t += ms; } }; };
const lost = db => db.alarmed('hook-lost:o/r').count > 0;

test('a message says whether main changed', () => {
  const told = (kind, body) => hookTold(kind, { repository, ...body }).main;
  assert.equal(told('push', { ref: 'refs/heads/main' }), true);
  assert.equal(told('push', { ref: 'refs/heads/of/A-1' }), false);
  assert.equal(told('workflow_run', { action: 'completed', workflow_run: { id: 1, head_branch: 'main' } }), true);
  assert.equal(told('workflow_run', { action: 'in_progress', workflow_run: { id: 1, head_branch: 'main' } }), false);
  assert.equal(told('workflow_run', { action: 'requested', workflow_run: { id: 1, head_branch: 'x' } }), false);
  for (const kind of ['pull_request', 'check_run', 'status', 'ping']) assert.equal(told(kind, { action: 'completed' }), false);
});

test('a repository is live from its first message, and only a message about main wakes the engine', () => {
  const { db } = clock(), h = hookHealth(db);
  let woken = 0; db.wakeSoon = () => { woken++; };
  assert.equal(h.live('o/r'), false);
  h.heard({ repo: 'O/R', main: false });
  assert.equal(h.live('o/r'), true);
  assert.equal(woken, 0); assert.equal(h.toldMain('o/r'), false);
  h.heard({ repo: 'o/r', main: true });
  h.heard({ repo: 'o/r', main: true });
  assert.equal(woken, 1, 'one wake for messages that come together');
  h.takeMain('o/r');
  h.heard({ repo: 'o/r', main: true });
  assert.equal(woken, 2, 'the next one after a look wakes again');
});

test('a lost message ends the trust, also after a restart, and the next message brings it back', () => {
  const w = clock(), h = hookHealth(w.db);
  h.heard({ repo: 'o/r' });
  w.later(5 * MIN);
  h.missed('o/r', 'pr.merged', w.now() - LATE_MS);
  assert.equal(h.live('o/r'), false);
  assert.ok(lost(w.db));
  assert.equal(hookHealth(w.db).live('o/r'), false, 'a restart does not forget it');
  h.heard({ repo: 'o/r' });
  assert.equal(h.live('o/r'), true);
  assert.equal(lost(w.db), false);
});

test('an event from before the first message is no lost message', () => {
  const w = clock(), h = hookHealth(w.db);
  w.later(10 * MIN);
  h.heard({ repo: 'o/r' });
  w.later(10 * MIN);
  h.missed('o/r', 'pr.merged', w.now() - 15 * MIN);
  assert.equal(h.live('o/r'), true);
  h.missed('o/r', 'pr.merged', w.now() - 5 * MIN);
  assert.equal(h.live('o/r'), false);
});

test('a finished run is stored for a ticket, the default branch or a proof that waits, under the name of the settings', () => {
  const { event } = githubHook(), headers = { 'x-github-event': 'workflow_run' };
  const run = (r, o = {}) => event({ action: 'completed', repository: { full_name: 'O/R', default_branch: 'main' }, workflow_run: { id: 1, name: 'ci', updated_at: '2026-12-25T00:00:00Z', head_branch: 'x', head_repository: { full_name: 'o/r' }, ...r } }, { headers, names: () => ['o/r'], keeps: () => false, ...o });
  assert.equal(run({}), null);
  assert.equal(run({}, { keeps: () => true }).key, 'github:o/r:run:1:1');
  assert.equal(run({ head_branch: 'main' }).payload.repo, 'o/r');
  assert.equal(run({ head_branch: 'of/A-1' }).ticket, 'A-1');
  assert.equal(run({ head_branch: 'of/A-1', head_repository: { full_name: 'stranger/r' } }), null, "a fork's branch name names no ticket");
  assert.equal(run({ head_branch: 'main', head_repository: { full_name: 'stranger/r' } }), null);
  assert.equal(run({ head_branch: 'main' }, { names: () => ['o/other'] }), null);
});

test('the GitHub poll of a live repository is a slow backup that notices a lost message', async () => {
  const w = clock(), health = hookHealth(w.db), asked = [];
  let runs = [];
  const kernel = { get: async path => { asked.push(path); return { body: { workflow_runs: runs } }; } };
  const poll = githubPoll(w.db, { repos: () => ({ r: { github: 'o/r', requiredCheck: 'gate' } }), kernel, health, now: w.now, backupMs: 10 * MIN });
  await poll.pass(); await poll.pass();
  assert.equal(asked.length, 2, 'full speed before the first message');
  health.heard({ repo: 'o/r' });
  asked.length = 0;
  w.later(6 * MIN); await poll.pass();
  assert.equal(asked.length, 0);
  runs = [{ id: 1, name: 'ci', path: 'ci.yml', updated_at: new Date(w.now()).toISOString(), conclusion: 'success', head_branch: 'main', head_sha: 'a' }];
  w.later(5 * MIN); await poll.pass();
  assert.equal(asked.length, 1);
  assert.equal(health.live('o/r'), true, 'its message may still come');
  w.later(GRACE_MS);
  assert.equal(health.live('o/r'), false);
});

test('a run a message told of is no lost message, even one the door keeps nothing of; an untold one is', async () => {
  const w = clock(), health = hookHealth(w.db);
  const run = (id, o) => ({ id, name: 'ci', path: 'ci.yml', updated_at: new Date(w.now() - 2 * MIN).toISOString(), conclusion: 'success', head_sha: 'a', head_branch: 'feature/x', repository, ...o });
  let runs = [];
  const kernel = { get: async () => ({ body: { workflow_runs: runs } }) };
  const poll = githubPoll(w.db, { repos: () => ({ r: { github: 'o/r', requiredCheck: 'gate' } }), kernel, health, now: w.now, backupMs: 10 * MIN });
  await poll.pass(); await poll.pass();
  health.heard({ repo: 'o/r' });
  w.later(11 * MIN); runs = [run(1)];
  health.heard(hookTold('workflow_run', { repository, action: 'completed', workflow_run: run(1) }));
  await poll.pass();
  assert.equal(health.live('o/r'), true, 'its message came');
  w.later(11 * MIN); runs = [run(2, { head_branch: 'main' })]; await poll.pass(); w.later(GRACE_MS);
  assert.equal(health.live('o/r'), false, 'no message told of it');
});

test("a run of a stranger's fork on a branch called main is no lost message", async () => {
  const w = clock(), health = hookHealth(w.db);
  const run = o => ({ id: 1, name: 'ci', path: 'ci.yml', updated_at: new Date(w.now() - 2 * MIN).toISOString(), conclusion: 'success', head_sha: 'a', head_branch: 'main', repository: { full_name: 'o/r' }, ...o });
  let runs = [];
  const kernel = { get: async () => ({ body: { workflow_runs: runs } }) };
  const poll = githubPoll(w.db, { repos: () => ({ r: { github: 'o/r', requiredCheck: 'gate' } }), kernel, health, now: w.now, backupMs: 10 * MIN });
  await poll.pass(); await poll.pass();
  health.heard({ repo: 'o/r' });
  w.later(11 * MIN); runs = [run({ head_repository: { full_name: 'stranger/r' } })]; await poll.pass();
  assert.equal(health.live('o/r'), true, 'the hook drops a fork run, so no message was lost');
  w.later(11 * MIN); runs = [run({ id: 2, head_repository: { full_name: 'o/r' } })]; await poll.pass(); w.later(GRACE_MS);
  assert.equal(health.live('o/r'), false, 'a run of the repository itself on main is');
});

test('the door answers a signed GitHub message and nothing else', async t => {
  const db = open(':memory:'), told = [];
  const door = hookDoor(createHooks(db, { github: 'k', linear: 'k', onTold: x => told.push(x) }));
  await new Promise(ok => door.listen(0, '127.0.0.1', ok));
  t.after(() => door.close());
  const at = `http://127.0.0.1:${door.address().port}`, body = JSON.stringify({ ref: 'refs/heads/main', repository });
  const send = (path, key, method = 'POST') => fetch(at + path, { method, ...(method === 'POST' && { body, headers: { 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(body).digest('hex')}` } }) }).then(r => r.status);
  assert.equal(await send('/hooks/github', 'k'), 202);
  assert.deepEqual(told.map(x => [x.repo, x.main]), [['o/r', true]]);
  assert.equal(await send('/hooks/github', 'wrong'), 401);
  assert.equal(told.length, 1, 'a message with a bad signature is not heard');
  for (const [path, method] of [['/hooks/linear', 'POST'], ['/api/tickets', 'GET'], ['/', 'GET'], ['/hooks/github', 'GET']]) assert.equal(await send(path, 'k', method), 404, path);
});

test('an event that ended before the door listened is no lost message, one after it is', () => {
  const w = clock(), h = hookHealth(w.db, { doorShut: true });
  h.heard({ repo: 'o/r' });
  const early = w.now() - 5 * MIN;
  w.later(10 * MIN);
  h.opened();
  w.later(10 * MIN);
  h.missed('o/r', 'check.finished', early);
  assert.equal(h.live('o/r'), true, 'it ended while the door was shut: GitHub sent no message the engine could take');
  h.missed('o/r', 'check.finished', w.now() - 5 * MIN);
  assert.equal(h.live('o/r'), false, 'it ended with the door open and no message came');
});

test('a message that comes late for an event the poll found is no lost message', () => {
  const w = clock(), h = hookHealth(w.db);
  h.heard({ repo: 'o/r' });
  w.later(5 * MIN);
  const at = w.now() - 2 * MIN;
  h.missed('o/r', 'check.finished', at, 'github:o/r:run:9:1');
  assert.equal(h.live('o/r'), true, 'the message may still come');
  w.later(3 * MIN);
  h.heard({ repo: 'o/r', key: 'github:o/r:run:9:1' });
  w.later(20 * MIN);
  assert.equal(h.live('o/r'), true);
  assert.equal(lost(w.db), false);
});

test('an event the poll found whose message never comes is lost once the grace has passed', () => {
  const w = clock(), h = hookHealth(w.db);
  h.heard({ repo: 'o/r' });
  w.later(5 * MIN);
  h.missed('o/r', 'check.finished', w.now() - 2 * MIN, 'github:o/r:run:9:1');
  assert.equal(h.live('o/r'), true);
  w.later(GRACE_MS);
  assert.equal(h.live('o/r'), false);
  assert.ok(lost(w.db));
});
