// The GitHub hourly budgets: REST and GraphQL are two, and the engine spends as little of the REST one as it can.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { github, RateLimited, visibilities, budgetOf, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';
import { publicWords } from '../src/engine.mjs';
import { open } from '../src/db.mjs';

useKernel(createKernel);

const limits = (core, graphql) => JSON.stringify({ resources: { core: { remaining: core, reset: 9e9 }, graphql: { remaining: graphql, reset: 9e9 } } });
const wordsFile = () => { const f = join(mkdtempSync(join(tmpdir(), 'of-budget-')), 'words.txt'); writeFileSync(f, 'openthing\nhidden-one\n'); return f; };

test('the visibility of every repository is read in one GraphQL call, with no REST call', async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args.includes('rate_limit')) return limits(5000, 5000);
    return JSON.stringify({ data: { r0: { isPrivate: false }, r1: { isPrivate: true }, r2: { isPrivate: false } } });
  };
  const seen = await visibilities(['o/open', 'o/shut', 'o/other'], { run });
  assert.deepEqual([...seen], [['o/open', 'public'], ['o/shut', 'private'], ['o/other', 'public']]);
  const asked = calls.filter(c => !c.includes('rate_limit'));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^gh api graphql -f query=query\{r0:repository\(owner:"o",name:"open"\)\{isPrivate\}/);
});

test('a repository GitHub does not find has no visibility, and the others keep theirs', async () => {
  // gh exits 1 on a partial answer and still prints it.
  const run = async (cmd, args) => {
    if (args.includes('rate_limit')) return limits(5000, 5000);
    throw Object.assign(new Error('gh exited 1: GraphQL: Could not resolve to a Repository'), { out: JSON.stringify({ data: { r0: { isPrivate: false }, r1: null }, errors: [{ type: 'NOT_FOUND' }] }) });
  };
  const seen = await visibilities(['o/open', 'o/gone'], { run });
  assert.deepEqual([...seen], [['o/open', 'public'], ['o/gone', null]]);
});

test('the public names are read in one batch call and no repository is asked by itself', async () => {
  let batches = 0, singles = 0;
  const hub = (slug, v) => ({ slug, visibility: async () => { singles++; return v; } });
  const hubs = [hub('o/OpenThing', 'public'), hub('o/hidden-one', 'private')];
  const batch = async slugs => { batches++; return new Map(slugs.map(s => [s, s === 'o/OpenThing' ? 'public' : 'private'])); };
  const listed = publicWords({ wordsFile: wordsFile() }, () => hubs, { batch });
  assert.deepEqual((await listed()).map(w => w.source), ['hidden-one']);
  await listed();
  assert.deepEqual([batches, singles], [1, 0]);
});

test('a second process reads the public names from the database and asks GitHub nothing', async () => {
  const db = open(':memory:');
  const store = { get: () => db.kv('github:public-names'), set: v => db.kv('github:public-names', v) };
  let asked = 0;
  const hubs = [{ slug: 'o/OpenThing', visibility: async () => 'public' }, { slug: 'o/hidden-one', visibility: async () => 'private' }];
  const batch = async slugs => { asked++; return new Map(slugs.map(s => [s, s === 'o/OpenThing' ? 'public' : 'private'])); };
  const screen = { wordsFile: wordsFile() };
  const first = publicWords(screen, () => hubs, { batch, store }), second = publicWords(screen, () => hubs, { batch, store });
  assert.deepEqual((await first()).map(w => w.source), ['hidden-one']);
  assert.deepEqual((await second()).map(w => w.source), ['hidden-one']);
  assert.equal(asked, 1);
  // Another list of repositories is another answer: the kept one is not used for it.
  const third = publicWords(screen, () => hubs.slice(1), { batch, store });
  assert.deepEqual((await third()).map(w => w.source), ['openthing', 'hidden-one']);
  assert.equal(asked, 2);
});

test('a batch read that fails asks each repository by itself, as before', async () => {
  let singles = 0;
  const hubs = [{ slug: 'o/OpenThing', visibility: async () => { singles++; return 'public'; } }];
  const listed = publicWords({ wordsFile: wordsFile() }, () => hubs, { batch: async () => { throw new Error('GraphQL is down'); } });
  assert.deepEqual((await listed()).map(w => w.source), ['hidden-one']);
  assert.equal(singles, 1);
});

