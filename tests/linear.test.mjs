import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask, raise } from '../src/questions.mjs';
import { linear, MARKER } from '../adapters/tracker/linear.mjs';

// A fake Linear: real-shaped GraphQL responses and rate-limit headers, no network.
function fakeLinear({ issues = [], states = [], limits = [] } = {}) {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const lim = limits[n++] ?? { remaining: 1000, reset: 0 };
    const headers = new Headers({ 'x-ratelimit-requests-remaining': String(lim.remaining), 'x-ratelimit-requests-reset': String(lim.reset) });
    if (lim.status === 429) return new Response(JSON.stringify({ errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers });
    let data;
    if (/workflowStates/.test(body.query)) data = { workflowStates: { nodes: states } };
    else if (/issues\(/.test(body.query)) {
      const f = body.variables.filter, since = (f?.or?.[0] ?? f)?.updatedAt?.gte, trashedSince = f?.or?.[1]?.archivedAt?.gte;
      const nodes = issues.filter(i => !since || i.updatedAt >= since || (trashedSince && i.archivedAt && i.archivedAt >= trashedSince));
      data = { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
    } else if (/issue\(id:\$id\)\{parent/.test(body.query)) data = { issue: issues.find(i => i.identifier === body.variables.id) };
    else if (/commentCreate/.test(body.query)) data = { commentCreate: { success: true } };
    else if (/issueUpdate/.test(body.query)) data = { issueUpdate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200, headers });
  };
  return { fetchImpl, calls, issues };
}

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] },
  inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

test('the Linear pull is incremental: it asks only for issues updated since the position stored in the database', async () => {
  const f = fakeLinear({ issues: [issue('T-1', { updatedAt: '2026-12-01T00:00:00.000Z' }), issue('T-2', { updatedAt: '2026-12-03T00:00:00.000Z' })] });
  const db = open();
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  const first = await t.pull(db);
  assert.equal(first.length, 2);
  assert.equal(f.calls[0].variables.filter.or?.[0]?.updatedAt, undefined);
  first.commit(); // the caller stored the events
  assert.equal(db.kv('linear:since'), '2026-12-03T00:00:00.000Z');
  // The next pull reads the position from the database and passes it on; T-2, at the position, is read again but has not changed.
  const evs = await t.pull(db);
  assert.equal(f.calls.find(c => /issues\(/.test(c.query) && c.variables.filter.or?.[0]?.updatedAt)?.variables.filter.or?.[0]?.updatedAt.gte, '2026-12-03T00:00:00.000Z');
  assert.deepEqual(evs.map(e => e.ticket), []);
});

test('a Linear rate limit never sleeps the loop: it records a retry time and returns', async () => {
  let t0 = 1_000;
  const f = fakeLinear({ issues: [issue('T-1')], limits: [{ status: 429, remaining: 0, reset: 6_000 }, { remaining: 50, reset: 0 }] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => t0 });
  const e = await t.pull().catch(x => x);
  assert.match(e.message, /rate limit/);
  assert.equal(e.retryAt, 6_000); // the reset Linear named
  await assert.rejects(t.comment('T-1', 'hi', 'k:hi'), /rate limit/); // before the retry time: no call at all
  assert.equal(f.calls.length, 1);
  t0 = 6_000;
  assert.equal((await t.pull()).length, 1); // at the retry time the call goes out again
});

test('a nearly spent Linear budget defers the call to its reset instead of waiting', async () => {
  const f = fakeLinear({ issues: [issue('T-1')], limits: [{ remaining: 1, reset: 9_000 }] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => 1_000 });
  await t.pull();
  const e = await t.comment('T-1', 'hi', 'k:hi').catch(x => x);
  assert.equal(e.retryAt, 9_000);
  assert.equal(f.calls.length, 1);
});

test('Linear workflow states map to ticket intent by name, then by type', async () => {
  const f = fakeLinear({ issues: [
    issue('T-1', { state: { name: 'Done', type: 'completed' } }),
    issue('T-2', { state: { name: 'On hold', type: 'started' } }),
    issue('T-3', { state: { name: 'Todo', type: 'unstarted' } }),
    issue('T-4', { state: { name: 'Canceled', type: 'canceled' } }),
  ] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, states: { in: { 'On hold': 'stopped' } } });
  const by = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload.intent]));
  // The first full pull skips canceled issues; once a cursor exists, a canceled issue maps to its intent.
  // The adapter states intent, never a stage: the engine derives the stage from the intent and its runs.
  assert.deepEqual(by, { 'T-1': 'closed', 'T-2': 'cancelled', 'T-3': 'open' });
  const db = open();
  const later = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  (await later.pull(db)).commit();
  const again = Object.fromEntries((await later.pull(db)).map(e => [e.ticket, e.payload.intent]));
  assert.equal(again['T-4'], 'cancelled');
});

