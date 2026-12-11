import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { githubHook } from '../adapters/github.mjs';
import { verify, admit, serial, cursor, pullAndTick, trackerHealth } from '../src/intake.mjs';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const fromLinear = (body, { db }) => linear({}).hook.event(body, { db, now: () => NOW });
const fromGithub = (event, body, opts) => githubHook(opts).event(body, { headers: { 'x-github-event': event } });
const sign = (secret, raw) => createHmac('sha256', secret).update(raw).digest('hex');

// Real-shaped samples, trimmed to the fields the engine reads plus a few it ignores.
const linearIssue = (over = {}) => ({
  action: 'update', type: 'Issue', createdAt: '2026-12-07T11:59:59.000Z', organizationId: 'org-1',
  url: 'https://linear.app/acme/issue/ENG-12/fix-login', webhookId: 'wh-1', webhookTimestamp: NOW,
  updatedFrom: { updatedAt: '2026-12-07T11:00:00.000Z', title: 'Fix logn' },
  data: { id: 'uuid-12', identifier: 'ENG-12', number: 12, title: 'Fix login', priority: 2, sortOrder: -40.5,
    createdAt: '2026-12-01T09:00:00.000Z', updatedAt: '2026-12-07T11:59:59.000Z', teamId: 'team-1', parentId: 'uuid-10',
    state: { id: 's1', name: 'Todo', color: '#fff', type: 'unstarted' }, team: { id: 'team-1', key: 'ENG', name: 'Eng' },
    project: { id: 'p1', name: 'Auth', url: 'https://linear.app/acme/project/auth' }, labelIds: [] },
  ...over,
});
const linearComment = {
  action: 'create', type: 'Comment', createdAt: '2026-12-07T11:59:00.000Z', webhookId: 'wh-1', webhookTimestamp: NOW,
  url: 'https://linear.app/acme/issue/ENG-12/fix-login#comment-c9',
  data: { id: 'c9', body: 'please also cover sso', issueId: 'uuid-12', userId: 'u1', createdAt: '2026-12-07T11:59:00.000Z',
    updatedAt: '2026-12-07T11:59:00.000Z', issue: { id: 'uuid-12', title: 'Fix login' }, user: { id: 'u1', name: 'A' } },
};
const repository = { id: 1, name: 'app', full_name: 'acme/app', owner: { login: 'acme' } };
const prClosed = {
  action: 'closed', number: 7, repository, sender: { login: 'bot' },
  pull_request: { id: 99, number: 7, state: 'closed', merged: true, merged_at: '2026-12-07T11:58:00Z', merge_commit_sha: 'abc123',
    title: 'ENG-12: fix login', html_url: 'https://github.com/acme/app/pull/7',
    head: { ref: 'eng-12-fix-login', sha: 'def456' }, base: { ref: 'main' } },
};
const checkDone = {
  action: 'completed', repository, sender: { login: 'bot' },
  check_run: { id: 555, name: 'gate', status: 'completed', conclusion: 'success', head_sha: 'def456',
    html_url: 'https://github.com/acme/app/runs/555', started_at: '2026-12-07T11:50:00Z', completed_at: '2026-12-07T11:55:00Z',
    check_suite: { id: 44, head_branch: 'eng-12-fix-login' },
    pull_requests: [{ number: 7, head: { ref: 'eng-12-fix-login', sha: 'def456' }, base: { ref: 'main' } }] },
};

test('a signature checks only with the right secret and the exact body', () => {
  const raw = JSON.stringify(linearIssue());
  assert.equal(verify('s3', raw, sign('s3', raw)), true);
  assert.equal(verify('s3', raw, `sha256=${sign('s3', raw)}`), true);
  assert.equal(verify('s3', raw + ' ', sign('s3', raw)), false);
  assert.equal(verify('other', raw, sign('s3', raw)), false);
  assert.equal(verify('s3', raw, 'zz'), false);
  assert.equal(verify('', raw, sign('', raw)), false);
});

test('a Linear issue update becomes a ticket upsert with the poll key', () => {
  const db = open(':memory:', { now: () => NOW });
  cursor(db, 'linear-id:uuid-10', 'ENG-10');
  const ev = fromLinear(linearIssue(), { db });
  assert.equal(ev.key, 'linear:ENG-12:2026-12-07T11:59:59.000Z');
  assert.equal(ev.type, 'ticket.upsert');
  assert.equal(ev.ticket, 'ENG-12');
  assert.deepEqual(ev.payload, { id: 'ENG-12', title: 'Fix login', seen: '2026-12-07T11:59:59.000Z', team: 'ENG', rank: 40.5, priority: 2, outcome: 'Auth', job: 'build', signed: false, intent: 'open', parent: 'ENG-10', labels: [] });
  const done = fromLinear(linearIssue({ data: { ...linearIssue().data, state: { type: 'completed' } } }), { db });
  assert.equal(done.payload.intent, 'closed');
});

