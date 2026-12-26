import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runnerFallback, LABEL } from '../src/runner-fallback.mjs';
import { kernelOn } from './fake-gh.mjs';
import { hookHealth } from '../src/hook-health.mjs';
import { hookTold } from '../adapters/github.mjs';

const MIN = 60_000;
const fallback = (db, { fetch, lend, now, ...o }) => runnerFallback(db, { kernel: kernelOn(fetch, { lend, now }), now, ...o });
// A fake GitHub: queued runs with their jobs, a variable, and the calls made.
function github({ jobs, variable = true }) {
  const calls = [], t = { now: 10 * MIN };
  const fetch = async (url, { method }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push(`${method} ${path}`);
    const ok = body => new Response(JSON.stringify(body ?? {}), { status: 200 });
    if (path.startsWith('repos/o/a/actions/runs?')) return ok({ workflow_runs: [{ id: 7, html_url: 'https://x/runs/7' }] });
    if (path.includes('/runs/7/jobs')) return ok({ jobs });
    if (path.endsWith('/runs/7') && method === 'GET') return ok({ status: 'completed' });
    if (method === 'DELETE') return new Response(null, { status: variable ? 204 : 404 });
    return ok();
  };
  return { fetch, calls, t };
}
const alarms = [];
const db = { alarm: a => alarms.push(a) };
const make = (gh, extra = {}) => fallback(db, { repos: () => ({ a: { github: 'o/a' }, b: { github: 'o/a' } }), fetch: gh.fetch, now: () => gh.t.now, ...extra });

test('a railway-ci job that waited over 3 minutes moves its run to GitHub with one alarm', async () => {
  alarms.length = 0;
  const gh = github({ jobs: [{ status: 'queued', labels: [LABEL], created_at: new Date(5 * MIN).toISOString() }] });
  assert.equal(await make(gh).pass(), 1);
  const order = gh.calls.filter(c => !c.startsWith('GET'));
  assert.deepEqual(order, ['DELETE repos/o/a/actions/variables/CI_RUNNER', 'POST repos/o/a/actions/runs/7/cancel', 'POST repos/o/a/actions/runs/7/rerun']);
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /o\/a: no Railway runner/);
  assert.match(alarms[0].text, /CI_RUNNER was removed/);
});

test('a job that waited less than 3 minutes, or has another label, is left alone', async () => {
  alarms.length = 0;
  for (const j of [{ status: 'queued', labels: [LABEL], created_at: new Date(8 * MIN).toISOString() }, { status: 'queued', labels: ['ubuntu-latest'], created_at: new Date(1 * MIN).toISOString() }]) {
    const gh = github({ jobs: [j] });
    assert.equal(await make(gh).pass(), 0);
    assert.deepEqual(gh.calls.filter(c => !c.startsWith('GET')), []);
  }
  assert.equal(alarms.length, 0);
});

test('a repository whose variable is already gone still has its run moved', async () => {
  alarms.length = 0;
  const gh = github({ variable: false, jobs: [{ status: 'queued', labels: [LABEL], created_at: new Date(1 * MIN).toISOString() }] });
  assert.equal(await make(gh).pass(), 1);
  assert.ok(gh.calls.includes('POST repos/o/a/actions/runs/7/rerun'));
  assert.doesNotMatch(alarms[0].text, /removed/);
});