test('a label picks the job: a mapped label, then a job: label, then the default', async () => {
  const lab = (...names) => ({ labels: { nodes: names.map(name => ({ name })) } });
  const f = fakeLinear({ issues: [issue('T-1', lab('Bug', 'Audit')), issue('T-2', lab('job:ship')), issue('T-3')] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, jobLabels: { Audit: 'audit' } });
  const by = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload.job]));
  assert.deepEqual(by, { 'T-1': 'audit', 'T-2': 'ship', 'T-3': 'build' });
});

test('the pull reads no comment, and the engine marks its own', async () => {
  const f = fakeLinear({ issues: [issue('T-1', { comments: { nodes: [
    { id: 'c1', body: 'please also fix the docs', createdAt: '2026-12-01T00:00:00.000Z', user: { id: 'u7' } },
  ] } })] });
  const db = open();
  db.kv('linear:since', '2026-11-30T00:00:00.000Z');
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  assert.deepEqual((await t.pull(db)).filter(e => e.type === 'note'), []);
  await t.comment('T-1', 'hello', 'k:hello');
  assert.ok(f.calls.at(-1).variables.b.startsWith(MARKER));
});

test('stage changes go back to Linear: mapped stages move the state, and a question is left to its raise', async () => {
  const f = fakeLinear({ states: [{ id: 's-prog', name: 'In Progress', type: 'started' }, { id: 's-done', name: 'Done', type: 'completed' }] });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.upsertTicket({ id: 'X-1', source: 'other', job: 'build' });
  // Running is a run, not a stage anyone sets.
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  db.startRun({ id: 'X-1#1', ticket: 'X-1', job: 'build' }); db.refreshStage('X-1');
  ask(db, 'T-1', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which database?', choices: ['a', 'b'] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, states: { out: { running: 'In Progress', done: 'Done' } }, pushFrom: 'start' });
  assert.equal(await t.push(db), 1); // a question asked while the run works adds no stage: the run, not the ask, makes it
  const muts = f.calls.filter(c => /mutation/.test(c.query));
  assert.ok(!muts.some(c => /commentCreate/.test(c.query)), 'raise posts a question; the push never does');
  assert.ok(muts.every(c => c.variables.i === 'T-1'));
  const moves = muts.filter(c => /issueUpdate/.test(c.query));
  assert.deepEqual(moves.map(c => c.variables.s), ['s-prog']);
  // A second push sends nothing new.
  const before = f.calls.length;
  assert.equal(await t.push(db), 0);
  assert.equal(f.calls.length, before);
});

test('an install scoped to its outcomes reads only those outcomes and their tickets, not the whole team', async () => {
  const f = fakeLinear({ issues: [issue('T-1'), issue('T-2', { parent: { identifier: 'T-1' } }), issue('T-3'), issue('T-4', { parent: { identifier: 'T-3' } })] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-1'] });
  assert.deepEqual((await t.pull()).map(e => e.ticket), ['T-1', 'T-2']);
  // With no scope, the whole team is read, as before.
  const all = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  assert.equal((await all.pull()).length, 4);
});

test('one install reads many teams: each team keeps its own states, a team names the default repository, and skipped titles are never built', async () => {
  const f = fakeLinear({ issues: [issue('A-1', { labels: { nodes: [{ name: 'repo:web' }] } }), issue('B-2'), issue('B-3', { title: 'Close: the goal' })],
    states: [{ id: 's-todo', name: 'To Do', type: 'unstarted' }, { id: 's-prog', name: 'In Progress', type: 'started' }] });
  const t = linear({ apiKey: 'k', team: ['A', 'B'], teamRepos: { B: 'api' }, skipTitles: ['^Close:'], repos: ['web', 'api'], fetchImpl: f.fetchImpl });
  const evs = await t.pull();
  assert.deepEqual(f.calls[0].variables.filter.team, { key: { in: ['A', 'B'] } });
  const by = Object.fromEntries(evs.map(e => [e.ticket, e.payload]));
  assert.equal(by['A-1'].repo, 'web');
  assert.equal(by['B-2'].repo, 'api');
  assert.equal(by['B-2'].job, 'build');
  assert.equal(by['B-3'].job, null);
  // A move reads the states of the ticket's own team.
  await t.moveTo('B-2', 'In Progress');
  const st = f.calls.find(c => /workflowStates/.test(c.query));
  assert.equal(st.variables.team, 'B');
});

test('a scoped install reads every depth under its outcome', async () => {
  const f = fakeLinear({ issues: [issue('T-1'), issue('T-2', { parent: { identifier: 'T-1' } }), issue('T-3', { parent: { identifier: 'T-2' } }), issue('T-9'), issue('T-8', { parent: { identifier: 'T-9' } })] });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-1'] });
  assert.deepEqual((await t.pull()).map(e => e.ticket), ['T-1', 'T-2', 'T-3']);
});

// Wraps a fake Linear so every state move the test names fails, as a rejected write does.
const failMoves = (fetchImpl, bad = () => true) => async (url, init) => {
  const b = JSON.parse(init.body);
  if (/issueUpdate/.test(b.query) && bad(b)) return new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status: 200, headers: new Headers() });
  return fetchImpl(url, init);
};

test('a push entry that keeps failing is skipped with a finding, and the entries after it still reach Linear', async () => {
  const f = fakeLinear({ states: [{ id: 's1', name: 'Done', type: 'completed' }, { id: 's2', name: 'In Progress', type: 'started' }] });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.upsertTicket({ id: 'T-2', source: 'linear', job: 'build' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: failMoves(f.fetchImpl, b => b.variables.i === 'T-1'), pushFrom: 'start' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1'); // Linear refuses the move of T-1
  db.setIntent('T-2', 'closed');
  await assert.rejects(t.push(db)); await assert.rejects(t.push(db));
  assert.equal(await t.push(db), 2);
  assert.match(db.entries('T-1', 'finding').at(-1).body.error, /boom/);
  assert.ok(f.calls.some(c => /issueUpdate/.test(c.query) && c.variables.i === 'T-2'));
});

test('the push failure count lives in entries, so a restart does not reset it', async () => {
  const f = fakeLinear({ states: [{ id: 's1', name: 'In Progress', type: 'started' }] });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  const engine = () => linear({ apiKey: 'k', team: 'T', fetchImpl: failMoves(f.fetchImpl), pushFrom: 'start' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1'); // Linear refuses the move
  await assert.rejects(engine().push(db)); await assert.rejects(engine().push(db));
  assert.equal(await engine().push(db), 1);
  assert.match(db.entries('T-1', 'finding').at(-1).body.error, /boom/);
});

test('the push cursor lives in the work database, so a copied database keeps its place', async () => {
  const { open } = await import('../src/db.mjs');
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const data = /workflowStates/.test(body.query) ? { workflowStates: { nodes: [{ id: 's1', name: 'In Progress', type: 'started' }] } } : { issueUpdate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000' }) });
  };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  const mk = () => linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start' }); // no cursor file at all
  assert.equal(await mk().push(db), 1);
  assert.equal(await mk().push(db), 0, 'a new adapter on the same database resends nothing');
  assert.ok(db.raw.prepare(`SELECT value FROM intake WHERE name='linear:pushed'`).get());
});

test('each Linear ticket carries its team key', () => {
  const t = linear({ team: ['ABC', 'XYZ'] });
  assert.equal(t.toTicket(issue('ABC-12')).team, 'ABC');
  assert.equal(t.toTicket(issue('XYZ-3')).team, 'XYZ');
});

test('the Linear read position moves only after the caller stores the events, so a crash before the store reads them again', async () => {
  const f = fakeLinear({ issues: [issue('T-1', { updatedAt: '2026-12-01T00:00:00.000Z' })] });
  const db = open();
  await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull(db); // read, then the process dies
  const again = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull(db);
  assert.deepEqual(again.map(e => e.ticket), ['T-1'], 'the events not stored are read again');
  assert.equal(f.calls.at(-1).variables.filter.or?.[0]?.updatedAt, undefined, 'the second read starts from the old position');
});

test('a Linear ticket carries the tracker update time it was read at', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  assert.equal(t.toTicket(issue('T-9', { updatedAt: '2026-12-05T00:00:00.000Z' })).seen, '2026-12-05T00:00:00.000Z');
});

test('the push moves the issue for every mapped stage: ready and waiting, and a failed stop only comments', async () => {
  const f = fakeLinear({ states: ['Todo', 'In Progress', 'In Review', 'Done', 'Canceled'].map(name => ({ id: `s-${name}`, name, type: 'x' })) });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  db.moveRun('T-1#1', ['running'], 'waiting'); db.refreshStage('T-1');
  db.moveRun('T-1#1', ['waiting'], 'failed'); db.refreshStage('T-1');
  db.reopen('T-1');
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start', states: { out: { waiting: 'In Review' } } });
  await t.push(db);
  const moves = f.calls.filter(c => /issueUpdate/.test(c.query)).map(c => c.variables.s);
  assert.deepEqual(moves, ['s-In Progress', 's-In Review', 's-Todo'], 'the failed run keeps its status: no Canceled');
});

test('a retried push writes each comment once: it carries a stable id, and one already written counts as sent', async () => {
  const seen = new Set();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); calls.push(b);
    const headers = new Headers({ 'x-ratelimit-requests-remaining': '1000' });
    let data;
    if (/commentCreate/.test(b.query)) {
      if (seen.has(b.variables.id)) return new Response(JSON.stringify({ errors: [{ message: 'duplicate key' }] }), { status: 200, headers });
      seen.add(b.variables.id); data = { commentCreate: { success: true } };
    } else if (/comment\(id/.test(b.query)) data = { comment: seen.has(b.variables.id) ? { id: b.variables.id } : null };
    else data = { workflowStates: { nodes: [] } };
    return new Response(JSON.stringify({ data }), { status: 200, headers });
  };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'cancelled' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start', states: { out: { stopped: null } } });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'stopped' }, key: 'stage:T-1:stopped:1' });
  await t.push(db);
  db.raw.prepare(`UPDATE intake SET value='0' WHERE name='linear:pushed'`).run(); // a crash before the cursor was saved
  await t.push(db);
  const ids = calls.filter(c => /commentCreate/.test(c.query)).map(c => c.variables.id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1], 'the same entry writes with the same id');
  assert.match(ids[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(seen.size, 1);
  assert.equal(db.entries('T-1', 'finding').length, 0, 'the repeat is no failure');
});

test('a question raised on a Linear ticket is posted once: the push never posts it again', async () => {
  const f = fakeLinear({});
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' });
  await raise(db, 'T-1', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which database?', choices: ['a', 'b'] }, { tracker: t });
  await t.push(db);
  const asked = f.calls.filter(c => /commentCreate/.test(c.query) && /Which database\?/.test(c.variables.b));
  assert.equal(asked.length, 1);
  assert.match(asked[0].variables.b, /Choices: a \/ b/);
});

test('a Linear call and the update check carry an abort deadline, so a half-open connection cannot stall the loop', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(init.signal); return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { viewer: { id: 'u' }, issues: { pageInfo: {}, nodes: [] }, teams: { nodes: [{ id: 't', key: 'T' }] } } }) }; };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  await t.pull().catch(() => {});
  assert.ok(seen.length && seen.every(s => s instanceof AbortSignal), 'every Linear fetch has a signal');
  const { latest } = await import('../src/update.mjs');
  let sig;
  await latest({ repo: 'o/r', fetchImpl: async (u, init) => { sig = init.signal; return { ok: false, status: 404 }; } });
  assert.ok(sig instanceof AbortSignal, 'the update check has a signal');
});

