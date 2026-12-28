// A tracker rate limit holds only the steps that wait on the tracker: a ready build still starts, a tracker answer before the
// retry time wakes the waiting step, and a fault of the whole machine still holds every start. Reads may go with keys a pool
// lends (a stand-in Pool Shark here); writes go with the install's own key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { PR_PACE_WORDS } from '../src/error-kind.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { limitedClient } from '../adapters/tracker/core.mjs';

const HOUR = 3600_000;

// One run of A-1 meets `error`; then B-1 (another repository) and A-2 are filed. `tracker` is the adapter the controller reads.
async function held(error, { tracker } = {}) {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  let failing = true;
  const agent = { name: 'x', finish: async () => {}, async run(ctx) {
    seen.push(ctx.ticket.id);
    if (ctx.ticket.id === 'A-1' && failing) throw Object.assign(new Error(error.message), error.code ? { code: error.code } : {}, error.retryAt ? { retryAt: error.retryAt(t), ...(/^linear/.test(error.message) && { tracker: 'linear' }) } : {});
    await new Promise(() => {}); // the other runs keep working
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent, ...(tracker && { tracker: tracker(() => t) }) }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  const settle = async () => { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += 1000; };
  db.upsertTicket({ id: 'A-1', source: 'tracker', title: 'a1', job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 3 && !db.runsIn('waiting').length; i++) await settle();
  assert.equal(db.runsIn('waiting').length, 1, 'the first run is held on its fault');
  failing = false;
  return { db, seen, settle, file() {
    db.upsertTicket({ id: 'A-2', source: 'tracker', title: 'a2', job: 'build', intent: 'open', repo: 'alpha' });
    db.upsertTicket({ id: 'B-1', source: 'tracker', title: 'b1', job: 'build', intent: 'open', repo: 'beta' });
  }, advance: ms => { t += ms; } };
}

const LIMIT = { message: 'linear: rate limit, retry at 2026-12-22T11:16:00.000Z', retryAt: t => t + HOUR };

test('a run that waits on a tracker rate limit stops no other ready build', async () => {
  const h = await held(LIMIT);
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1'), 'a build of another repository starts');
  assert.ok(h.seen.includes('A-2'), 'a build of the same repository starts');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
  assert.equal(h.db.runsIn('waiting').length, 1, 'the limited step still waits');
});

test('an older step held by the words of a tracker limit alone holds no other build either', async () => {
  const h = await held({ message: 'linear: rate limit, retry at 2026-12-22T11:16:00.000Z' });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1'));
});

test('a network fault of the whole machine still holds every new run', async () => {
  const h = await held({ message: 'fetch failed: getaddrinfo ENOTFOUND api.example.com', code: 'ENOTFOUND' });
  h.file(); await h.settle();
  assert.ok(!h.seen.includes('B-1') && !h.seen.includes('A-2'), 'no new run starts');
  assert.match(h.db.guardReason() ?? '', /waits out a fault/);
});

test('a run that waits on a GitHub rate limit stops no other ready build, and the board names the limit and its end', async () => {
  const h = await held({ message: 'GraphQL: API rate limit already exceeded for user ID 1. (mergePullRequest)', retryAt: t => t + HOUR });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1'), 'a build of another repository starts');
  assert.ok(h.seen.includes('A-2'), 'a build of the same repository starts');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
  assert.equal(h.db.runsIn('waiting').length, 1, 'the limited step still waits');
  assert.match(h.db.alarms().find(a => a.key === 'engine:github-limit')?.text ?? '', /^GitHub rate limit until \d{1,2}:\d{2} [AP]M(?: on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?)?: steps that need GitHub wait, new builds start\.$/);
});

test('a run that waits on a failed GitHub token pool stops no other ready build', async () => {
  const h = await held({ message: 'the GitHub token pool command `node cli.mjs lend github-reads` failed (exit 3)', retryAt: t => t + 60_000 });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1') && h.seen.includes('A-2'), 'other builds start');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
  assert.equal(h.db.runsIn('waiting').length, 1, 'the run that needs GitHub still waits');
});

test('GitHub\'s limit on new pull requests (its own words) holds only that step: another ready build starts', async () => {
  const h = await held({ message: 'GraphQL: was submitted too quickly (createPullRequest)', retryAt: t => t + 5 * 60_000 });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1') && h.seen.includes('A-2'), 'other builds start');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
  assert.equal(h.db.runsIn('waiting').length, 1, 'the limited step still waits');
});

test('a new pull request that waits for its turn holds only its own step, and no limit is named', async () => {
  const h = await held({ message: `${PR_PACE_WORDS}: the next try is at 11:16 UTC.`, retryAt: t => t + 5 * 60_000 });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1') && h.seen.includes('A-2'), 'other builds start');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
  assert.ok(!h.db.alarms().some(x => x.key === 'engine:github-limit'), 'no alarm says GitHub limits us');
});

test('a Claude plan limit still holds every new run', async () => {
  const h = await held({ message: "You've hit your weekly limit" });
  h.file(); await h.settle();
  assert.ok(!h.seen.includes('B-1') && !h.seen.includes('A-2'), 'no new run starts');
  assert.match(h.db.guardReason() ?? '', /waits out a fault/);
});

test('a tracker answer before the retry time wakes the waiting step at once', async () => {
  let state = null, probes = 0, answers = false;
  const tracker = now => ({ name: 'linear', limit: () => state ?? { until: now() + HOUR, okAt: null, calls: [{ kind: 'issues', count: 812 }, { kind: 'issue', count: 40 }] },
    probe: async () => { probes++; if (answers) state = { until: null, okAt: now(), calls: [] }; return state ?? { until: now() + HOUR, okAt: null, calls: [] }; } });
  const h = await held(LIMIT, { tracker });
  await h.settle();
  assert.equal(h.seen.filter(x => x === 'A-1').length, 1, 'while the tracker stays limited, the step waits for its retry time');
  const line = h.db.alarms().find(a => a.key === 'engine:tracker-limit');
  assert.match(line?.text ?? '', /^linear rate limit until \d{1,2}:\d{2} [AP]M(?: on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?)?: .* Most calls in the last hour: issues \(812\)\.$/, 'the board names the limit, its end and the top caller');
  assert.ok(probes >= 1, 'the tracker is asked while a step waits on it');
  answers = true; h.advance(60_000);
  await h.settle();
  assert.equal(h.seen.filter(x => x === 'A-1').length, 2, 'the step went on long before its retry time');
  assert.ok(!h.db.alarms().some(a => a.key === 'engine:tracker-limit'), 'the board line goes with the limit');
});

// A stand-in Linear: answers by the authorization header. `limited` lists the keys Linear limits now.
function standIn(limited = new Set()) {
  const seen = [];
  const fetchImpl = async (url, { headers, body }) => {
    const { query } = JSON.parse(body), key = headers.authorization;
    seen.push({ key, write: /^\s*mutation/.test(query) });
    const hit = limited.has(key);
    const head = new Map([['x-ratelimit-requests-remaining', hit ? '0' : '4000'], ['x-ratelimit-requests-reset', String(2_000_000_000_000)]]);
    const json = hit ? { errors: [{ message: 'rate limited', extensions: { code: 'RATELIMITED' } }] }
      : /issueLabels/.test(query) ? { data: { issueLabels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ name: 'repo:alpha' }] } } }
      : { data: { issueUpdate: { success: true } } };
    return { status: hit ? 400 : 200, ok: !hit, headers: { get: k => head.get(k) ?? null }, json: async () => json };
  };
  return { fetchImpl, seen };
}
// A stand-in Pool Shark: each lend gives the next app's key, while it has room; each report is kept.
function pool(apps) {
  const lent = [], reports = [];
  const run = async (cmd, args) => {
    assert.equal(cmd, 'poolshark');
    if (args[0] === 'lend') {
      assert.equal(args[1], 'linear-read', 'the column from the setting');
      const app = apps[lent.length]; if (!app) throw new Error('poolshark exited 1: no room in the pool');
      lent.push(app); return JSON.stringify({ secret: app, lease: `lease-${lent.length}`, lease_ends_at: new Date(Date.now() + HOUR).toISOString() });
    }
    if (args[0] === 'report') { reports.push(args.slice(1)); return ''; }
    throw new Error(`unknown poolshark command ${args[0]}`);
  };
  return { run, lent, reports };
}

