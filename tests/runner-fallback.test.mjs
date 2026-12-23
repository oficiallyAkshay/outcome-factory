import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runnerFallback, LABEL } from '../src/runner-fallback.mjs';

const MIN = 60_000;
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
const make = (gh, extra = {}) => runnerFallback(db, { repos: () => ({ a: { github: 'o/a' }, b: { github: 'o/a' } }), fetch: gh.fetch, token: async () => 't', now: () => gh.t.now, ...extra });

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

test('with a pool, no read uses the login token, and the writes stay with the login', async () => {
  alarms.length = 0;
  const gh = etagGithub();
  gh.t.now = 12 * MIN;
  const fb = runnerFallback(db, { repos: gh.repos, fetch: gh.fetch, token: async () => 'login', lend: async () => ({ token: 'lent' }), now: () => gh.t.now });
  assert.equal(await fb.pass(), 1);
  const reads = gh.calls.filter(c => c.method === 'GET'), writes = gh.calls.filter(c => c.method !== 'GET');
  assert.ok(reads.length >= 3);
  assert.ok(reads.every(c => c.auth === 'Bearer lent'));
  assert.ok(writes.length >= 3 && writes.every(c => c.auth === 'Bearer login'));
});

test('with no lent token the reads go with the login', async () => {
  const gh = etagGithub({ stuckRun: false });
  await runnerFallback(db, { repos: gh.repos, fetch: gh.fetch, token: async () => 'login', lend: async () => null, now: () => gh.t.now }).pass();
  assert.ok(gh.calls.every(c => c.auth === 'Bearer login'));
});

test('an unchanged list is asked with its ETag, and a run queued past the limit is still moved', async () => {
  alarms.length = 0;
  const gh = etagGithub();
  const fb = runnerFallback(db, { repos: gh.repos, fetch: gh.fetch, token: async () => 't', now: () => gh.t.now, waitMs: 5 * MIN });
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
  const fb = runnerFallback(db, { repos: gh.repos, fetch: gh.fetch, token: async () => 't', now: () => gh.t.now, waitMs: 60 * MIN });
  await fb.pass(); await fb.pass();
  const listed = repo => gh.calls.filter(c => c.path.startsWith(`repos/${repo}/actions/runs?`)).length;
  assert.equal(listed('o/a'), 2);
  assert.equal(listed('o/b'), 0);
  assert.equal(listed('o/c'), 2);
  const checks = gh.calls.filter(c => c.path.startsWith('repos/o/b/')).length;
  gh.t.now += 61 * MIN; await fb.pass();
  assert.ok(gh.calls.filter(c => c.path.startsWith('repos/o/b/')).length > checks);
});

test('the pass stops while the token has fewer than 500 calls left', async () => {
  const gh = etagGithub({ repos: ['o/a', 'o/b'] });
  const low = async (...a) => { const r = await gh.fetch(...a); return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), 'x-ratelimit-remaining': '499', 'x-ratelimit-reset': String(Math.floor(gh.t.now / 1000) + 600) } }); };
  const fb = runnerFallback(db, { repos: gh.repos, fetch: low, token: async () => 't', now: () => gh.t.now });
  await fb.pass();
  const after = gh.calls.length;
  await fb.pass();
  assert.equal(gh.calls.length, after);
  assert.ok(!gh.calls.some(c => c.path.startsWith('repos/o/b/')));
});
