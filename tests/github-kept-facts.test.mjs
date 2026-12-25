// What the engine keeps so that GitHub does not charge it for the same answer again (src/kept-facts.mjs, src/kept-reads.mjs isShared), and
// what it never takes from there: the newest commit, a check that failed, and every read a merge is decided by.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { keptFacts, FACT_DAY } from '../src/kept-facts.mjs';
import { githubPoll, QUIET_MS, RECENT_MS } from '../src/github-poll.mjs';
import { runnerFallback } from '../src/runner-fallback.mjs';
import { lookMain, noteMain } from '../src/main-red.mjs';
import { readersOf } from '../src/moot.mjs';

const HOUR = 3_600_000, MIN = 60_000;
const sha = n => String(n).repeat(40), iso = at => new Date(at).toISOString();
const missing = () => Object.assign(new Error('gh exited 1: gh: Not Found (HTTP 404)'), { status: 404 });
// A kernel that answers each path from `routes` (a prefix, longest first) and keeps what was asked.
function answers(routes) {
  const asked = [];
  const find = path => { const k = Object.keys(routes).sort((a, b) => b.length - a.length).find(x => path.startsWith(x)); if (!k) throw missing(); const v = typeof routes[k] === 'function' ? routes[k](path) : routes[k]; if (v instanceof Error) throw v; return v; };
  return { asked, routes, gh: async args => { const path = args.find(a => a.startsWith('repos/')); asked.push(path); return JSON.stringify(find(path)); }, get: async path => { asked.push(path); return { status: 200, body: find(path) }; } };
}
const check = (id, conclusion, status = 'completed') => ({ check_runs: [{ id, name: 'gate', status, conclusion, details_url: `https://example.invalid/runs/${id}` }] });
const commit = (n, ageMs) => ({ sha: sha(n), commit: { message: 'x', committer: { date: iso(Date.now() - ageMs) } } });

// A kernel on a pool that lends another token at each call; `tagOf(path, token)` is GitHub's ETag.
function twoSigns(tagOf, body = '{"a":1}') {
  const sent = [];
  let n = 0;
  const run = async (_cmd, args, opts) => {
    const token = opts.env.GH_TOKEN, etag = /^If-None-Match: (.*)$/.exec(args[args.indexOf('-H') + 1] ?? '')?.[1] ?? null, tag = tagOf(args.find(a => a.startsWith('repos/')), token);
    sent.push({ token, etag });
    const code = etag === tag ? 304 : 200, out = `HTTP/2.0 ${code} X\nEtag: ${tag}\n\n${code === 200 ? body : ''}`;
    if (code === 304) throw Object.assign(new Error('gh exited 1: gh: HTTP 304'), { out, err: 'gh: HTTP 304' });
    return out;
  };
  const kernel = createKernel({ run, log: () => {}, lend: async () => { const token = `t${++n}`; return { token, run: (c, a, o) => run(c, a, { ...o, env: { GH_TOKEN: token } }) }; } });
  return { kernel, sent };
}

test('a file keeps its free answer when the sign-in changes; a list is asked in full, and never with the ETag of another sign-in', async () => {
  const file = twoSigns(() => '"of-the-content"');
  await file.kernel.get('repos/o/r/contents/.github/workflows/ci.yml');
  const again = await file.kernel.get('repos/o/r/contents/.github/workflows/ci.yml');
  assert.equal(again.status, 304);
  assert.deepEqual(again.body, { a: 1 });
  assert.equal(file.kernel.counts().notModified, 1);
  file.kernel.close();
  for (const path of ['repos/o/r/rules/branches/main', 'repos/o/r/readme', 'repos/o/r/pulls?state=open&per_page=100']) {
    const list = twoSigns((_, token) => `"${token}"`);
    await list.kernel.get(path); await list.kernel.get(path);
    assert.deepEqual(list.sent.map(x => x.etag), [null, null], path);
    list.kernel.close();
  }
});