test('with a column set, reads go with the lent key, writes with LINEAR_API_KEY, and a limited app hands the read to the next app at once', async () => {
  const L = standIn(new Set(['Bearer app-one'])), P = pool(['app-one', 'app-two']);
  const api = linear({ apiKey: 'lin_api_own', team: 'T', fetchImpl: L.fetchImpl, readKey: { column: 'linear-read' }, run: P.run });
  assert.deepEqual((await api.labels('T')).labels, ['repo:alpha'], 'the read is answered in the same call, with no wait');
  assert.deepEqual(L.seen.map(s => s.key), ['Bearer app-one', 'Bearer app-two'], 'the limited app, then the next lease');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(P.reports[0].slice(0, 3), ['lease-1', '--remaining', '0'], 'the limited app is reported with no calls left');
  await api.setTitle('issue-id', 'a new title');
  assert.deepEqual(L.seen.at(-1), { key: 'lin_api_own', write: true }, 'a write goes with LINEAR_API_KEY');
  assert.equal(api.limit().until, null, 'the own key is not limited');
  const kinds = Object.fromEntries(api.limit().calls.map(c => [c.kind, c.count]));
  assert.deepEqual(kinds, { issueLabels: 2, issueUpdate: 1 }, 'every call counts by kind, lent or own');
  assert.ok(!JSON.stringify(api.limit()).includes('app-'), 'no lent key is in the state the engine shows');
});