// A fake that answers with ETags, a 304 for a repeated one, a token per call and a workflow list.
function etagGithub({ repos = ['o/a'], variable = new Set(repos), workflows = {}, stuckRun = true } = {}) {
  const calls = [], t = { now: 10 * MIN };
  const fetch = async (url, { method, headers }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push({ method, path, auth: headers.authorization, inm: headers['if-none-match'] });
    const repo = path.split('/').slice(1, 3).join('/');
    const tagged = body => headers['if-none-match'] === '"v1"' ? new Response(null, { status: 304 }) : new Response(JSON.stringify(body), { status: 200, headers: { etag: '"v1"' } });
    if (path.includes('/actions/variables/')) return new Response(null, { status: method === 'DELETE' || variable.has(repo) ? 204 : 404 });
    if (path.endsWith('.github/workflows')) return workflows[repo] ? new Response(JSON.stringify([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }])) : new Response('[]');
    if (path.includes('/contents/')) return new Response(JSON.stringify({ content: Buffer.from(workflows[repo] ?? '').toString('base64') }));
    if (path.includes('/actions/runs?')) return tagged({ workflow_runs: stuckRun ? [{ id: 7 }] : [] });
    if (path.includes('/runs/7/jobs')) return tagged({ jobs: [{ status: 'queued', labels: [LABEL], created_at: new Date(8 * MIN).toISOString() }] });
    if (path.endsWith('/runs/7') && method === 'GET') return new Response(JSON.stringify({ status: 'completed' }));
    return new Response('{}');
  };
  return { fetch, calls, t, repos: () => Object.fromEntries(repos.map(r => [r, { github: r }])) };
}

test('with a pool, only the read of the rights to write uses the login, and the writes stay with it', async () => {
  alarms.length = 0;
  const gh = etagGithub();
  gh.t.now = 12 * MIN;
  const fb = fallback(db, { repos: gh.repos, fetch: gh.fetch, lend: async () => ({ token: 'lent' }), now: () => gh.t.now });
  assert.equal(await fb.pass(), 1);
  const reads = gh.calls.filter(c => c.method === 'GET'), writes = gh.calls.filter(c => c.method !== 'GET');
  assert.ok(reads.length >= 3);
  assert.ok(reads.every(c => c.auth === (c.path === 'repos/o/a' ? 'Bearer login' : 'Bearer lent')));
  assert.ok(writes.length >= 3 && writes.every(c => c.auth === 'Bearer login'));
});

test('with no lent token the reads go with the login', async () => {
  const gh = etagGithub({ stuckRun: false });
  await fallback(db, { repos: gh.repos, fetch: gh.fetch, lend: async () => null, now: () => gh.t.now }).pass();
  assert.ok(gh.calls.every(c => c.auth === 'Bearer login'));
});

test('an unchanged list is asked with its ETag, and a run queued past the limit is still moved', async () => {
  alarms.length = 0;
  const gh = etagGithub();
  const fb = fallback(db, { repos: gh.repos, fetch: gh.fetch, now: () => gh.t.now, waitMs: 5 * MIN });
  assert.equal(await fb.pass(), 0); // the job queued at minute 8 has waited 2 minutes
  gh.t.now = 14 * MIN; // 6 minutes now, the list unchanged
  assert.equal(await fb.pass(), 1);
  const lists = gh.calls.filter(c => c.path.includes('/actions/runs?'));
  assert.equal(lists[0].inm, undefined);
  assert.equal(lists[1].inm, '"v1"');
  assert.ok(gh.calls.some(c => c.path.endsWith('/runs/7/rerun')));
});

test('a repository with no runner variable and no railway-ci workflow is not read at each pass', async () => {
  const gh = etagGithub({ repos: ['o/a', 'o/b', 'o/c'], variable: new Set(['o/a']), workflows: { 'o/c': 'runs-on: [railway-ci]' } });
  const fb = fallback(db, { repos: gh.repos, fetch: gh.fetch, now: () => gh.t.now, waitMs: 60 * MIN });
  await fb.pass(); await fb.pass();
  const listed = repo => gh.calls.filter(c => c.path.startsWith(`repos/${repo}/actions/runs?`)).length;
  assert.equal(listed('o/a'), 2);
  assert.equal(listed('o/b'), 0);
  assert.equal(listed('o/c'), 2);
  const checks = gh.calls.filter(c => c.path.startsWith('repos/o/b/')).length;
  gh.t.now += 61 * MIN; await fb.pass();
  assert.ok(gh.calls.filter(c => c.path.startsWith('repos/o/b/')).length > checks);
});