test('a Linear comment becomes a note on its issue, keyed like the poll', () => {
  const db = open();
  fromLinear(linearIssue(), { db }); // learns uuid-12 is ENG-12
  const ev = fromLinear(linearComment, { db });
  assert.deepEqual(ev, { key: 'linear:comment:c9', source: 'linear', type: 'note', ticket: 'ENG-12', payload: { text: 'please also cover sso', author: 'u1' } });
  assert.equal(fromLinear({ ...linearComment, action: 'update' }, { db }), null);
  assert.equal(fromLinear({ ...linearComment, data: { ...linearComment.data, body: '[outcome-factory] stage: done' } }, { db }), null);
  assert.equal(fromLinear({ ...linearIssue(), type: 'Reaction' }, { db }), null);
});

test('a merged pull request and a finished check become events on the ticket in the branch', () => {
  const m = fromGithub('pull_request', prClosed);
  assert.deepEqual(m, { key: 'github:acme/app#7:merged', source: 'github', type: 'pr.merged', ticket: 'ENG-12',
    payload: { repo: 'acme/app', number: 7, sha: 'abc123', branch: 'eng-12-fix-login', url: 'https://github.com/acme/app/pull/7' } });
  assert.equal(fromGithub('pull_request', { ...prClosed, pull_request: { ...prClosed.pull_request, merged: false } }), null);
  const c = fromGithub('check_run', checkDone);
  assert.equal(c.key, 'github:acme/app:check:555:success');
  assert.equal(c.type, 'check.finished');
  assert.equal(c.ticket, 'ENG-12');
  assert.deepEqual(c.payload.prs, [7]);
  assert.equal(fromGithub('check_run', { ...checkDone, action: 'created' }), null);
  assert.equal(fromGithub('ping', { zen: 'x' }), null);
});

test('the hooks take signed posts once, refuse bad ones, and the controller wakes', async () => {
  const db = open(':memory:', { now: () => NOW });
  let woke = 0;
  db.on('event', () => woke++);
  const srv = createApi(db, { hooks: { linear: 'ls', github: 'gs', now: () => NOW } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const raw = JSON.stringify(linearIssue());
  const post = (path, body, headers) => fetch(`${base}${path}`, { method: 'POST', body, headers });
  assert.equal((await post('/hooks/linear', raw, { 'linear-signature': sign('wrong', raw) })).status, 401);
  assert.equal((await post('/hooks/linear', raw, {})).status, 401);
  const ok = await post('/hooks/linear', raw, { 'linear-signature': sign('ls', raw) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { added: true, key: 'linear:ENG-12:2026-12-07T11:59:59.000Z' });
  const again = await post('/hooks/linear', raw, { 'linear-signature': sign('ls', raw) });
  assert.deepEqual(await again.json(), { added: false, key: 'linear:ENG-12:2026-12-07T11:59:59.000Z' });
  assert.equal(woke, 1);
  const stale = JSON.stringify(linearIssue({ webhookTimestamp: NOW - 5 * 60_000 }));
  assert.equal((await post('/hooks/linear', stale, { 'linear-signature': sign('ls', stale) })).status, 401);
  const gh = JSON.stringify(prClosed);
  const r = await post('/hooks/github', gh, { 'x-github-event': 'pull_request', 'x-hub-signature-256': `sha256=${sign('gs', gh)}` });
  assert.deepEqual(await r.json(), { added: true, key: 'github:acme/app#7:merged' });
  const ping = await post('/hooks/github', '{}', { 'x-github-event': 'ping', 'x-hub-signature-256': `sha256=${sign('gs', '{}')}` });
  assert.equal(ping.status, 202);
  assert.equal(db.pendingEvents().length, 2);
  srv.close();
});

test('a hook with no secret set refuses every post', async () => {
  const srv = createApi(open(), { hooks: { linear: '', github: '' } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await fetch(`${base}/hooks/github`, { method: 'POST', body: '{}', headers: { 'x-hub-signature-256': `sha256=${sign('', '{}')}` } })).status, 503);
  srv.close();
});

test('a new event wakes the controller loop at once, and wakes in a burst run one more tick', async () => {
  const db = open();
  const ctl = createController(db, {});
  let ticks = 0;
  let release;
  const gate = new Promise(r => (release = r));
  const wake = serial()(async () => { ticks++; await gate; await ctl.tick(); });
  db.on('event', wake);
  const settle = () => new Promise(r => setTimeout(r, 10));
  db.addEvent({ key: 'a', source: 'x', type: 'ticket.upsert', payload: { id: 'A', job: 'build' } });
  await settle();
  assert.equal(ticks, 1); // woke at once, no interval
  // Two more arrive while the tick runs: they share one more tick, not two, and none is lost.
  db.addEvent({ key: 'b', source: 'x', type: 'ticket.upsert', payload: { id: 'B', job: 'build' } });
  db.addEvent({ key: 'c', source: 'x', type: 'ticket.upsert', payload: { id: 'C', job: 'build' } });
  db.addEvent({ key: 'a', source: 'x', type: 'ticket.upsert', payload: {} }); // a repeat wakes nothing
  release();
  await settle();
  assert.equal(ticks, 2);
  assert.deepEqual(db.tickets().map(t => t.id).sort(), ['A', 'B', 'C']);
});

test('a failing tracker pull or push still runs the tick, so a posted ui event becomes a ticket', async () => {
  const db = open(':memory:');
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  const tracker = { pull: async () => { throw new Error('LINEAR_API_KEY is not set'); }, push: async () => { throw new Error('Linear is down'); } };
  db.addEvent({ key: 'ui:1', source: 'ui', type: 'ticket.upsert', payload: { id: 'T-1', source: 'ui', job: 'build', outcome: 'first' } });
  const warned = [];
  await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn: m => warned.push(m) });
  await ctl.settle();
  assert.ok(db.ticket('T-1'), 'the posted event became a ticket');
  assert.deepEqual(warned, ['tracker pull failed: LINEAR_API_KEY is not set', 'tracker push failed: Linear is down']);
  const h = trackerHealth(db);
  assert.equal(h.pull.error, 'LINEAR_API_KEY is not set');
  assert.equal(h.push.error, 'Linear is down');
  assert.equal(h.pull.failures, 1);
  tracker.pull = async () => [];
  await pullAndTick({ cfg: { pullBackoffSeconds: 0 }, db, adapters: { tracker }, ctl }, { warn: () => {} });
  assert.equal(trackerHealth(db).pull.error, null, 'a good pull clears the error');
  assert.ok(trackerHealth(db).pull.ok > 0);
  const srv = createApi(db).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await (await fetch(`${base}/api/stats`)).json()).tracker.push.error, 'Linear is down');
  srv.close();
  db.close();
});