test('with the login\'s REST budget spent, a pull request read waits for the reset: it is read over REST only', async () => {
  const run = async (cmd, args) => { if (args[0] === 'pr') return ''; throw new Error('gh exited 1: API rate limit exceeded'); };
  const g = github({ repo: 'o/r', run });
  await assert.rejects(g.pr(7), e => e.github && e.retryAt > Date.now());
  await assert.rejects(g.pr(7), e => e instanceof RateLimited);
});

test('a rate limit answer to a GraphQL call holds only GraphQL calls', async () => {
  const run = async (cmd, args) => {
    if (args.includes('rate_limit')) return limits(5000, 5000);
    if (args[0] === 'pr') throw new Error('gh exited 1: GraphQL: API rate limit exceeded');
    return JSON.stringify({ private: true });
  };
  const g = github({ repo: 'o/r', run });
  await assert.rejects(g.closePr(7, 'x'));
  await assert.rejects(g.closePr(7, 'x'), e => e instanceof RateLimited);
  assert.equal(await g.visibility(), 'private');
});

test('each gh call names the budget it spends', () => {
  assert.equal(budgetOf(['pr', 'view', '7']), 'graphql');
  assert.equal(budgetOf(['api', 'graphql', '-f', 'query=x']), 'graphql');
  assert.equal(budgetOf(['api', 'repos/o/r']), 'core');
  assert.equal(budgetOf(['run', 'view', '1']), 'core');
});

// A pool's lent token: the REST reads go with it, and the login keeps everything else.
const lease = (secret = 'ghs_lent') => JSON.stringify({ app: 'reads', secret, lease: 'L1', lease_ends_at: new Date(Date.now() + 3_600_000).toISOString() });
function world({ lendFails = false, noRoom = false, lentAnswer } = {}) {
  const calls = [];
  const standIn = async (cmd, args, opts) => {
    const token = opts?.env?.GH_TOKEN ?? 'login';
    calls.push(`${token}: ${cmd} ${args.join(' ')}`);
    if (cmd === 'pool') { if (args[0] === 'lend' && lendFails) throw Object.assign(new Error('no app can lend'), { code: 1 }); return args[0] !== 'lend' ? '' : noRoom ? JSON.stringify({ reset_at: new Date(Date.now() + 600_000).toISOString() }) : lease(); }
    if (args.includes('rate_limit')) return limits(5000, 5000);
    if (token !== 'login' && lentAnswer) return lentAnswer(args);
    if (args[0] === 'pr') return JSON.stringify({ state: 'OPEN', statusCheckRollup: [], headRefName: 'b', headRefOid: 'abc' });
    if (/\/pulls\/7$/.test(args[1])) return JSON.stringify({ merged: true });
    return JSON.stringify({ private: true, allow_squash_merge: true });
  };
  const { lender } = world.mod;
  const run = viaPrView(standIn);
  const lend = lender({ lend: ['pool', 'lend', 'github-reads'], report: ['pool', 'report'], run });
  return { calls, run, g: github({ repo: 'o/r', run, readToken: lend }) };
}
world.mod = await import('../adapters/github.mjs');
const asked = (calls, part) => calls.filter(c => c.includes(part)).map(c => c.split(':')[0]);

test('a REST read goes with the token the pool lends, and the pool is asked once for many reads', async () => {
  const { g, calls } = world();
  assert.equal(await g.visibility(), 'private');
  assert.equal(await g.merged('o/r#7'), true);
  assert.deepEqual(asked(calls, 'gh api repos/o/r'), ['ghs_lent', 'ghs_lent']);
  assert.equal(calls.filter(c => c.includes('pool lend')).length, 1);
});

test('a write, a pull request call and the merge methods stay with the login when a token is lent', async () => {
  const { g, calls } = world();
  await g.status({ commit: 'abc', context: 'screen', state: 'success' });
  await g.deleteBranch('b');
  await g.updateBranch(7);
  await g.merge(7, { auto: true }).catch(() => {});
  assert.deepEqual(asked(calls, 'statuses/abc'), ['login']);
  assert.deepEqual(asked(calls, '-X DELETE'), ['login']);
  assert.deepEqual(asked(calls, '-X PUT'), ['login']);
  assert.deepEqual(asked(calls, 'gh pr update-branch'), []);
  assert.ok(calls.some(c => c === 'login: gh api repos/o/r'), 'the merge methods were read with the login');
});

