// The tracker contract: every tracker adapter runs these same cases. Exact fields, a size limit, and one set of
// behaviour tests, each outside adapter against a fake of its API. The local board skips the cases only a tracker has
// (a pull, a read position, rate limits, a push of statuses). A new adapter adds one entry to ADAPTERS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';
import { fakeGithubIssues } from './fixtures/fake-github-issues.mjs';
import { jira, adfText } from '../adapters/tracker/jira.mjs';
import { fakeJira, FAKE_EMAIL } from './fixtures/fake-jira.mjs';
import { ADAPTER_STAGES, MAX_ADAPTER_LINES } from '../adapters/tracker/core.mjs';
import { closeOutcome } from '../src/outcomes.mjs';
import { OWED_INTENT } from '../src/stage.mjs';

const REQUIRED = { name: 'string', stage: 'string', maintainer: 'string', parentJob: 'string', defaultJob: 'string', pull: 'function', comment: 'function', create: 'function' };
const OPTIONAL = { pollSeconds: 'number', setsPriority: 'boolean', push: 'function', webhook: 'function', hook: 'object', toTicket: 'function', roles: 'function',
  block: 'function', unblock: 'function', setRepo: 'function', setStream: 'function', updateBody: 'function', setTitle: 'function', setParent: 'function', tick: 'function', moveTo: 'function', read: 'function', include: 'function', forDb: 'function', repoFallback: 'function', statuses: 'function', setStates: 'function', attach: 'function', files: 'function', download: 'function', deadline: 'function', labels: 'function', makeLabel: 'function', lastComment: 'function', limit: 'function', probe: 'function', closedAmong: 'function' };