test('a stage entry given up after failed writes is made right later: the ticket is checked against its derived stage and moved only if Linear differs', async () => {
  const states = [{ id: 's-prog', name: 'In Progress', type: 'started' }];
  const f = fakeLinear({ states });
  let broken = true;
  const inner = failMoves(f.fetchImpl, () => broken);
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    if (/issue\(id:\$id\)\{state/.test(b.query)) { f.calls.push(b); return new Response(JSON.stringify({ data: { issue: { state: { name: 'Todo' } } } }), { status: 200, headers: new Headers() }); }
    return inner(url, init);
  };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  const mk = () => linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start', states: { out: { running: 'In Progress' } } });
  const t = mk();
  await assert.rejects(t.push(db)); await assert.rejects(t.push(db));
  await t.push(db); // given up: Linear refused the move
  broken = false; // Linear takes writes again
  await mk().push(db);
  assert.ok(f.calls.some(c => /issueUpdate/.test(c.query) && c.variables.s === 's-prog'), 'the dropped move is made');
});

test('a ticket already in its derived state is not moved by the level check', async () => {
  const f = fakeLinear({ states: [{ id: 's-prog', name: 'In Progress', type: 'started' }] });
  const inner = failMoves(f.fetchImpl);
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    if (/issue\(id:\$id\)\{state/.test(b.query)) { f.calls.push(b); return new Response(JSON.stringify({ data: { issue: { state: { name: 'In Progress' } } } }), { status: 200, headers: new Headers() }); }
    return inner(url, init);
  };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start' });
  await assert.rejects(t.push(db)); await assert.rejects(t.push(db));
  await t.push(db); // given up; the level check sees Linear already at In Progress
  assert.ok(!f.calls.some(c => /issueUpdate/.test(c.query)), 'no move when the states agree');
  assert.equal(db.raw.prepare(`SELECT count(*) c FROM intake WHERE name LIKE 'linear:owed:%'`).get().c, 0, 'the debt is cleared');
});