test('a read the lent token is refused goes to the login, and the answer is the login\'s', async () => {
  const { g, calls } = world({ lentAnswer: () => { throw new Error('gh exited 1: gh: Not Found (HTTP 404)'); } });
  assert.equal(await g.visibility(), 'private');
  assert.deepEqual(asked(calls, 'gh api repos/o/r'), ['ghs_lent', 'login']);
});

test('a lent token that GitHub says is spent is told to the pool, and the read waits: it never goes to the login', async () => {
  const { g, calls } = world({ lentAnswer: () => { throw new Error('gh exited 1: API rate limit exceeded for installation'); } });
  await assert.rejects(g.merged('o/r#7'), e => e instanceof RateLimited && e.retryAt > Date.now());
  assert.ok(calls.some(c => /^login: pool report L1 --remaining 0 --reset-at /.test(c)), calls.join('\n'));
  assert.ok(!asked(calls, 'gh api repos/o/r').includes('login'));
});

test('the pool is told the budget the lent token has left, as the answer\'s headers say', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const { g, calls } = world({ lentAnswer: () => `HTTP/2.0 200 OK\nX-Ratelimit-Remaining: 4321\nX-Ratelimit-Reset: ${reset}\n\n{"private":true}` });
  await g.visibility();
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => /^login: pool report L1 --remaining 4321 --reset-at /.test(c)), calls.join('\n'));
});

test('a pool command that fails makes a read wait with an error that names it, with no call of the login', async () => {
  const { g, calls } = world({ lendFails: true });
  const failed = e => e.kind === 'transient' && e.github && e.retryAt > Date.now() && /pool lend github-reads/.test(e.message);
  await assert.rejects(g.merged('o/r#7'), failed);
  await assert.rejects(g.merged('o/r#7'), failed);
  assert.deepEqual(asked(calls, 'gh api repos/o/r'), []);
  assert.equal(calls.filter(c => c.includes('pool lend')).length, 1);
});

test('a pool with no room makes a read wait, with no call of the login, and is not asked again at once', async () => {
  const { g, calls } = world({ noRoom: true });
  await assert.rejects(g.merged('o/r#7'), e => e instanceof RateLimited);
  await assert.rejects(g.merged('o/r#7'), e => e instanceof RateLimited);
  assert.deepEqual(asked(calls, 'gh api repos/o/r'), []);
  assert.equal(calls.filter(c => c.includes('pool lend')).length, 1);
});

test('the poll reads with the token the pool lends, and waits when the pool lends none', async () => {
  const { githubPoll } = await import('../src/github-poll.mjs');
  const { kernelOn } = await import('./fake-gh.mjs');
  const { scratch } = await import('../src/proof-scenarios.mjs');
  const on = (event, repo) => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'event', event },
    source: { type: 'judged-text', text: `https://github.com/${repo}`, question: 'How many releases are published?', evidence: [{ type: 'board-query', query: 'reads', select: 'count:' }] }, readOn: 'anywhere' });
  const w = scratch({ lines: ['A releases [a]'], proofs: { 1: on('release-published', 'o/a') }, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });
  await w.pass();
  const seen = [];
  const fetch = async (url, { headers }) => { seen.push(headers.authorization); return new Response('[]', { headers: { etag: '"e"', 'x-ratelimit-remaining': '4000' } }); };
  let lent = { token: 'ghs_lent' };
  const p = githubPoll(w.db, { kernel: kernelOn(fetch, { lend: async () => lent }) });
  await p.pass();
  lent = null;
  await p.pass();
  assert.deepEqual(seen, ['Bearer ghs_lent'], 'a read never goes to the login because no app has room');
});