test('a repository the pool sign-in may not read is remembered over a restart, not tried again on a timer', async () => {
  const db = open(':memory:'), sent = [];
  let t = 1_000_000_000;
  const run = async (_cmd, _args, opts) => { const who = opts.env.GH_TOKEN ?? 'login'; sent.push(who); if (who !== 'login') throw Object.assign(new Error('gh exited 1: gh: Resource not accessible by integration (HTTP 403)'), { status: 403 }); return 'HTTP/2.0 200 X\n\n{}'; };
  const start = () => createKernel({ run, db, now: () => t, log: () => {}, lend: async () => ({ token: 't', run: (c, a, o) => run(c, a, { ...o, env: { GH_TOKEN: 't' } }) }) });
  const path = 'repos/o/r/actions/variables?per_page=30';
  const a = start(); await a.get(path); a.close();
  const b = start(); await b.get(path); b.close();
  assert.deepEqual(sent, ['t', 'login', 'login']);
  t += HOUR + 1;
  const c = start(); await c.get(path); c.close();
  assert.deepEqual(sent.slice(3), ['login'], 'a refused sign-in is not tried again on a timer');
});

test('a passed check of an older commit is kept over a restart; the newest commit, a failed check and the reads of a merge are not', async () => {
  const db = open(':memory:');
  const k = answers({
    'repos/o/r/rules/branches/main': [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }],
    'repos/o/r/commits?sha=main': () => [commit(1, 0), commit(2, 2 * HOUR), commit(3, 3 * HOUR)],
    [`repos/o/r/commits/${sha(1)}/check-runs`]: check(9, null, 'in_progress'),
    [`repos/o/r/commits/${sha(2)}/check-runs`]: { check_runs: [] }, // no check ever ran on it
    [`repos/o/r/commits/${sha(3)}/check-runs`]: check(3, 'success'),
  });
  const hub = () => github({ repo: 'o/r', base: 'main', kernel: k, facts: keptFacts(db) }); // each one a new adapter: nothing in memory
  const read = async (h, o) => { k.asked.length = 0; const res = await h.mainRun(o); return { res, asked: k.asked.filter(p => p.includes('/check-runs')).map(p => p.split('/')[4][0]).join('') }; };
  assert.equal((await read(hub())).asked, '123');
  const second = await read(hub());
  assert.equal(second.asked, '1', 'only the newest commit is asked again');
  assert.equal(second.res.sha, sha(3));
  assert.equal(second.res.conclusion, 'success');
  assert.equal(second.res.id, 3);
  assert.equal(k.asked.some(p => p.includes('/rules/')), false, 'and the rules are kept');
  assert.equal((await read(hub(), { live: sha(3) })).asked, '13', 'the commit an event names is read');

  // The older commit fails: it is read each time, so a rerun that passes is seen.
  k.routes[`repos/o/r/commits/${sha(3)}/check-runs`] = check(4, 'failure');
  assert.equal((await read(hub(), { live: sha(3) })).res.conclusion, 'failure');
  assert.equal((await read(hub())).asked, '13', 'a failed check is never kept');
  k.routes[`repos/o/r/commits/${sha(3)}/check-runs`] = check(5, 'success');
  assert.equal((await read(hub())).res.conclusion, 'success');
});

test('a rerun on the newest commit takes away what was kept of it', async () => {
  const db = open(':memory:'), list = [commit(1, 0)];
  const k = answers({ 'repos/o/r/commits?sha=main': () => list, [`repos/o/r/commits/${sha(1)}/check-runs`]: check(1, 'success') });
  const hub = () => github({ repo: 'o/r', base: 'main', requiredCheck: 'gate', kernel: k, facts: keptFacts(db) });
  assert.equal((await hub().mainRun()).conclusion, 'success');
  k.routes[`repos/o/r/commits/${sha(1)}/check-runs`] = check(2, null, 'in_progress');
  assert.equal(await hub().mainRun(), null);
  list.unshift(commit(2, 0));
  k.routes[`repos/o/r/commits/${sha(2)}/check-runs`] = check(3, null, 'in_progress');
  k.routes[`repos/o/r/commits/${sha(1)}/check-runs`] = check(2, 'failure');
  assert.equal((await hub().mainRun()).conclusion, 'failure', 'the old pass does not hide the failed rerun');
});