test('the pass stops while the sign-in has 100 calls or fewer left', async () => {
  const gh = etagGithub({ repos: ['o/a', 'o/b'] });
  const low = async (...a) => { const r = await gh.fetch(...a); return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': String(Math.floor(gh.t.now / 1000) + 600) } }); };
  const fb = fallback(db, { repos: gh.repos, fetch: low, now: () => gh.t.now });
  await fb.pass();
  const after = gh.calls.length;
  await fb.pass();
  assert.equal(gh.calls.length, after);
  assert.ok(!gh.calls.some(c => c.path.startsWith('repos/o/b/')));
});

// A fake that refuses the lent token for chosen kinds of read with a 403, and answers the login.
function refusing({ refuse = ['/actions/variables/'], headers = {}, loginRefuses = false } = {}) {
  const calls = [];
  const fetch = async (url, { method, headers: h }) => {
    const path = url.replace('https://api.github.com/', ''), auth = h.authorization;
    calls.push({ method, path, auth });
    if (refuse.some(k => path.includes(k)) && (auth === 'Bearer lent' || loginRefuses)) return new Response(JSON.stringify({ message: headers['retry-after'] || headers['x-ratelimit-remaining'] ? 'API rate limit exceeded' : 'Resource not accessible by integration' }), { status: 403, headers });
    if (path.includes('/actions/variables/')) return new Response('{}', { status: 200, headers: { etag: '"v1"' } });
    if (path.includes('/actions/runs?')) return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return { fetch, calls };
}
const lendOf = async () => ({ token: 'lent' });

test('a variable the lent token is refused is read with the login, and the run lists stay on the lent token', async () => {
  const gh = refusing(), kv = new Map(), t = { now: 10 * MIN };
  const d = { alarm() {}, kv: (k, v) => v === undefined ? kv.get(k) ?? null : kv.set(k, v) };
  const fb = fallback(d, { repos: () => ({ a: { github: 'o/a' } }), fetch: gh.fetch, lend: lendOf, now: () => t.now });
  await fb.pass();
  const v = gh.calls.filter(c => c.path.includes('/actions/variables/')), lists = gh.calls.filter(c => c.path.includes('/actions/runs?'));
  assert.deepEqual(v.map(c => c.auth), ['Bearer lent', 'Bearer login']); // refused once, then the login
  assert.deepEqual(lists.map(c => c.auth), ['Bearer lent']);
  t.now += 6 * MIN; await fb.pass();
  assert.deepEqual(gh.calls.filter(c => c.path.includes('/actions/variables/')).map(c => c.auth), ['Bearer lent', 'Bearer login', 'Bearer login']); // stays with the login
  assert.equal(kv.get('runner-read:o/a'), t.now);
});

test('a read of another kind the lent token is refused goes once to the login and stays there', async () => {
  const gh = refusing({ refuse: ['/actions/runs?'] }), t = { now: 10 * MIN };
  const fb = fallback(db, { repos: () => ({ a: { github: 'o/a' } }), fetch: gh.fetch, lend: lendOf, now: () => t.now });
  await fb.pass(); t.now += 6 * MIN; await fb.pass();
  assert.deepEqual(gh.calls.filter(c => c.path.includes('/actions/runs?')).map(c => c.auth), ['Bearer lent', 'Bearer login', 'Bearer login']);
});

test('a 403 that carries a rate-limit sign is not a refusal of the token', async () => {
  for (const headers of [{ 'x-ratelimit-remaining': '0' }, { 'retry-after': '60' }]) {
    const gh = refusing({ headers }), fb = fallback(db, { repos: () => ({ a: { github: 'o/a' } }), fetch: gh.fetch, lend: lendOf, now: () => 10 * MIN });
    assert.equal(await fb.pass(), 0); // the spent limit ends the pass
    assert.deepEqual(gh.calls.filter(c => c.auth !== 'Bearer lent').map(c => c.path), ['repos/o/a']); // only the read of the rights
  }
});

test('a repository refused by both sign-ins is held by the guard with its status, and the others are still read', async () => {
  const gh = refusing({ loginRefuses: true }), kv = new Map(), raised = [];
  const d = { alarm: a => raised.push(a), kv: (k, v) => v === undefined ? kv.get(k) ?? null : kv.set(k, v) };
  const fb = fallback(d, { repos: () => ({ a: { github: 'o/a' }, b: { github: 'o/b' } }), fetch: gh.fetch, now: () => 10 * MIN });
  await fb.pass(); // the refusal stops the call for o/a; it does not throw
  assert.ok(raised.some(a => a.key === 'engine:refused:runner-watch:o/a' && /403/.test(a.text)));
  assert.ok(gh.calls.some(c => c.path.startsWith('repos/o/b/')));
  assert.equal(kv.has('runner-read:o/a') || kv.has('runner-read:o/b'), false); // no read answered
  const n = gh.calls.filter(c => c.path.startsWith('repos/o/a/')).length;
  await fb.pass();
  assert.equal(gh.calls.filter(c => c.path.startsWith('repos/o/a/')).length, n); // not asked again
});

test('the variable is read again after 5 minutes with the ETag, for a repository that does not use a runner too', async () => {
  const calls = [], kv = new Map(), t = { now: 10 * MIN };
  const d = { alarm() {}, kv: (k, v) => v === undefined ? kv.get(k) ?? null : kv.set(k, v) };
  const fetch = async (url, { headers }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push({ path, inm: headers['if-none-match'] });
    if (path.includes('/actions/variables/')) return headers['if-none-match'] ? new Response(null, { status: 304 }) : new Response('{}', { status: 404 });
    return new Response('[]');
  };
  const fb = fallback(d, { repos: () => ({ a: { github: 'o/a' } }), fetch, now: () => t.now });
  await fb.pass(); t.now += 4 * MIN; await fb.pass();
  assert.equal(calls.filter(c => c.path.includes('/variables/')).length, 1);
  assert.equal(kv.get('runner-read:o/a'), 10 * MIN); // the 404 of a variable not set is a read
  t.now += 2 * MIN; await fb.pass();
  assert.equal(calls.filter(c => c.path.includes('/variables/')).length, 2);
  assert.equal(calls.filter(c => c.path.includes('/workflows')).length, 1); // the workflow files stay once an hour
});

test('alarms check runner: the count of unread repositories, a standing alarm and an empty list', async () => {
  const { unreadRunnerCount, READ_KEY } = await import('../src/runner-fallback.mjs');
  const kv = new Map(), standing = { count: 0 };
  const d = { kv: k => kv.get(k) ?? null, alarmed: () => standing };
  const repos = { a: { github: 'o/a' }, b: { github: 'o/b' }, c: { name: 'no github' } };
  const now = 100 * MIN;
  assert.equal(unreadRunnerCount(d, repos, now), 2); // none read
  kv.set(READ_KEY + 'o/a', String(now - 9 * MIN)); kv.set(READ_KEY + 'o/b', String(now - 2 * MIN));
  assert.equal(unreadRunnerCount(d, repos, now), 0);
  kv.set(READ_KEY + 'o/a', String(now - 11 * MIN));
  assert.equal(unreadRunnerCount(d, repos, now), 1);
  standing.count = 2;
  assert.equal(unreadRunnerCount(d, repos, now), 2);
  assert.equal(unreadRunnerCount(d, {}, now), 2); // empty list, alarm standing
  standing.count = 0;
  assert.equal(unreadRunnerCount(d, {}, now), 1);
});

test('a repository the sign-in cannot write to is not read for a variable, and counts as read', async () => {
  const calls = [], kv = new Map();
  const fetch = async (url, { method }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push(`${method} ${path}`);
    if (path === 'repos/o/x') return new Response(JSON.stringify({ permissions: { push: false, admin: false } }), { status: 200 });
    return new Response('{}', { status: 403 });
  };
  const store = { alarm() {}, kv: (k, v) => v === undefined ? kv.get(k) ?? null : kv.set(k, v), kvKeys: () => [], kvDelete: () => false, clearAlarm() {} };
  const w = fallback(store, { repos: () => ({ x: { github: 'o/x' } }), fetch, now: () => 10 * MIN });
  assert.equal(await w.pass(), 0);
  assert.deepEqual(calls, ['GET repos/o/x']);
  assert.equal(kv.get('runner-read:o/x'), 10 * MIN);
});

test('a repository GitHub cannot resolve holds the count at 0 once its one alarm stands', async () => {
  const { unreadRunnerCount, READ_KEY } = await import('../src/runner-fallback.mjs');
  const kv = new Map(), rows = [];
  const d = { kv: k => kv.get(k) ?? null, alarmed: () => ({ count: 0 }), alarms: () => rows };
  const repos = { a: { github: 'o/a' }, gone: { github: 'o/gone' } };
  const now = 100 * MIN;
  kv.set(READ_KEY + 'o/a', String(now - MIN));
  assert.equal(unreadRunnerCount(d, repos, now), 1); // the bad slug is unread, no alarm yet
  rows.push({ key: 'engine:refused:runner-watch:o/gone', count: 1 });
  assert.equal(unreadRunnerCount(d, repos, now), 0); // one alarm names it: it is left out
  kv.set(READ_KEY + 'o/a', String(now - 11 * MIN));
  assert.equal(unreadRunnerCount(d, repos, now), 1); // the others still count
  assert.equal(unreadRunnerCount(d, { gone: { github: 'o/gone' } }, now), 0); // all refused: not the empty-list 1
});

// An engine with GitHub's messages coming in: passes every 30 seconds, messages as hookTold reads them.
const HOUR = 60 * MIN, repository = { full_name: 'o/a', default_branch: 'main' };
function live({ jobs = [] } = {}) {
  const t = { now: 100 * MIN }, calls = [], kv = new Map(), queue = { jobs };
  const raised = [];
  const d = { alarm: a => raised.push(a.key), clearAlarm() {}, alarmed: () => ({ count: 0 }), kv: (k, v) => v === undefined ? kv.get(k) ?? null : kv.set(k, v), now: () => t.now };
  const fetch = async (url, { method }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push({ method, path, at: t.now });
    const ok = body => new Response(JSON.stringify(body), { status: 200 });
    if (path.includes('/actions/variables')) return ok({ total_count: 1, variables: [{ name: 'CI_RUNNER' }] });
    if (path.includes('/actions/runs?')) return ok({ workflow_runs: queue.jobs.length ? [{ id: 7 }] : [] });
    if (path.includes('/runs/7/jobs')) return ok({ jobs: queue.jobs });
    if (method === 'POST' && path.endsWith('/rerun')) queue.jobs = [];
    return ok({ status: 'completed' });
  };
  const e = { t, queue, kv, calls, lost: () => raised.filter(k => k === 'hook-lost:o/a').length };
  e.start = () => {
    e.health = hookHealth(d);
    e.fb = fallback(d, { repos: () => ({ a: { github: 'o/a' } }), fetch, now: () => t.now, health: e.health, backupMs: 10 * MIN });
  };
  e.run = async ms => { for (const end = t.now + ms; t.now < end; t.now += 30_000) await e.fb.pass(); };
  e.send = (kind, action, more = {}) => e.health.heard(hookTold(kind, { repository, action, [kind]: { id: kind === 'workflow_job' ? 1 : 7, ...more } }));
  e.job = (action, labels = [LABEL]) => e.send('workflow_job', action, { labels, created_at: new Date(t.now).toISOString() });
  e.prime = () => e.send('workflow_job', 'completed', { id: 99, labels: [LABEL] }); // the webhook sends job messages; names another job
  e.queued = () => ({ id: 1, status: 'queued', labels: [LABEL], created_at: new Date(t.now).toISOString() });
  e.lists = () => calls.filter(c => c.path.includes('/actions/runs?')).length;
  e.movedAt = () => calls.find(c => c.path.endsWith('/rerun'))?.at;
  e.start();
  return e;
}

test('a live, idle repository is read once per backup time, and its variable every 5 minutes', async () => {
  const e = live();
  e.prime();
  await e.run(HOUR);
  assert.equal(e.lists(), 6);
  assert.equal(e.calls.filter(c => c.path.includes('/variables')).length, 12);
  assert.ok(e.t.now - Number(e.kv.get('runner-read:o/a')) <= 5 * MIN + 30_000);
});

test('a queued job a message told of is read at its limit and moved', async () => {
  const e = live();
  e.prime();
  await e.run(2 * MIN);
  const at = e.t.now;
  e.queue.jobs = [e.queued()];
  e.send('workflow_run', 'requested');
  e.job('queued');
  await e.run(3 * MIN);
  assert.equal(e.lists(), 1, 'no read while it may still find a runner');
  await e.run(MIN);
  assert.ok(e.movedAt() - at > 3 * MIN && e.movedAt() - at <= 4 * MIN);
});

test('a job that starts in time, and a job for another runner, cost no read', async () => {
  const e = live();
  e.prime();
  await e.run(MIN);
  e.job('queued');
  await e.run(MIN);
  e.job('in_progress');
  e.job('queued', ['ubuntu-latest']);
  await e.run(8 * MIN);
  assert.equal(e.lists(), 1);
});

test('a lost job message: the run message gets the job moved in time', async () => {
  const e = live();
  e.prime();
  await e.run(2 * MIN);
  const at = e.t.now;
  e.queue.jobs = [e.queued()];
  e.send('workflow_run', 'requested');
  await e.run(5 * MIN);
  assert.ok(e.movedAt() - at <= 4 * MIN);
  assert.equal(e.lost(), 0, 'the run message told of it');
});

test('every message of a job lost: the backup read moves it, and the next job is moved in time', async () => {
  const e = live();
  e.prime();
  await e.run(2 * MIN);
  const at = e.t.now;
  e.queue.jobs = [e.queued()];
  await e.run(14 * MIN);
  assert.ok(e.movedAt() - at <= 13 * MIN);
  assert.equal(e.lost(), 1);
  assert.equal(e.health.live('o/a'), false);
  const next = e.t.now, before = e.calls.length;
  e.queue.jobs = [{ ...e.queued(), id: 2 }]; // a second job, none of whose messages arrive either
  await e.run(5 * MIN);
  assert.ok(e.calls.slice(before).find(c => c.path.endsWith('/rerun')).at - next <= 4 * MIN);
});

test('after a restart the first pass reads, and a job seen waiting is moved at its limit', async () => {
  const e = live();
  e.prime();
  await e.run(MIN);
  const at = e.t.now;
  e.queue.jobs = [e.queued()];
  e.job('queued');
  e.t.now += MIN;
  e.start(); // what the messages told is gone with the process
  await e.run(4 * MIN);
  assert.ok(e.movedAt() - at > 3 * MIN && e.movedAt() - at <= 4 * MIN);
  assert.equal(e.lost(), 0, 'queued before this start: its message is not expected again');
});

test('a job whose message is still on the way raises no alarm', async () => {
  const e = live();
  e.prime();
  await e.run(10 * MIN); // the next pass is the backup read
  e.queue.jobs = [e.queued()];
  await e.run(30_000);
  assert.equal(e.lists(), 2, 'the backup read found it');
  e.job('queued');
  await e.run(5 * MIN);
  assert.equal(e.lost(), 0);
});

test('a job queued before the first message raises no alarm', async () => {
  const e = live();
  e.queue.jobs = [e.queued()];
  e.t.now += 2 * MIN;
  e.prime();
  await e.run(5 * MIN);
  assert.ok(e.movedAt());
  assert.equal(e.lost(), 0);
});

test('a repository that is not live, or whose webhook sends no job message, is read at each pass', async () => {
  const quiet = live();
  await quiet.run(HOUR);
  assert.equal(quiet.lists(), 120);
  const old = live();
  old.send('workflow_run', 'completed'); // a webhook made before job messages were asked for
  await old.run(HOUR);
  assert.equal(old.lists(), 120);
});
