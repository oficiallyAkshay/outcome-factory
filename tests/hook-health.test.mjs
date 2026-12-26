// GitHub's messages in place of the timed reads: what a message says, when a repository is trusted, and when it is not any more.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { open } from '../src/db.mjs';
import { hookHealth, LATE_MS } from '../src/hook-health.mjs';
import { hookDoor } from '../src/hook-door.mjs';
import { createHooks } from '../src/intake.mjs';
import { hookTold, githubHook } from '../adapters/github.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { githubPoll } from '../src/github-poll.mjs';

const MIN = 60_000, repository = { full_name: 'o/r', default_branch: 'main' };
const clock = () => { let t = 10_000_000; const db = open(':memory:', { now: () => t }); return { db, now: () => t, later: ms => { t += ms; } }; };
const lost = db => db.alarmed('hook-lost:o/r').count > 0;

test('a message says which pull requests and whether main changed; an Actions job alone says nothing', () => {
  const told = (kind, body) => { const t = hookTold(kind, { repository, ...body }); return t.look && [t.prs, t.main, t.others]; };
  assert.deepEqual(told('pull_request', { action: 'synchronize', pull_request: { number: 7 } }), [[7], false, false]);
  assert.equal(told('pull_request', { action: 'labeled', pull_request: { number: 7 } }), false);
  assert.deepEqual(told('push', { ref: 'refs/heads/main' }), [[], true, false]);
  assert.equal(told('push', { ref: 'refs/heads/of/A-1' }), false);
  assert.deepEqual(told('workflow_run', { action: 'completed', workflow_run: { head_branch: 'main', pull_requests: [] } }), [[], true, false]);
  assert.deepEqual(told('workflow_run', { action: 'requested', workflow_run: { head_branch: 'x', pull_requests: [{ number: 3 }] } }), [[3], false, false]);
  assert.equal(told('check_run', { action: 'completed', check_run: { app: { slug: 'github-actions' }, pull_requests: [] } }), false);
  assert.deepEqual(told('check_run', { action: 'completed', check_run: { app: { slug: 'other' }, pull_requests: [{ number: 3 }] } }), [[3], false, true]);
  assert.deepEqual(told('status', { sha: 'a' }), [[], false, true]);
  assert.equal(hookTold('ping', { repository }).look, false);
});

test('a repository is live from its first message, and only a waiting pull request or main wakes the engine', () => {
  const { db } = clock(), h = hookHealth(db);
  let woken = 0; db.wakeSoon = () => { woken++; };
  assert.equal(h.live('o/r'), false);
  h.heard({ repo: 'O/R' });
  assert.equal(h.live('o/r'), true);
  h.wants('o/r', [5]);
  h.heard({ repo: 'o/r', look: true, prs: [9] });
  assert.equal(woken, 0); assert.equal(h.told('o/r'), false);
  h.heard({ repo: 'o/r', look: true, prs: [5], others: true });
  h.heard({ repo: 'o/r', look: true, prs: [], main: true });
  assert.equal(woken, 1, 'one wake for messages that come together');
  assert.deepEqual(h.take('o/r'), [5]);
  h.heard({ repo: 'o/r', look: true, prs: [], main: true });
  assert.equal(woken, 2, 'the next one after a look wakes again');
});