test('a merge is held by a main that turned red after a pass was kept, and it reads the rules itself', async () => {
  const db = open(':memory:'), head = sha(7);
  const k = answers({
    'repos/o/r': { default_branch: 'main', allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false },
    'repos/o/r/rules/branches/main': [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }],
    'repos/o/r/commits?sha=main': [commit(1, 0), commit(3, 3 * HOUR)],
    [`repos/o/r/commits/${sha(1)}/check-runs`]: check(9, null, 'in_progress'),
    [`repos/o/r/commits/${sha(3)}/check-runs`]: check(3, 'success'),
    'repos/o/r/pulls/5': { number: 5, state: 'open', title: 't', changed_files: 1, head: { sha: head, ref: 'of/x', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } },
    [`repos/o/r/commits/${head}/check-runs`]: check(20, 'success'),
    [`repos/o/r/commits/${head}/status`]: { statuses: [] },
  });
  const git = async (_cmd, args) => (args[0] === 'rev-parse' ? `${head}\n` : '');
  const hub = () => github({ repo: 'o/r', base: 'main', kernel: k, run: git, facts: keptFacts(db) });
  assert.equal((await hub().mainRun()).conclusion, 'success');
  k.routes[`repos/o/r/commits/${sha(3)}/check-runs`] = check(4, 'failure');
  k.asked.length = 0;
  await assert.rejects(hub().merge(5), e => e.mainRed === true);
  assert.ok(k.asked.some(p => p.includes('/rules/branches/main')), 'the rules are read right before the merge');
  k.routes['repos/o/r/rules/branches/main'] = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'new-check' }] } }];
  await assert.rejects(hub().merge(5), e => e.notGreen === true && /new-check/.test(e.message), 'a rule added since the kept one holds the merge');
});

test('a kept fact has an age, and with no database it lives as long as its reader', () => {
  let t = 5;
  const db = open(':memory:');
  for (const facts of [keptFacts(db, { now: () => t }), keptFacts(null, { now: () => t })]) {
    t = 5;
    facts.set('O/R', 'x', { a: 1 });
    assert.deepEqual(facts.get('o/r', 'x', FACT_DAY)?.value, { a: 1 });
    t += FACT_DAY;
    assert.equal(facts.get('o/r', 'x', FACT_DAY), null);
    assert.deepEqual(facts.get('o/r', 'x')?.value, { a: 1 }, 'the last answer, for a read that fails');
    facts.drop('o/r', 'x');
    assert.equal(facts.get('o/r', 'x'), null);
  }
});

test('the poll asks a quiet repository every 5 minutes, and one with a waiting run or a new event at every pass, also after a restart', async () => {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t });
  const line = repo => [`W-${repo}`, [{ line: 1, state: 'open', mark: { since: t }, proof: { trigger: { type: 'event', event: 'release-published' }, source: { repo } } }]];
  const lines = ['o/busy', 'o/quiet'].map(line), view = { ...db, proofLines: () => lines, ticket: id => (id.startsWith('W-') ? { id, intent: 'open' } : db.ticket(id)) };
  db.upsertTicket({ id: 'A-1', source: 's', job: 'build', intent: 'open', repo: 'busy' });
  view.runsIn = (...states) => (states.includes('waiting') ? [{ id: 'x', ticket: 'A-1' }] : []);
  const releases = [], k = answers({ 'repos/o/busy/releases': [], 'repos/o/quiet/releases': () => releases });
  const start = () => githubPoll(view, { repos: () => ({ busy: { github: 'o/busy' }, quiet: { github: 'o/quiet' } }), kernel: k, now: () => t });
  let poll = start();
  await poll.pass(); // the first read of each list counts as a change
  t += RECENT_MS;
  await poll.pass();
  let events = 0;
  const count = async (passes, again = false) => { k.asked.length = 0; for (let i = 0; i < passes; i++) { t += MIN / 2; if (again) poll = start(); events += await poll.pass(); } return ['busy', 'quiet'].map(r => k.asked.filter(p => p.includes(`/${r}/`)).length); };
  assert.deepEqual(await count(20), [20, 2]);
  assert.deepEqual(await count(20, true), [20, 2], 'a restart at every pass changes nothing');
  assert.equal(db.alarms().length, 0, 'a list not asked is no silence of GitHub');
  releases.push({ id: 1, tag_name: 'v1', published_at: iso(t) });
  await count(QUIET_MS / (MIN / 2));
  assert.equal(events, 1, 'the release is seen within the 5 minutes');
  assert.deepEqual(await count(4), [4, 4], 'a list that changed is asked at every pass again');
});