test('a failing tracker pull backs off, doubling per failure in a row, and a good pull resets it', async () => {
  const db = open(':memory:');
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  let pulls = 0, fail = true;
  const tracker = { pull: async () => { pulls++; if (fail) throw new Error('rate limited'); return []; } };
  const run = cfg => pullAndTick({ cfg, db, adapters: { tracker }, ctl }, { warn: () => {} });
  await run({}); await run({}); await run({});
  assert.equal(pulls, 1, 'ticks right after a failure do not pull again');
  const key = 'tracker:pull', h = JSON.parse(cursor(db, key));
  cursor(db, key, JSON.stringify({ ...h, at: Date.now() - 61_000 })); // one failure: wait 60 s, passed
  await run({});
  assert.equal(pulls, 2);
  cursor(db, key, JSON.stringify({ ...JSON.parse(cursor(db, key)), at: Date.now() - 61_000 })); // two failures: wait 120 s, not passed
  await run({});
  assert.equal(pulls, 2, 'the wait doubled');
  cursor(db, key, JSON.stringify({ ...JSON.parse(cursor(db, key)), failures: 30, at: Date.now() - 16 * 60_000 })); // capped at 15 minutes
  fail = false;
  await run({});
  assert.equal(pulls, 3, 'the wait is capped');
  await run({});
  assert.equal(pulls, 4, 'success resets: next tick pulls at once');
  db.close();
});

test('a Linear ticket with no project and no parent is a standalone ticket, not a member of a team-key outcome', () => {
  const db = open(':memory:', { now: () => NOW });
  const data = { ...linearIssue().data, parentId: undefined, project: null };
  const ev = fromLinear(linearIssue({ data }), { db });
  assert.ok(ev.payload.outcome == null);
  db.upsertTicket({ id: ev.ticket, source: 'linear', ...ev.payload });
  assert.ok(!db.outcome('ENG'));
  assert.deepEqual(db.outcomes().map(o => o.id), ['ENG-12']);
});

test('an event wake ticks and pushes at once, without pulling', async () => {
  const db = open(':memory:');
  const order = [];
  const ctl = { tick: async () => { order.push('tick'); return 0; } };
  const tracker = { pull: async () => { order.push('pull'); return []; }, push: async () => { order.push('push'); } };
  await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn: () => {}, pull: false });
  assert.deepEqual(order, ['tick', 'push']);
  db.close();
});

