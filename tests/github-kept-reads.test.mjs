// The reads that cost less: a pull request and main over REST with the lent token, and a REST read asked again with its ETag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github, lender, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { readAnswer } from '../src/kept-reads.mjs';

useKernel(createKernel);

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
  return { calls, g: github({ repo: 'o/r', run, requiredCheck: 'gate', readToken, ...more }) };
}
// The error of `gh api -i`, as adapters/exec.mjs makes it: the headers are in its message and its output.
const fault = (status, err, body = '') => {
  const out = `HTTP/2.0 ${status}\nAccess-Control-Expose-Headers: ETag, Retry-After, X-RateLimit-Limit\r\nX-Ratelimit-Remaining: 6378\r\n\r\n${body}`;
  return Object.assign(new Error(`gh exited 1: ${out}\n${err}`), { out, err: `${err}\n` });
};
const pull = { state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', head: { ref: 'b', sha: 'abc', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } };
const check = (id, status, conclusion) => ({ id, name: 'gate', status, conclusion, html_url: `https://x/${id}`, details_url: `https://x/actions/runs/${id}/job/1` });

test('a pull request look is REST reads only, each once, with the lent token; the rules of its base are read once a day', async () => {
  const { g, calls } = world(args => (/pulls\/7$/.test(args[2]) ? pull : /check-runs/.test(args[2]) ? { check_runs: [check(1, 'completed', 'success')] }
    : /rules\/branches/.test(args[2]) ? [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }] : { statuses: [] }));
  const look = ['ghs_lent: gh api -i repos/o/r/pulls/7', 'ghs_lent: gh api -i repos/o/r/commits/abc/check-runs?per_page=100', 'ghs_lent: gh api -i repos/o/r/commits/abc/status?per_page=100'];
  const p = await g.pr(7);
  assert.deepEqual([p.state, p.head, p.checks.failing, p.checks.pending], ['open', 'abc', [], []]);
  assert.deepEqual(calls, [...look, 'ghs_lent: gh api -i repos/o/r/rules/branches/main']);
  calls.length = 0;
  await g.pr(7);
  assert.ok(!calls.some(c => /rules|protection/.test(c)), calls.join('\n'));
});

test('main is read over REST: a running or cancelled commit is passed over, the newest finished run decides', async () => {
  const runs = { m3: [check(9, 'in_progress', null)], m2: [check(8, 'completed', 'cancelled')], m1: [check(5, 'completed', 'success'), check(6, 'completed', 'failure')] };
  const { g, calls } = world(args => (/commits\?sha=/.test(args[2]) ? [{ sha: 'm3' }, { sha: 'm2' }, { sha: 'm1' }] : { check_runs: runs[/commits\/(\w+)\//.exec(args[2])[1]] }), { base: 'main' });
  assert.deepEqual(await g.mainRun(), { sha: 'm1', base: 'main', tip: 'm3', conclusion: 'failure', name: 'gate', run: '6', id: 6, url: 'https://x/6' });
  assert.ok(calls.every(c => c.startsWith('ghs_lent: gh api -i ')), calls.join('\n'));
});

test('main: a failed gate of a workflow run that was cancelled as a whole is no result, the older commit decides', async () => {
  const runs = { m2: [check(8, 'completed', 'failure')], m1: [check(5, 'completed', 'success'), { id: 6, name: 'test (ubuntu-latest)', status: 'completed', conclusion: 'success' }] }; // a gate passes only with its tests run
  const { g } = world(args => (/actions\/runs\/8$/.test(args[2]) ? { conclusion: 'cancelled' } : /commits\?sha=/.test(args[2]) ? [{ sha: 'm2' }, { sha: 'm1' }] : { check_runs: runs[/commits\/(\w+)\//.exec(args[2])[1]].filter(r => !/check_name=gate/.test(args[2]) || r.name === 'gate') }), { base: 'main' });
  assert.deepEqual(await g.mainRun(), { sha: 'm1', base: 'main', tip: 'm2', conclusion: 'success', name: null, run: '5', id: 5, url: 'https://x/5' });
});

test('main: a failed gate of a run that did not end cancelled still decides', async () => {
  const runs = { m2: [check(8, 'completed', 'failure')], m1: [check(5, 'completed', 'success')] };
  const { g } = world(args => (/actions\/runs\/8$/.test(args[2]) ? { conclusion: 'failure' } : /commits\?sha=/.test(args[2]) ? [{ sha: 'm2' }, { sha: 'm1' }] : { check_runs: runs[/commits\/(\w+)\//.exec(args[2])[1]] }), { base: 'main' });
  assert.equal((await g.mainRun()).conclusion, 'failure');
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

test('the answer of gh api -i is read as its status, ETag and body', () => {
  assert.deepEqual(readAnswer('HTTP/2.0 200 OK\r\nEtag: "x"\r\n\r\n{}\r\n\r\n'), { status: 200, etag: '"x"', body: '{}\r\n\r\n' });
});

test('a merged pull request is not asked for again, an open one still is', async t => {
  const keepDir = mkdtempSync(join(tmpdir(), 'of-kept-'));
  t.after(() => rmSync(keepDir, { recursive: true, force: true }));
  const merged = { ...pull, state: 'closed', merged: true, merged_at: '2026-12-26T10:00:00Z' };
  const answer = args => `HTTP/2.0 200 OK\r\nEtag: "e"\r\n\r\n${JSON.stringify(/pulls\/8$/.test(args[2]) ? merged : /pulls\/7$/.test(args[2]) ? pull : /check-runs/.test(args[2]) ? { check_runs: [] } : { statuses: [] })}`;
  const asked = [];
  for (const n of [8, 7, 8, 7]) { const w = world(answer, { keepDir }); await w.g.pr(n); asked.push(...w.calls.filter(c => /pulls\/\d+( |$)/.test(c)).map(c => /pulls\/(\d+)/.exec(c)[1])); }
  assert.deepEqual(asked, ['8', '7', '7'], 'pull 8 is asked once; pull 7, still open, is asked each time');
});