// A pull request as the REST pulls API shows it, with its check runs and statuses.
const restWorld = ({ graphqlSpent = false, restSpent = false, lent = true } = {}) => {
  const calls = [];
  const standIn = async (cmd, args, opts) => {
    const token = opts?.env?.GH_TOKEN ?? 'login';
    calls.push(`${token}: ${cmd} ${args.join(' ')}`);
    if (cmd === 'pool') return args[0] === 'lend' ? lease() : '';
    if (cmd === 'git') return 'abc';
    if (args.includes('rate_limit')) return limits(restSpent ? 0 : 5000, 5000);
    if (args[0] === 'pr') { if (graphqlSpent) throw new Error('gh exited 1: GraphQL: API rate limit already exceeded for user'); return JSON.stringify({}); }
    const path = args.find(a => /^repos\//.test(a)) ?? '';
    if (/\/pulls\/7$/.test(path)) return JSON.stringify({ state: 'open', merged: false, title: 'T', mergeable: true, mergeable_state: 'clean', changed_files: 2, html_url: 'u',
      head: { ref: 'of/T-1', sha: 'abc', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } });
    if (/check-runs/.test(path)) return JSON.stringify({ check_runs: [{ name: 'gate', status: 'completed', conclusion: 'success', details_url: 'https://x/runs/5/job/1' }] });
    if (/\/status$/.test(path)) return JSON.stringify({ statuses: [{ context: 'screen', state: 'success' }] });
    if (/\/pulls\/7\/files/.test(path)) return JSON.stringify([{ filename: 'a.mjs' }]);
    if (/commits\/main\/check-runs/.test(path)) return JSON.stringify({ check_runs: [] });
    return JSON.stringify({ allow_squash_merge: true });
  };
  const run = viaPrView(standIn);
  const readToken = lent ? world.mod.lender({ lend: ['pool', 'lend', 'x'], run }) : undefined;
  return { calls, g: github({ repo: 'o/r', run, requiredCheck: 'gate', readToken, cwd: '.' }) };
};

test('a spent GraphQL budget does not hold a pull request read: the lent token reads it over REST', async () => {
  const { g, calls } = restWorld({ graphqlSpent: true });
  const p = await g.pr(7);
  assert.deepEqual([p.state, p.conflicting, p.behind, p.branch, p.head, p.checks.failing, p.checks.pending], ['open', false, false, 'of/T-1', 'abc', [], []]);
  assert.deepEqual(await g.files(7), ['a.mjs']);
  assert.ok(calls.filter(c => c.includes(' pr view')).every(c => c.startsWith('ghs_lent:')), 'the login\'s GraphQL budget is not asked');
  assert.ok(calls.filter(c => c.includes('pulls/7')).every(c => c.startsWith('ghs_lent:')));
});

test('with no token lent, a refused GraphQL read is read over REST with the login', async () => {
  const { g, calls } = restWorld({ graphqlSpent: true, lent: false });
  assert.equal((await g.pr(7)).state, 'open');
  assert.ok(calls.some(c => c.startsWith('login: gh api repos/o/r/pulls/7')));
});

test('a green pull request is merged with the GraphQL budget spent, every merge check as before', async () => {
  const { g, calls } = restWorld({ graphqlSpent: true });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  const put = calls.find(c => c.includes('-X PUT'));
  assert.match(put, /^login: gh api -X PUT repos\/o\/r\/pulls\/7\/merge -f merge_method=squash -f sha=abc -f commit_title=T \(#7\)/);
});

test('a branch is brought up to date over REST', async () => {
  const { g, calls } = restWorld({ graphqlSpent: true });
  await g.updateBranch(7);
  assert.ok(calls.some(c => /^login: gh api -X PUT repos\/o\/r\/pulls\/7\/update-branch/.test(c)));
  assert.equal(calls.filter(c => c.includes('gh pr ')).length, 0);
});

test('a call GitHub refuses for a spent limit waits, with no try between', async () => {
  let calls = 0;
  const run = async () => { calls++; throw new Error('gh exited 1: GraphQL: API rate limit already exceeded for user'); };
  const g = github({ repo: 'o/r', run });
  const e = await g.closePr(7, 'x').catch(x => x);
  assert.ok(e.retryAt > Date.now() && e.github);
  const again = await g.closePr(7, 'x').catch(x => x);
  assert.ok(again instanceof RateLimited && again.retryAt >= e.retryAt - 1000, 'held until the reset');
  assert.equal(calls, 1, 'no call made');
});