test('with no column set, or no room in the pool, LINEAR_API_KEY serves every read', async () => {
  const L = standIn();
  const plain = linear({ apiKey: 'lin_api_own', team: 'T', fetchImpl: L.fetchImpl, run: async () => { throw new Error('no pool is asked'); } });
  await plain.labels('T');
  const P = pool([]);
  const empty = linear({ apiKey: 'lin_api_own', team: 'T', fetchImpl: L.fetchImpl, readKey: { column: 'linear-read' }, run: P.run });
  await empty.labels('T'); await empty.labels('T');
  assert.deepEqual(L.seen.map(s => s.key), ['lin_api_own', 'lin_api_own', 'lin_api_own']);
  assert.equal(P.lent.length, 0);
});

test('the engine counts its tracker calls by kind for the last hour, and a limited key is asked again once a minute', async () => {
  let t = 1_000_000_000_000, limitedNow = true, sent = 0;
  const head = rem => new Map([['rem', String(rem)], ['reset', String(t + HOUR)]]);
  const call = limitedClient({ name: 'linear', url: 'https://tracker.example/graphql', now: () => t, remainingHeader: 'rem', resetHeader: 'reset', probe: { query: '{viewer{id}}' },
    kindOf: b => /\{\s*(\w+)/.exec(b?.query ?? '')?.[1] ?? 'other', isLimited: r => r.status === 429,
    fetchImpl: async () => { sent++; const h = head(limitedNow ? 0 : 900); return { status: limitedNow ? 429 : 200, ok: !limitedNow, headers: { get: k => h.get(k) ?? null }, json: async () => ({ data: {} }) }; } });
  await assert.rejects(call({ query: '{issues{id}}' }), e => e.retryAt === t + HOUR && e.tracker === 'linear');
  await assert.rejects(call({ query: '{issues{id}}' }), /rate limit/, 'within the minute: no call goes out');
  assert.equal(sent, 1);
  t += 60_000; limitedNow = false;
  await call({ query: '{issue{id}}' });
  assert.equal(sent, 3, 'the small call, then the read itself, long before the reset');
  assert.equal(call.state().until, null, 'the limit is lifted at once');
  assert.deepEqual(call.state().calls, [{ kind: 'issue', count: 1 }, { kind: 'issues', count: 1 }, { kind: 'viewer', count: 1 }]);
  t += HOUR;
  assert.deepEqual(call.state().calls, [], 'calls older than an hour drop out');
});

test('near a limit, reads wait and writes still go out', async () => {
  const t = 1_000_000_000_000;
  const h = new Map([['rem', '50'], ['reset', String(t + HOUR)]]);
  const call = limitedClient({ name: 'linear', url: 'https://tracker.example/graphql', now: () => t, remainingHeader: 'rem', resetHeader: 'reset', reserve: 100,
    isWrite: b => /^mutation/.test(b.query), fetchImpl: async () => ({ status: 200, ok: true, headers: { get: k => h.get(k) ?? null }, json: async () => ({ data: {} }) }) });
  await call({ query: 'mutation{commentCreate}' });
  assert.equal(call.state().low, true);
  await assert.rejects(call({ query: '{issues{id}}' }), /calls kept for writes/);
  await call({ query: 'mutation{issueUpdate}' });
});

test('a GitHub rate limit that ends is no recovery: three limits in a day file no fix ticket', async () => {
  const h = await held({ message: 'GraphQL: API rate limit already exceeded for user ID 1. (mergePullRequest)', retryAt: t => t + HOUR });
  await h.settle();
  assert.ok(h.db.alarms().some(a => a.key === 'engine:github-limit'), 'the limit is named');
  h.advance(2 * HOUR); await h.settle();
  const row = h.db.alarmRows().find(a => a.key === 'engine:github-limit');
  assert.equal(row.count, 0, 'the alarm is cleared');
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), [], 'the end of a limit counts no recovery');
});