test('a Linear remove webhook becomes a cancelled upsert with its own key', () => {
  const db = open(':memory:', { now: () => NOW });
  const ev = fromLinear(linearIssue({ action: 'remove' }), { db });
  assert.equal(ev.payload.intent, 'cancelled');
  assert.equal(ev.key, 'linear:ENG-12:2026-12-07T11:59:59.000Z:removed');
  const arch = fromLinear(linearIssue({ data: { ...linearIssue().data, archivedAt: '2026-12-07T11:59:59.000Z' } }), { db });
  assert.equal(arch.payload.intent, 'cancelled');
});

// A tracker whose key belongs to u1; u2 is a configured commenter; anyone else is a stranger.
const keyOwner = () => linear({ apiKey: 'k', team: 'ENG', commenters: ['u2'],
  fetchImpl: async () => new Response(JSON.stringify({ data: { viewer: { id: 'u1' } } }), { status: 200 }) });
const noteBy = author => ({ key: `linear:comment:${author}`, source: 'linear', type: 'note', ticket: 'ENG-12', payload: { text: 'approve', author } });

test('a comment drives a run only from the key owner or a configured commenter; any other is marked to be kept as a note', async () => {
  const t = keyOwner();
  const out = await admit(t, [noteBy('u1'), noteBy('u2'), noteBy('stranger'), noteBy(null)]);
  assert.deepEqual(out.map(e => !!e.payload.untrusted), [false, false, true, true]);
  const local = { name: 'local' }; // no owners: the local board's comments are trusted
  assert.deepEqual((await admit(local, [{ ...noteBy('x'), source: 'local' }]))[0].payload, { text: 'approve', author: 'x' });
  assert.equal((await admit(t, [{ key: 'k', source: 'github', type: 'check.finished', payload: {} }]))[0].payload.untrusted, undefined);
});

test('the webhook and the pull share that door: a stranger comment arrives marked on both', async () => {
  const db = open(':memory:', { now: () => NOW });
  const srv = createApi(db, { hooks: { linear: 'ls', tracker: keyOwner(), now: () => NOW } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const raw = JSON.stringify({ ...linearComment, data: { ...linearComment.data, userId: 'stranger', issue: { identifier: 'ENG-12' } } });
  await fetch(`http://127.0.0.1:${srv.address().port}/hooks/linear`, { method: 'POST', body: raw, headers: { 'linear-signature': sign('ls', raw) } });
  assert.equal(db.pendingEvents()[0].payload.untrusted, true);
  srv.close();
  const pulled = [noteBy('stranger')];
  const db2 = open(':memory:');
  await pullAndTick({ cfg: {}, db: db2, adapters: { tracker: Object.assign(keyOwner(), { pull: async () => pulled }) }, ctl: { tick: async () => 0 } }, { warn: () => {} });
  assert.equal(db2.pendingEvents()[0].payload.untrusted, true);
});

test('an untrusted comment on a ticket with an open question is kept as a note and does not answer it', async () => {
  const db = open();
  db.upsertTicket({ id: 'ENG-12', source: 'linear' });
  db.addEntry({ ticket: 'ENG-12', kind: 'question', round: 1, key: 'q:ENG-12:1', body: { text: 'Go on?', choices: [{ label: 'Go on' }, { label: 'Stop' }] } });
  const ctl = createController(db, { adapters: { agent: { interpret: async n => ({ kind: 'answer', text: n.text }) } } });
  db.addEvent({ ...noteBy('stranger'), payload: { text: 'Go on', author: 'stranger', untrusted: true } });
  db.addEvent({ ...noteBy('u1'), key: 'linear:comment:own', payload: { text: 'Stop', author: 'u1' } });
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(db.entries('ENG-12', 'answer').map(a => a.body.text), ['Stop'], 'only the owner answers');
  assert.ok(db.entries('ENG-12', 'note').some(n => n.body.text === 'Go on'), 'the stranger comment is a note');
});

test('a GitHub delivery sent twice adds one event', async () => {
  const db = open(':memory:', { now: () => NOW });
  const srv = createApi(db, { hooks: { github: 'gs' } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const gh = JSON.stringify(prClosed);
  const send = () => fetch(`http://127.0.0.1:${srv.address().port}/hooks/github`, { method: 'POST', body: gh, headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': `sha256=${sign('gs', gh)}` } }).then(r => r.json());
  assert.equal((await send()).added, true);
  assert.equal((await send()).added, false);
  assert.equal(db.pendingEvents().length, 1);
  srv.close();
});

test('only a comment that starts with the engine marker is the engine\'s own; a quote reply of it is a note', async () => {
  const at = body => fromLinear({ ...linearComment, data: { ...linearComment.data, body, issue: { identifier: 'ENG-12' } } }, { db: open(':memory:') });
  assert.equal(await at('[outcome-factory] Go on?'), null);
  assert.equal((await at('> [outcome-factory] Go on?\n\nyes')).type, 'note');
});