test('a team whose states are not named Todo or In Progress is moved by state type', async () => {
  const f = fakeLinear({ states: [{ id: 's-todo', name: 'To Do', type: 'unstarted' }, { id: 's-doing', name: 'Doing', type: 'started' }, { id: 's-ok', name: 'Shipped', type: 'completed' }] });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  assert.equal(await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' }).push(db), 1);
  assert.equal(f.calls.find(c => /issueUpdate/.test(c.query)).variables.s, 's-doing');
  assert.equal(db.entries('T-1', 'finding').length, 0);
});

test('a team with no state for a stage is recorded once, and no push fails or repeats it', async () => {
  const f = fakeLinear({ states: [] });
  const db = open();
  for (const id of ['T-1', 'T-2']) { db.upsertTicket({ id, source: 'linear', job: 'build' }); db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); db.refreshStage(id); }
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' });
  assert.equal(await t.push(db), 2);
  assert.equal(await t.push(db), 0);
  const found = ['T-1', 'T-2'].flatMap(id => db.entries(id, 'finding'));
  assert.equal(found.length, 1, 'one reason for the team and state, not one per ticket or push');
  assert.match(found[0].body.error, /no workflow state "In Progress"/);
  assert.ok(!f.calls.some(c => /issueUpdate/.test(c.query)));
});