test('one run waiting out a fault with unknown words holds no other start', async () => {
  const h = await held({ message: 'gh exited 1: unexpected end of JSON input', retryAt: t => t + 60_000 });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1') && h.seen.includes('A-2'), 'other builds start');
  assert.equal(h.db.guardReason(), null, 'no machine-wide pause is named');
});

test('a short fault of a made-up kind on one run holds only that run', async () => {
  const h = await held({ message: 'socket closed by the odd service', code: 'EPIPE', retryAt: t => t + 60_000 });
  h.file(); await h.settle();
  assert.ok(h.seen.includes('B-1'), 'another build starts');
});

test('the same fault on two tickets in five minutes is an outage that holds every start and names both', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  const agent = { name: 'x', finish: async () => {}, async run(ctx) {
    seen.push(ctx.ticket.id);
    if (ctx.ticket.repo === 'alpha') throw Object.assign(new Error(`odd service answered nothing for ${ctx.ticket.id}`), { retryAt: t + 3600_000 });
    await new Promise(() => {});
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  const settle = async () => { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += 1000; };
  for (const id of ['A-1', 'A-2']) db.upsertTicket({ id, source: 'tracker', title: id, job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 4 && db.runsIn('waiting').length < 2; i++) await settle();
  assert.equal(db.runsIn('waiting').length, 2);
  db.upsertTicket({ id: 'B-1', source: 'tracker', title: 'b1', job: 'build', intent: 'open', repo: 'beta' });
  await settle();
  assert.ok(!seen.includes('B-1'), 'no new run starts');
  assert.match(db.guardReason() ?? '', /an outage, the same fault on A-1, A-2/);
});

test('runs that wait their turn to open a pull request are no outage: new work starts', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  const agent = { name: 'x', finish: async () => {}, async run(ctx) {
    seen.push(ctx.ticket.id);
    if (ctx.ticket.repo === 'alpha') throw Object.assign(new Error(`${PR_PACE_WORDS}: the next try is at 02:09 UTC.`), { retryAt: t + 3600_000 });
    await new Promise(() => {});
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  const settle = async () => { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += 1000; };
  for (const id of ['A-1', 'A-2']) db.upsertTicket({ id, source: 'tracker', title: id, job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 4 && db.runsIn('waiting').length < 2; i++) await settle();
  assert.equal(db.runsIn('waiting').length, 2);
  db.upsertTicket({ id: 'B-1', source: 'tracker', title: 'b1', job: 'build', intent: 'open', repo: 'beta' });
  await settle();
  assert.ok(seen.includes('B-1'), 'the new run starts');
  assert.doesNotMatch(db.guardReason() ?? '', /outage/);
});