test('the poll keeps asking a quiet repository that gives no answer, and tells of the silence', async () => {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t });
  const view = { ...db, proofLines: () => [['W', [{ line: 1, state: 'open', mark: { since: t }, proof: { trigger: { type: 'event', event: 'release-published' }, source: { repo: 'o/q' } } }]]], ticket: () => ({ intent: 'open' }), runsIn: () => [] };
  const k = answers({ 'repos/o/q/releases': [] }), poll = githubPoll(view, { repos: () => ({ q: { github: 'o/q' } }), kernel: k, now: () => t });
  for (let i = 0; i <= (RECENT_MS + QUIET_MS) / (MIN / 2); i++) { await poll.pass(); t += MIN / 2; }
  k.routes['repos/o/q/releases'] = new Error('connection reset');
  let told = 0, first = null;
  for (let i = 0; i < 30; i++) {
    const was = k.asked.length;
    await poll.pass().catch(() => {}); t += MIN / 2;
    if (first === null && k.asked.length > was) { first = i; }
    else if (first !== null) assert.equal(k.asked.length, was + 1, 'a list with no answer is asked again at the next pass');
    told += db.alarmed('ghpoll:silent').count ? 1 : 0;
  }
  assert.ok(first < 10);
  assert.ok(told > 0);
});

test('a refused list beside a quiet repository that answers is no silence of GitHub', async () => {
  let t = 1_800_000_000_000, silent = 0;
  const db = open(':memory:', { now: () => t });
  const lines = ['o/gone', 'o/quiet'].map(repo => [`W-${repo}`, [{ line: 1, state: 'open', mark: { since: t }, proof: { trigger: { type: 'event', event: 'release-published' }, source: { repo } } }]]);
  const view = { ...db, proofLines: () => lines, ticket: () => ({ intent: 'open' }), runsIn: () => [] };
  const poll = githubPoll(view, { repos: () => ({ gone: { github: 'o/gone' }, quiet: { github: 'o/quiet' } }), kernel: answers({ 'repos/o/quiet/releases': [] }), now: () => t });
  for (let i = 0; i < 100; i++) { await poll.pass(); t += MIN / 2; silent += db.alarmed('ghpoll:silent').count; }
  assert.equal(silent, 0);
  assert.equal(db.alarms().length, 1, 'only the refusal has its alarm');
});

