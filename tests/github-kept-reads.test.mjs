// The reads that cost less: a pull request in one GraphQL call and main in one GraphQL query with the lent token, REST when that budget
// is spent, and a seldom-changing REST read asked again with its ETag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github, rateGuard, lender } from '../adapters/github.mjs';
import { isKept, readAnswer } from '../src/kept-reads.mjs';

const limits = JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
const lease = () => JSON.stringify({ secret: 'ghs_lent', lease: 'L1', lease_ends_at: new Date(Date.now() + 3_600_000).toISOString() });
// answer(args): what GitHub says to a call with the lent token. Each call is kept as `<token>: gh <args>`.
function world(answer, more = {}) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    if (cmd === 'pool') return args[0] === 'lend' ? lease() : '';
    if (args.includes('rate_limit')) return limits;
    calls.push(`${opts?.env?.GH_TOKEN ?? 'login'}: ${cmd} ${args.join(' ')}`);
    const a = await answer(args);
    return typeof a === 'string' ? a : JSON.stringify(a);
  };
  const readToken = lender({ lend: ['pool', 'lend', 'reads'], report: ['pool', 'report'], run });
  return { calls, g: github({ repo: 'o/r', run, guard: rateGuard(), requiredCheck: 'gate', readToken, ...more }) };
}
const spent = () => { throw new Error('gh exited 1: GraphQL: API rate limit already exceeded for user'); };
// The error of `gh api -i`, as adapters/exec.mjs makes it: the headers are in its message and its output.
const fault = (status, err, body = '') => {
  const out = `HTTP/2.0 ${status}\nAccess-Control-Expose-Headers: ETag, Retry-After, X-RateLimit-Limit\r\nX-Ratelimit-Remaining: 6378\r\n\r\n${body}`;
  return Object.assign(new Error(`gh exited 1: ${out}\n${err}`), { out, err: `${err}\n` });
};
const commit = (oid, ...suites) => ({ oid, checkSuites: { pageInfo: { hasNextPage: false }, nodes: suites.map(nodes => ({ c0: { pageInfo: { hasNextPage: false }, nodes } })) } });
const history = nodes => ({ data: { repository: { ref: { target: { history: { nodes } } } } } });
const run = (databaseId, status, conclusion) => ({ databaseId, status, conclusion, permalink: `https://x/${databaseId}`, detailsUrl: `https://x/actions/runs/${databaseId}/job/1` });