test('a change with no message ends the trust after its grace, and the next message brings it back', () => {
  const w = clock(), h = hookHealth(w.db);
  h.heard({ repo: 'o/r' });
  w.later(5 * MIN);
  h.suspect('o/r', 'a change of pull request #5', w.now() - MIN);
  assert.equal(h.live('o/r'), true, 'its message may still be on the way');
  h.heard({ repo: 'o/r' });
  w.later(2 * LATE_MS);
  assert.equal(h.live('o/r'), true, 'it came');
  h.suspect('o/r', 'a change of pull request #5', w.now() - MIN);
  w.later(LATE_MS);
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

async function waiting() {
  const w = clock(), looks = [], sigs = new Map([[101, 'same']]);
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' };
  const hub = { slug: 'o/r', pr: async () => pr, checks: async () => ({}), prStates: async (n, o) => { looks.push(o?.others ?? []); return [...sigs].map(([number, signature]) => ({ number, signature })); } };
  const heard = hookHealth(w.db), { waits } = builtins({ github: hub });
  const c = createController(w.db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, waits, adapters: { github: hub, heard },
    code: { opened: ({ db, run }) => { db.setPr(run, 101); return true; } },
    runbooks: { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } } });
  w.db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open', repo: 'rr' });
  const turn = async () => { for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); } };
  await turn(); w.later(MIN); await turn(); w.later(MIN); await turn();
  looks.length = 0;
  return { ...w, hub, heard, looks, sigs, turn };
}

test('with messages the merge look waits for one, and never comes closer than 30 seconds', async () => {
  const s = await waiting();
  s.later(MIN); await s.turn();
  assert.equal(s.looks.length, 1, 'no message ever came: the timer looks');
  s.heard.heard({ repo: 'o/r' });
  s.looks.length = 0;
  s.later(MIN); await s.turn();
  assert.equal(s.looks.length, 0);
  s.heard.heard({ repo: 'o/r', look: true, prs: [101], others: true }); await s.turn();
  assert.deepEqual(s.looks, [[101]], 'the look reads the other checks of the pull request it was told of');
  s.later(5_000); s.heard.heard({ repo: 'o/r', look: true, prs: [101] }); await s.turn();
  assert.equal(s.looks.length, 1);
  s.later(30_000); await s.turn();
  assert.equal(s.looks.length, 2);
  s.later(30_000); await s.turn();
  assert.equal(s.looks.length, 3, 'one more look, as the list may be older than the message');
  s.later(MIN); await s.turn();
  assert.equal(s.looks.length, 3);
  s.later(5 * MIN); await s.turn();
  assert.equal(s.looks.length, 4, 'the slow backup');
});

test('a change the second look finds after a message is no lost message, and a run with no answer yet is looked at soon', async () => {
  const s = await waiting();
  s.heard.heard({ repo: 'o/r' });
  s.later(6 * MIN); await s.turn();
  s.heard.heard({ repo: 'o/r', look: true, prs: [101] }); await s.turn();
  s.later(1_000); await s.turn();
  s.sigs.set(101, 'changed');
  s.later(31_000); await s.turn();
  s.later(2 * LATE_MS); await s.turn();
  assert.equal(lost(s.db), false);
  s.looks.length = 0;
  for (const k of s.db.kvKeys('mlook:sig:')) s.db.kvDelete(k);
  s.later(31_000); await s.turn();
  assert.equal(s.looks.length, 1);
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

test('a merge look that finds a change no message told of goes back to the timer', async () => {
  const s = await waiting();
  s.heard.heard({ repo: 'o/r' });
  s.later(6 * MIN); await s.turn();
  s.sigs.set(101, 'changed');
  s.later(6 * MIN); await s.turn();
  s.later(LATE_MS); await s.turn();
  assert.ok(lost(s.db));
  s.looks.length = 0;
  s.later(31_000); await s.turn();
  assert.equal(s.looks.length, 1);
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
  assert.equal(health.live('o/r'), false);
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

test('a message about a run names the pull request whose runs are read again, in the look it starts and in the next', async () => {
  const s = await waiting(), asked = [], look = s.hub.prStates;
  s.hub.prStates = async (n, o) => { asked.push(o.runs); return look(n, o); };
  s.heard.heard({ repo: 'o/r', look: true, prs: [101] }); s.later(MIN); await s.turn();
  s.later(30_000); await s.turn();
  assert.deepEqual(asked, [[101], [101]]);
  s.heard.heard({ repo: 'o/r', look: true, prs: [], main: true }); s.later(MIN); await s.turn();
  assert.deepEqual(asked.at(-1), [], 'a message about main means no pull request');
});