test('a ticket with two repo labels is refused: it is never built and the refusal is a finding', async () => {
  const f = fakeLinear({ issues: [issue('A-1', { labels: { nodes: [{ name: 'repo:web' }, { name: 'repo:api' }] } })] });
  const t = linear({ apiKey: 'k', team: 'A', teamRepos: { A: 'web' }, fetchImpl: f.fetchImpl });
  const [ev] = await t.pull();
  assert.equal(ev.payload.job, null);
  assert.equal(ev.payload.repo, undefined);
  assert.match(ev.payload.refused, /two repo labels: web, api/);
  const db = open(join(mkdtempSync(join(tmpdir(), 'of-')), 'w.db'));
  const { createController } = await import('../src/controller.mjs');
  db.addEvent(ev);
  await createController(db, {}).tick();
  assert.equal(db.ticket('A-1').job, null);
  assert.match(db.entries('A-1', 'finding').at(-1).body.error, /two repo labels/);
});

test('a tracker create retried with the same key files one issue and one link', async () => {
  // A fake Linear that keeps what it made by id and refuses a second write with the same id, as Linear does.
  const made = new Map(), links = new Map();
  let lost = true; // the first create's answer is lost on the way back, so the caller retries
  const fetchImpl = async (url, init) => {
    const { query, variables: v } = JSON.parse(init.body);
    let data, errors;
    if (/teams\(/.test(query)) data = { teams: { nodes: [{ id: 'team-uuid' }] } };
    else if (/workflowStates/.test(query)) data = { workflowStates: { nodes: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/issueCreate/.test(query)) {
      if (made.has(v.input.id)) errors = [{ message: 'duplicate id' }];
      else { made.set(v.input.id, { ...issue(`T-${made.size + 2}`), id: v.input.id }); if (lost) { lost = false; errors = [{ message: 'socket hang up' }]; } else data = { issueCreate: { issue: made.get(v.input.id) } }; }
    } else if (/issueRelationCreate/.test(query)) {
      if (links.has(v.id)) errors = [{ message: 'duplicate id' }]; else { links.set(v.id, v); data = { issueRelationCreate: { success: true } }; }
    } else if (/issueRelation\(/.test(query)) data = { issueRelation: links.has(v.id) ? { id: v.id } : null };
    else if (/issue\(id:\$id\)/.test(query)) data = { issue: [...made.values()].find(i => i.id === v.id || i.identifier === v.id) ?? issue(v.id) };
    return new Response(JSON.stringify(errors ? { errors } : { data }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  const ask = { title: 'Child', parent: 'T-1', blockers: ['T-9'], key: 'made:run-1:0' };
  const a = await t.create(ask); // the lost answer: the lookup by its id finds the issue it made
  await t.create(ask);
  const b = await t.create(ask);
  assert.equal(made.size, 1, 'one issue for one key');
  assert.equal(links.size, 1, 'one link for one key');
  assert.equal(a.id, b.id);
});

test('an install that still has a linear-cursor.json beside its database keeps working: with no position in the database the first pull is a full pull', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const f = fakeLinear({ issues: [issue('T-1', { updatedAt: '2026-12-01T00:00:00.000Z' })] });
  const dir = mkdtempSync(join(tmpdir(), 'of-linear-'));
  writeFileSync(join(dir, 'linear-cursor.json'), JSON.stringify({ since: '2026-12-05T00:00:00.000Z' })); // left by an earlier version
  const db = open();
  const { adapters } = await buildEngine({ db: join(dir, 'work.db'), runbooks: {}, adapters: { tracker: { kind: 'linear', apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl } } }, { db });
  const evs = await adapters.tracker.pull(db);
  assert.equal(f.calls.at(-1).variables.filter.or?.[0]?.updatedAt, undefined, 'the file is never read: the pull is full');
  assert.deepEqual(evs.map(e => e.ticket), ['T-1']);
  evs.commit();
  assert.equal(db.kv('linear:since'), '2026-12-01T00:00:00.000Z');
});

test('an archived Linear issue is pulled and becomes a cancelled ticket', async () => {
  const f = fakeLinear({ issues: [issue('T-1'), issue('T-2', { archivedAt: '2026-12-02T00:00:00.000Z' })] });
  const db = open();
  db.kv('linear:since', '2026-11-01T00:00:00.000Z'); db.kv('linear:roles-read', 1); // a database that has already had its one full pull for roles
  db.upsertTicket({ id: 'T-2', source: 'linear', job: 'build' }); // every pull now starts with a whole read, which reads an archived issue the engine holds
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  const by = Object.fromEntries((await t.pull(db)).map(e => [e.ticket, e.payload.intent]));
  assert.deepEqual(by, { 'T-1': 'open', 'T-2': 'cancelled' });
  assert.ok(f.calls.some(c => /includeArchived:true/.test(c.query)));
});

test('an issue moved to the trash with an old update time leaves the board, and a restored one comes back, in one call a tick', async () => {
  const f = fakeLinear({ issues: [issue('T-1'), issue('T-2')] }), db = open();
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  const pull = async () => { const evs = await t.pull(db); db.tx(() => { for (const e of evs) db.addEvent(e); evs.commit(); }); return evs; };
  const reads = () => f.calls.filter(c => /issues\(/.test(c.query)).length;
  await pull();
  let n = reads(); await pull();
  const perTick = reads() - n;
  // Trashing sets archivedAt and trashed and leaves updatedAt as it was.
  Object.assign(f.issues.find(i => i.identifier === 'T-2'), { archivedAt: '2026-12-05T00:00:00.000Z', trashed: true });
  n = reads();
  assert.deepEqual((await pull()).map(e => [e.ticket, e.payload.intent]), [['T-2', 'cancelled']]);
  assert.equal(reads() - n, perTick, 'no more calls a tick');
  assert.ok(f.calls.findLast(c => /issues\(/.test(c.query)).variables.filter.or.some(x => x.archivedAt?.gte), 'the same call asks for the trashed');
  Object.assign(f.issues.find(i => i.identifier === 'T-2'), { archivedAt: null, trashed: false, updatedAt: '2026-12-06T00:00:00.000Z' });
  assert.deepEqual((await pull()).map(e => [e.ticket, e.payload.intent]), [['T-2', 'open']]);
});

test('a Linear ticket carries the names of its labels', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  assert.deepEqual(t.toTicket(issue('T-9', { labels: { nodes: [{ name: 'bug' }, { name: 'repo:web' }] } })).labels, ['bug', 'repo:web']);
});

test('a child an agent filed straight into Backlog moves to To Do; one the owner moved there stays parked', async () => {
  const at = '2026-12-14T00:00:00.000Z', backlog = { name: 'Backlog', type: 'backlog' };
  const child = (id, over = {}) => issue(id, { parent: { identifier: 'T-1' }, state: backlog, createdAt: at, updatedAt: at, ...over });
  const issues = [child('T-2'), child('T-3'), child('T-4', { createdAt: '2026-12-01T00:00:00.000Z' }), issue('T-5', { state: backlog, createdAt: at })];
  const f = fakeLinear({ issues, states: [{ id: 's-b', name: 'Backlog', type: 'backlog' }, { id: 's-t', name: 'Todo', type: 'unstarted' }] });
  const moves = [];
  const fetchImpl = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    if (/history\(/.test(query)) return new Response(JSON.stringify({ data: { issue: { history: { nodes: variables.id === 'uuid-T-3' ? [{ fromState: { id: 's-t' } }] : [{ fromState: null }] } } } }));
    if (/issueUpdate/.test(query)) moves.push(variables);
    return f.fetchImpl(url, init);
  };
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl, now: () => Date.parse('2026-12-13T00:00:00.000Z') }).pull(open());
  assert.deepEqual(moves, [{ i: 'T-2', s: 's-t' }]);
  assert.deepEqual(Object.fromEntries(evs.map(e => [e.ticket, e.payload.intent])), { 'T-2': 'open', 'T-3': 'held', 'T-4': 'held', 'T-5': 'held' });
});