test('a pull request look is one GraphQL call with the lent token', async () => {
  const { g, calls } = world(args => Object.fromEntries(args[4].split(',').map(f => [f, { state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', changedFiles: 2,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] }[f] ?? null])));
  const p = await g.pr(7);
  assert.deepEqual([p.state, p.head, p.checks.failing, p.checks.pending], ['open', 'abc', [], []]);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^ghs_lent: gh pr view 7 --json /);
});

test('main is read in one GraphQL query: a running or cancelled commit is passed over, the newest finished run decides', async () => {
  const { g, calls } = world(() => history([commit('m3', [run(9, 'IN_PROGRESS', null)]), commit('m2', [run(8, 'COMPLETED', 'CANCELLED')], []), commit('m1', [run(5, 'COMPLETED', 'SUCCESS')], [run(6, 'COMPLETED', 'FAILURE')])]), { base: 'main' });
  assert.deepEqual(await g.mainRun(), { sha: 'm1', base: 'main', tip: 'm3', conclusion: 'failure', name: 'gate', run: '6', id: 6, url: 'https://x/6' });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^ghs_lent: gh api graphql /);
});

test('main is read over REST, with the same answer, when GraphQL is spent, has more pages or gives no history', async () => {
  const more = commit('m1', [run(5, 'COMPLETED', 'SUCCESS')]);
  more.checkSuites.pageInfo.hasNextPage = true;
  for (const graph of [spent, () => history([more]), () => ({ data: { repository: { ref: null } } }), () => 'not json']) {
    const { g, calls } = world(args => args[1] === 'graphql' ? graph() : /commits\?sha=/.test(args[1]) ? [{ sha: 'm1' }]
      : { check_runs: [{ id: 6, status: 'completed', conclusion: 'failure', html_url: 'https://x/6', details_url: 'https://x/actions/runs/6/job/1' }] }, { base: 'main' });
    assert.deepEqual(await g.mainRun(), { sha: 'm1', base: 'main', tip: 'm1', conclusion: 'failure', name: 'gate', run: '6', id: 6, url: 'https://x/6' });
    assert.equal(calls.filter(c => c.includes('repos/o/r/commits')).length, 2);
  }
});

test('a seldom-changing read is asked again with its ETag: a 304 gives the kept answer, a change gives the new one, in any process', async t => {
  const keepDir = join(mkdtempSync(join(tmpdir(), 'of-kept-')), 'reads');
  t.after(() => rmSync(join(keepDir, '..'), { recursive: true, force: true }));
  let etag = 'W/"1"', isPrivate = true;
  const answer = args => {
    if (args.includes(`If-None-Match: ${etag}`)) throw fault('304 Not Modified', 'gh: HTTP 304');
    return `HTTP/2.0 200 OK\r\nEtag: ${etag}\r\nX: y\r\n\r\n${JSON.stringify({ private: isPrivate })}`;
  };
  const read = async () => { const w = world(answer, { keepDir }); return [await w.g.visibility(), w.calls]; }; // a new adapter each time, as each process has
  assert.equal((await read())[0], 'private');
  const [again, calls] = await read();
  assert.equal(again, 'private');
  assert.deepEqual(calls, ['ghs_lent: gh api -i repos/o/r -H If-None-Match: W/"1"']);
  etag = 'W/"2"'; isPrivate = false;
  assert.equal((await read())[0], 'public', 'a changed answer is never hidden by the kept one');
  assert.equal(readdirSync(keepDir).length, 1);
  assert.equal(statSync(join(keepDir, readdirSync(keepDir)[0])).mode & 0o777, 0o600);
});

test('a fault other than 304 is the caller\'s, also with an answer kept', async t => {
  const keepDir = mkdtempSync(join(tmpdir(), 'of-kept-'));
  t.after(() => rmSync(keepDir, { recursive: true, force: true }));
  await world(() => 'HTTP/2.0 200 OK\r\nEtag: "a"\r\n\r\n{"private":true}', { keepDir }).g.visibility();
  assert.equal(await world(() => { throw new Error('gh exited 1: HTTP 500'); }, { keepDir }).g.visibility(), null);
});

test('a 404 of a kept read stays a 404: its headers never read as a spent limit', async t => {
  const keepDir = mkdtempSync(join(tmpdir(), 'of-kept-'));
  t.after(() => rmSync(keepDir, { recursive: true, force: true }));
  const { g, calls } = world(args => { if (args[2]?.endsWith('/protection/required_status_checks')) throw fault('404 Not Found', 'gh: Branch not protected (HTTP 404)', '{"message":"Branch not protected"}'); return 'HTTP/2.0 200 OK\r\nEtag: "a"\r\n\r\n[]'; }, { keepDir, requiredCheck: undefined, base: 'main' });
  assert.deepEqual(await g.requiredRead('main'), []);
  assert.deepEqual(calls.map(c => c.split(':')[0]), ['ghs_lent', 'ghs_lent', 'login'], 'the login is asked once, as for each 404 of the lent token, and no budget is marked spent');
  await assert.rejects(world(() => { throw fault('403 Forbidden', 'gh: API rate limit exceeded (HTTP 403)', '{"message":"API rate limit exceeded"}'); }, { keepDir }).g.archived(), /rate limit/i);
});

test('only paths with a fixed name are kept', () => {
  for (const p of ['repos/o/r', 'repos/o/r/rules/branches/main', 'repos/o/r/commits/main/check-runs?per_page=100', 'repos/o/r/tags?per_page=50']) assert.ok(isKept(p), p);
  for (const p of ['repos/{owner}/{repo}', 'repos/o/r/pulls/7', `repos/o/r/commits/${'a'.repeat(40)}/check-runs?per_page=100`, 'repos/o/r/actions/runs/5/jobs', 'user']) assert.ok(!isKept(p), p);
  assert.deepEqual(readAnswer('HTTP/2.0 200 OK\r\nEtag: "x"\r\n\r\n{}\r\n\r\n'), { status: 200, etag: '"x"', body: '{}\r\n\r\n' });
});