// A fake Linear: one in-memory team answering the GraphQL calls the adapter makes, with real-shaped rate-limit headers.
function fakeLinear() {
  const STATES = [['Backlog', 'backlog'], ['Todo', 'unstarted'], ['In Progress', 'started'], ['Done', 'completed'], ['Canceled', 'canceled']].map(([name, type]) => ({ id: `s-${type}`, name, type }));
  const issues = [], comments = [], relations = [], labels = [], calls = [];
  let clock = 0, n = 0, limitNext = null;
  const at = () => new Date(Date.UTC(2026, 11, 1) + ++clock * 1000).toISOString();
  const find = id => issues.find(i => i.id === id || i.identifier === id) ?? null;
  const node = i => i && ({ ...i, labels: { nodes: i.labelIds.map(id => labels.find(l => l.id === id)) }, parent: i.parentId ? { identifier: find(i.parentId).identifier } : null,
    children: { nodes: issues.filter(c => c.parentId === i.id).map(c => ({ id: c.id })) }, attachments: { nodes: [] },
    inverseRelations: { nodes: relations.filter(r => r.b === i.id).map(r => ({ type: 'blocks', issue: { identifier: find(r.a).identifier } })) },
    relations: { nodes: relations.filter(r => r.a === i.id).map(r => ({ id: r.id, type: 'blocks', relatedIssue: { identifier: find(r.b).identifier } })) },
    comments: { nodes: comments.filter(c => c.issueId === i.id) } });
  const touch = i => { i.updatedAt = at(); };
  function answer(q, v) {
    if (/issueCreate/.test(q)) {
      const { id, title, description = null, parentId = null, stateId = 's-unstarted', labelIds = [] } = v.input;
      const i = { id, identifier: `T-${++n}`, title, description, parentId: parentId && find(parentId).id, state: STATES.find(s => s.id === stateId), labelIds, sortOrder: -n, priority: 0, project: null };
      touch(i); issues.push(i);
      return { issueCreate: { issue: { id, identifier: i.identifier } } };
    }
    if (/commentCreate/.test(q)) {
      if (comments.some(c => c.id === v.id)) throw new Error('duplicate id');
      comments.push({ id: v.id, issueId: find(v.i).id, body: v.b, createdAt: at() }); return { commentCreate: { success: true } };
    }
    if (/commentUpdate/.test(q)) { comments.find(c => c.id === v.id).body = v.b; return { commentUpdate: { success: true } }; }
    if (/issueUpdate/.test(q)) {
      const i = find(v.i);
      if (v.d !== undefined) i.description = v.d;
      if (v.t !== undefined) i.title = v.t;
      if (v.p !== undefined) i.parentId = find(v.p).id;
      if (v.s !== undefined) i.state = STATES.find(s => s.id === v.s);
      touch(i); return { issueUpdate: { success: true } };
    }
    if (/issueRelationCreate/.test(q)) { relations.push({ id: v.id ?? `r-${relations.length}`, a: find(v.a).id, b: find(v.b).id }); touch(find(v.b)); return { issueRelationCreate: { success: true } }; }
    if (/issueRelationDelete/.test(q)) { const r = relations.findIndex(x => x.id === v.id); touch(issues.find(i => i.id === relations[r].b)); relations.splice(r, 1); return { issueRelationDelete: { success: true } }; }
    if (/issueLabelCreate/.test(q)) { const l = { id: `l-${labels.length}`, name: v.input.name }; labels.push(l); return { issueLabelCreate: { issueLabel: { id: l.id } } }; }
    if (/attachmentCreate/.test(q)) return { attachmentCreate: { success: true } };
    if (/issueLabels/.test(q)) return { issueLabels: { nodes: labels.filter(l => l.name.toLowerCase() === v.n.toLowerCase()) } };
    if (/teams\(/.test(q)) return { teams: { nodes: [{ id: 'team-T' }] } };
    if (/workflowStates/.test(q)) return { workflowStates: { nodes: STATES } };
    if (/viewer/.test(q)) return { viewer: { id: 'me' } };
    if (/issues\(/.test(q)) {
      const since = (v.filter.or?.[0] ?? v.filter).updatedAt?.gte;
      return { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues.filter(i => !since || i.updatedAt >= since).map(node) } };
    }
    if (/AttachmentFilter/.test(q)) return { attachments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }; // links changed since: none here
    if (/comment\(id/.test(q)) return { comment: comments.find(c => c.id === v.id) ?? null };
    if (/issue\(id/.test(q)) return { issue: node(find(v.id)) };
    throw new Error(`the fake has no answer for ${q.slice(0, 60)}`);
  }
  const fetchImpl = async (_url, init) => {
    const { query, variables = {} } = JSON.parse(init.body);
    calls.push(query);
    const lim = limitNext; limitNext = null;
    const headers = new Headers({ 'x-ratelimit-requests-remaining': lim ? '0' : '1000', 'x-ratelimit-requests-reset': String(lim?.reset ?? 0) });
    if (lim) return new Response(JSON.stringify({ errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers });
    try { return new Response(JSON.stringify({ data: answer(query, variables) }), { status: 200, headers }); }
    catch (e) { return new Response(JSON.stringify({ errors: [{ message: e.message }] }), { status: 200, headers }); }
  };
  return { fetchImpl, calls, find, comments, limit: reset => { limitNext = { reset }; },
    setStatus: (id, name) => { const i = find(id); i.state = STATES.find(s => s.name === name); touch(i); } };
}

// Each harness gives the same views of its tracker: the ticket's text, its blockers and its comments. A tracker also names its
// statuses (S: parked, todo, started, done, cancelled), the config that maps ready to no status (readyNull), and how its calls
// that write a status (writes) and read one issue (reads) look.
const ADAPTERS = [
  {
    name: 'linear', file: 'adapters/tracker/linear.mjs', tracker: true,
    S: { parked: 'Backlog', todo: 'Todo', started: 'In Progress', done: 'Done', cancelled: 'Canceled' },
    readyNull: { in: { Todo: 'ready' }, out: { ready: null } }, writes: /issueUpdate/, reads: /issue\(id/,
    make({ now, states } = {}) {
      const api = fakeLinear(), db = open(), clock = { t: 1_000 };
      const adapter = linear({ apiKey: 'test-key', team: 'T', fetchImpl: api.fetchImpl, now: now ?? (() => clock.t), pushFrom: 'start', ...(states ? { states } : {}) });
      const issue = id => api.find(id);
      return { adapter, db, api, clock, statusOf: id => api.find(id).state.name,
        parent: async () => (await adapter.create({ title: 'Parent: a goal', teamFrom: 'T', key: 'seed:parent' })).id,
        bodyOf: id => issue(id).description, titleOf: id => issue(id).title, commentsOf: id => api.comments.filter(c => c.issueId === issue(id).id).map(c => c.body),
        parentOf: id => { const i = api.find(id); return i.parentId ? api.find(i.parentId).identifier : null; },
        blockersOf: async id => (await adapter.pull()).find(e => e.ticket === id).payload.blockers };
    },
  },
  {
    name: 'github-issues', file: 'adapters/tracker/github-issues.mjs', tracker: true,
    S: { parked: 'Open', todo: 'Ready', started: 'Ready', done: 'Closed', cancelled: 'Not planned' },
    readyNull: { in: { ready: 'ready' }, out: { ready: null } }, writes: /closeIssue|reopenIssue|LabelsToLabelable|LabelsFromLabelable/, reads: /issue\(number/,
    make({ now, states } = {}) {
      const api = fakeGithubIssues(), db = open(), clock = { t: 1_000 };
      const adapter = githubIssues({ apiKey: 'test-key', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl, now: now ?? (() => clock.t), pushFrom: 'start', ...(states ? { states } : {}) });
      return { adapter, db, api, clock, statusOf: id => api.statusOf(id),
        parent: async () => api.add({ title: 'Parent: a goal', labels: ['for-of'] }) && `GH-${api.issues.length}`,
        bodyOf: id => api.find(id).body.replace(/\n<!-- outcome-factory:create:[^>]*-->$/, ''), titleOf: id => api.find(id).title, commentsOf: id => api.find(id).comments.map(c => c.body),
        parentOf: id => { const p = api.find(id).parent; return p ? `GH-${p}` : null; },
        blockersOf: async id => (await adapter.pull()).find(e => e.ticket === id).payload.blockers };
    },
  },
  {
    name: 'jira', file: 'adapters/tracker/jira.mjs', tracker: true,
    S: { parked: 'Backlog', todo: 'To Do', started: 'In Progress', done: 'Done', cancelled: 'Canceled' },
    readyNull: { in: { 'To Do': 'ready' }, out: { ready: null } }, writes: /^POST \/issue\/[^/]+\/transitions$/, reads: /^GET \/issue\/[^/]+$/,
    make({ now, states } = {}) {
      const api = fakeJira(), db = open(), clock = { t: 1_000 };
      const adapter = jira({ apiKey: 'test-key', email: FAKE_EMAIL, site: 'example.atlassian.net', team: 'PROJ', fetchImpl: api.fetchImpl,
        now: now ?? (() => clock.t), pushFrom: 'start', ...(states ? { states } : {}) });
      return { adapter, db, api, clock, statusOf: id => api.statusOf(id),
        parent: async () => api.add({ summary: 'Parent: a goal', type: 'Epic' }).key,
        bodyOf: id => adfText(api.find(id).description), titleOf: id => api.find(id).summary, commentsOf: id => api.find(id).comments.map(c => adfText(c.body)),
        parentOf: id => api.find(id).parent,
        blockersOf: async id => (await adapter.pull()).find(e => e.ticket === id).payload.blockers };
    },
  },
  {
    name: 'local', file: 'adapters/tracker/local.mjs', tracker: false,
    make() {
      const db = open(), adapter = local({ db });
      return { adapter, db,
        parent: async () => { db.upsertTicket({ id: 'G-1', source: 'local', job: 'review', intent: 'open' }); return 'G-1'; },
        bodyOf: id => db.ticket(id).body, titleOf: id => db.ticket(id).title, commentsOf: id => db.entries(id, 'finding').map(e => e.body.text),
        parentOf: id => db.ticket(id).parent,
        blockersOf: async id => db.ticket(id).blockers };
    },
  },
];

for (const A of ADAPTERS) {
  const it = (title, fn, { trackerOnly = false } = {}) => test(`${A.name}: ${title}`, { skip: trackerOnly && !A.tracker && 'a tracker-only case' }, fn);

  it('has exactly the contract fields, each of its type', () => {
    const { adapter } = A.make();
    for (const [k, type] of Object.entries(REQUIRED)) assert.equal(typeof adapter[k], type, `${k} is required`);
    for (const k of Object.keys(adapter)) assert.ok(REQUIRED[k] || OPTIONAL[k], `${k} is not a contract field`);
    for (const [k, type] of Object.entries(OPTIONAL)) if (k in adapter) assert.equal(typeof adapter[k], type, k);
    assert.ok(ADAPTER_STAGES.includes(adapter.stage), `stage is one of ${ADAPTER_STAGES}`);
    if (adapter.stage === 'stable') assert.ok(adapter.maintainer.trim(), 'a stable adapter names its maintainer');
  });

  it(`is at most ${MAX_ADAPTER_LINES} lines`, () => {
    const lines = readFileSync(new URL(`../${A.file}`, import.meta.url), 'utf8').trimEnd().split('\n').length;
    assert.ok(lines <= MAX_ADAPTER_LINES, `${A.file} has ${lines} lines; move what is not its tracker's own into core.mjs`);
  });

  it('files tickets under a parent, each with its own id', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', body: 'do a', parent, key: 'k:a' });
    const b = await h.adapter.create({ title: 'B', parent, key: 'k:b', repo: 'app' });
    assert.notEqual(a.id, b.id);
    assert.deepEqual([a.title, a.parent, a.job, b.parent, b.repo], ['A', parent, h.adapter.defaultJob, parent, 'app']);
    assert.equal(h.bodyOf(a.id), 'do a');
  });

  it('blocks and unblocks, and a repeat block changes nothing', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:a' }), b = await h.adapter.create({ title: 'B', parent, key: 'k:b' });
    await h.adapter.block(a.id, b.id); await h.adapter.block(a.id, b.id);
    assert.deepEqual(await h.blockersOf(b.id), [a.id]);
    await h.adapter.unblock(a.id, b.id);
    assert.deepEqual(await h.blockersOf(b.id), []);
  });

  it('replaces the text, and ticks a Done-when line only while it reads the same', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:a', body: 'old' });
    await h.adapter.updateBody(a.id, '## Done when\n\n- [ ] it loads\n- [ ] it saves');
    await h.adapter.tick(a.id, 2, 'it saves'); await h.adapter.tick(a.id, 1, 'something else');
    assert.equal(h.bodyOf(a.id), '## Done when\n\n- [ ] it loads\n- [x] it saves');
  });

  it('replaces the title, leaving the text as it was', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'Load it', parent, key: 'k:t', body: 'kept' });
    await h.adapter.setTitle(a.id, 'Load it [it-loads]');
    assert.equal(h.titleOf(a.id), 'Load it [it-loads]');
    assert.equal(h.bodyOf(a.id), 'kept');
  });

  it('moves a ticket under another parent', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:p1' });
    const other = h.api ? (A.name === 'linear' ? (await h.adapter.create({ title: 'Parent: other', teamFrom: 'T', key: 'seed:other' })).id
      : A.name === 'jira' ? h.api.add({ summary: 'Parent: other', type: 'Epic' }).key : (h.api.add({ title: 'Parent: other', labels: ['for-of'] }), `GH-${h.api.issues.length}`))
      : (h.db.upsertTicket({ id: 'G-2', source: 'local', job: 'review', intent: 'open' }), 'G-2');
    await h.adapter.setParent(a.id, other);
    assert.equal(h.parentOf(a.id), other);
  });

  it('a comment repeated with the same key is posted once, and roles read as a list', async () => {
    const h = A.make(), parent = await h.parent();
    await h.adapter.comment(parent, 'Done: built it', 'k:done'); await h.adapter.comment(parent, 'Done: built it', 'k:done');
    assert.equal(h.commentsOf(parent).filter(c => c.endsWith('Done: built it')).length, 1);
    assert.ok(Array.isArray(await h.adapter.roles(parent)));
  });

  it('a pull translates tracker statuses to open, held, closed and cancelled, and a stored read position sends no repeat', async () => {
    const h = A.make(), parent = await h.parent();
    const ids = [];
    for (const k of ['a', 'b', 'c', 'd']) ids.push((await h.adapter.create({ title: k, parent, key: `k:${k}` })).id);
    (await h.adapter.pull(h.db)).commit();
    h.api.setStatus(ids[1], A.S.parked); h.api.setStatus(ids[2], A.S.done); h.api.setStatus(ids[3], A.S.cancelled);
    const evs = await h.adapter.pull(h.db);
    evs.commit();
    const seen = new Set(evs.map(e => e.key));
    const intents = Object.fromEntries(evs.filter(e => e.type === 'ticket.upsert').map(e => [e.ticket, e.payload.intent]));
    assert.deepEqual(ids.slice(1).map(id => intents[id]), ['held', 'closed', 'cancelled']);
    assert.equal((await A.make().adapter.pull()).length, 0, 'a new install with no tickets reads nothing');
    h.api.setStatus(ids[0], A.S.done); // a change of content: a move that keeps the intent (Todo to In Progress) changes nothing the engine reads, so it writes nothing
    // the pull asks from the stored position on; an event at the position itself comes again with the same key, so it is no repeat
    assert.deepEqual((await h.adapter.pull(h.db)).filter(e => !seen.has(e.key)).map(e => [e.ticket, e.payload.intent]), [[ids[0], 'closed']]);
  }, { trackerOnly: true });

  it('a rate limit fails at once with its retry time, and no call goes out before it', async () => {
    const h = A.make();
    h.api.limit(6_000);
    const e = await h.adapter.pull().catch(x => x);
    assert.equal(e.retryAt, 6_000);
    const sent = h.api.calls.length;
    await assert.rejects(h.adapter.comment('T-1', 'hi', 'k:hi'), /rate limit/);
    assert.equal(h.api.calls.length, sent);
    h.clock.t = 6_001;
    assert.equal((await h.adapter.pull()).length, 0);
  }, { trackerOnly: true });

  it('a push moves the ticket to the status its stage maps to, once', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:a' });
    h.db.upsertTicket({ id: a.id, source: A.name, job: 'build' });
    h.db.addEntry({ ticket: a.id, kind: 'stage', body: { stage: 'done' } });
    assert.equal(await h.adapter.push(h.db), 1);
    assert.equal(await h.adapter.push(h.db), 0);
    const evs = await h.adapter.pull();
    assert.equal(evs.find(e => e.ticket === a.id).payload.intent, 'closed');
  }, { trackerOnly: true });

  // The events the push stored from its reads of one ticket, oldest first.
  const readsOf = (h, id) => h.db.pendingEvents().filter(e => e.key.startsWith(`${A.name}:read:${id}:`));

  it('every status write is followed by a read of that ticket, and only that read changes its intent', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:a' });
    h.db.upsertTicket({ id: a.id, source: A.name, job: 'build', intent: 'open' });
    h.db.addEntry({ ticket: a.id, kind: 'stage', body: { stage: 'done' } });
    const from = h.api.calls.length;
    assert.equal(await h.adapter.push(h.db), 1);
    const calls = h.api.calls.slice(from), write = calls.findIndex(q => A.writes.test(q));
    assert.ok(write >= 0, 'the status is written');
    assert.ok(calls.slice(write + 1).some(q => A.reads.test(q)), 'the ticket is read after the write');
    assert.deepEqual(readsOf(h, a.id).map(e => e.payload.intent), ['closed'], 'the read after the write is stored');
    assert.equal(h.db.ticket(a.id).intent, 'open', 'the write itself sets no intent: the stored read does, at the next tick');
  }, { trackerOnly: true });

  it('a status the owner set since the last read is kept: the engine writes nothing over it', async () => {
    const h = A.make(), parent = await h.parent();
    const a = await h.adapter.create({ title: 'A', parent, key: 'k:a' });
    h.db.upsertTicket({ id: a.id, source: A.name, job: 'build', intent: 'open' });
    h.api.setStatus(a.id, A.S.cancelled); // the owner, during the run
    h.db.addEntry({ ticket: a.id, kind: 'stage', body: { stage: 'done' } });
    const from = h.api.calls.length;
    await h.adapter.push(h.db);
    assert.equal(h.api.calls.slice(from).filter(q => A.writes.test(q)).length, 0, 'no status is written');
    assert.equal(h.statusOf(a.id), A.S.cancelled);
    assert.deepEqual(readsOf(h, a.id).map(e => e.payload.intent), ['cancelled']);
    assert.match(h.db.entries(a.id, 'note').at(-1).body.text, /owner moved this ticket.*kept/);
  }, { trackerOnly: true });

  it('an intent the engine wants for a tracker ticket (a gate it closes, a restart) is written and read back, never set', async () => {
    const h = A.make(), parent = await h.parent();
    const g = await h.adapter.create({ title: 'Round check', parent, key: 'k:g' });
    const c = await h.adapter.create({ title: 'C', parent, key: 'k:c' });
    h.db.upsertTicket({ id: parent, source: A.name, job: 'review' });
    h.db.upsertTicket({ id: g.id, source: A.name, parent, kind: 'gate', intent: 'open' });
    h.api.setStatus(c.id, A.S.cancelled);
    h.db.upsertTicket({ id: c.id, source: A.name, job: 'build', intent: 'cancelled' });
    await closeOutcome(h.db, h.db.ticket(parent), A.name);
    h.db.reopen(c.id, A.name);
    assert.deepEqual([h.db.ticket(g.id).intent, h.db.ticket(c.id).intent], ['open', 'cancelled'], 'nothing is set before the tracker is read');
    await h.adapter.push(h.db);
    assert.deepEqual([h.statusOf(g.id), h.statusOf(c.id)], [A.S.done, A.S.todo]);
    assert.deepEqual([readsOf(h, g.id).at(-1).payload.intent, readsOf(h, c.id).at(-1).payload.intent], ['closed', 'open']);
    assert.deepEqual(h.db.kvKeys(OWED_INTENT), [], 'each owed status is written once');
  }, { trackerOnly: true });

  // The owner answered "Do them now" for parked tickets, but the board maps ready to no status and they sit in Backlog: the owed
  // open intent was dropped with nothing written, so they stayed parked and their outcome waited with free slots (2026-12-12).
  it('an owed open intent moves a parked Backlog ticket to Todo even when the config writes no status for ready', async () => {
    const h = A.make({ states: A.readyNull }), parent = await h.parent();
    const p = await h.adapter.create({ title: 'Parked', parent, key: 'k:p' });
    h.api.setStatus(p.id, A.S.parked);
    h.db.upsertTicket({ id: p.id, source: A.name, parent, job: 'build', intent: 'held' });
    h.db.setIntent(p.id, 'open', A.name);
    await h.adapter.push(h.db);
    assert.equal(h.statusOf(p.id), A.S.todo);
    assert.equal(readsOf(h, p.id).at(-1).payload.intent, 'open');
    assert.deepEqual(h.db.kvKeys(OWED_INTENT), [], 'written once, then no longer owed');
    h.db.addEntry({ ticket: p.id, kind: 'stage', body: { stage: 'ready' } });
    h.api.setStatus(p.id, A.S.started);
    await h.adapter.push(h.db);
    assert.equal(h.statusOf(p.id), A.S.started, 'a stage push still writes nothing for ready');
  }, { trackerOnly: true });

  it('a done outcome taken back for picks reopens in the tracker first; an owed write that fails stays owed with an alarm', async () => {
    const h = A.make(), parent = await h.parent();
    const d = await h.adapter.create({ title: 'D', parent, key: 'k:d' });
    h.api.setStatus(d.id, A.S.done);
    h.db.upsertTicket({ id: d.id, source: A.name, job: 'review', intent: 'closed' });
    assert.equal(h.db.reopenDone(d.id, A.name), true);
    assert.equal(h.db.ticket(d.id).intent, 'closed', 'nothing is set before the tracker is read');
    h.api.limit(6_000);
    await h.adapter.push(h.db);
    assert.deepEqual(h.db.kvKeys(OWED_INTENT), [`${OWED_INTENT}${d.id}`], 'still owed');
    assert.match(h.db.alarms().find(a => a.key === `owed:${d.id}`).text, /could not write the open status/);
    h.clock.t = 6_001;
    await h.adapter.push(h.db);
    assert.equal(h.statusOf(d.id), A.S.todo);
    assert.equal(readsOf(h, d.id).at(-1).payload.intent, 'open');
    assert.equal(h.db.alarms().some(a => a.key === `owed:${d.id}`), false);
  }, { trackerOnly: true });
}