test('the runner watch reads the list of variables, and keeps the rights and the label over a restart until main moves', async () => {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t });
  const k = answers({ 'repos/o/a': { permissions: { push: true } }, 'repos/o/a/actions/variables?per_page=30': { total_count: 0, variables: [] },
    'repos/o/a/contents/.github/workflows': [{ name: 'ci.yml', path: '.github/workflows/ci.yml' }], 'repos/o/a/contents/.github/workflows/ci.yml': { content: '' } });
  const pass = async () => { k.asked.length = 0; await runnerFallback(db, { repos: () => ({ a: { github: 'o/a' } }), kernel: k, now: () => t }).pass(); return k.asked.map(p => p.replace('repos/o/a', '')); };
  assert.equal((await pass()).length, 4);
  assert.deepEqual(await pass(), ['/actions/variables?per_page=30'], 'a new start asks the variables only');
  noteMain(db, 'o/a', sha(1));
  assert.deepEqual(await pass(), ['/actions/variables?per_page=30', '/contents/.github/workflows', '/contents/.github/workflows/ci.yml'], 'main moved');
  t += FACT_DAY;
  assert.equal((await pass()).length, 4, 'and all of it after a day');
  // The variable set, and one that may be on a later page.
  k.routes['repos/o/a/actions/variables?per_page=30'] = { total_count: 31, variables: [{ name: 'OTHER' }] };
  k.routes['repos/o/a/actions/variables/CI_RUNNER'] = { name: 'CI_RUNNER' };
  k.routes['repos/o/a/actions/runs?status=queued'] = { workflow_runs: [] };
  assert.ok((await pass()).includes('/actions/runs?status=queued&per_page=50'));
});

test('a start looks at a main it has not seen for an hour, a red one, and one whose last look failed', async () => {
  let t = 1_800_000_000_000, reads = 0, fail = true;
  const db = open(':memory:', { now: () => t });
  const hub = { slug: 'o/r', requiredCheck: 'gate', mainRun: async () => { reads++; if (fail) throw new Error('down'); return { sha: 'c', tip: 'c', conclusion: 'success' }; } };
  const start = () => lookMain({ db, hub, first: true, now: () => t });
  await assert.rejects(start());
  fail = false;
  await start(); assert.equal(reads, 2, 'a look that failed is no look');
  t += 10 * MIN; await start(); assert.equal(reads, 2);
  db.kv('mainred:o/r', JSON.stringify({ red: true })); await start(); assert.equal(reads, 3);
  t += HOUR; await start(); assert.equal(reads, 4);
});

test('the hourly read of what GitHub shows has one address, and asks one list where nothing happened', async () => {
  const now = Date.now(), k = answers({
    'repos/o/r/issues?state=all&sort=updated': [{ number: 1, created_at: iso(now - 9 * HOUR), updated_at: iso(now - 5 * HOUR) }],
    'repos/o/r/issues?state=all&sort=created': [{ number: 1, created_at: iso(now - 9 * HOUR) }],
    'repos/o/r/issues/comments': [{ id: 3, created_at: iso(now - MIN), body: '<!-- outcome-factory:x -->' }, { id: 2, created_at: iso(now - 4 * HOUR), body: '' }],
    'repos/o/r/pulls': [], 'repos/o/r/releases': [],
  });
  const g = github({ repo: 'o/r', kernel: k });
  assert.deepEqual(await g.recentWrites(now - HOUR), []);
  assert.equal(k.asked.length, 2);
  k.routes['repos/o/r/issues?state=all&sort=updated'][0].updated_at = iso(now - MIN); // a comment moves its issue
  assert.deepEqual((await g.recentWrites(now - HOUR)).map(w => [w.type, w.id]), [['comment', 3]], 'cut to the time here');
  assert.equal(k.asked.some(p => /since=/.test(p)), false);
  // An empty list of issues says nothing of the pull requests (a repository may have its issues turned off).
  k.routes['repos/o/r/issues?state=all&sort=updated'] = [];
  k.routes['repos/o/r/pulls'] = [{ number: 2, created_at: iso(now - MIN), head: { ref: 'x' } }];
  assert.ok((await g.recentWrites(now - HOUR)).some(w => w.type === 'pr' && w.id === 2));
});

test('the hourly look at whether a pull request is still open reads the pull request only', async () => {
  const k = answers({ 'repos/o/r/pulls/5': { number: 5, state: 'closed', merged: true, head: { sha: sha(7) } } });
  const readers = readersOf({ db: { tickets: () => [] }, adapters: { github: github({ repo: 'o/r', kernel: k }) } });
  assert.equal(await readers.pr('o/r', 5), 'merged');
  assert.deepEqual(k.asked, ['repos/o/r/pulls/5']);
});
