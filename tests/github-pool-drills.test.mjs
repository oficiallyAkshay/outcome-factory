// Two drills of the GitHub pool, run together on stand-ins: a stand-in for gh and one for the pool's `lend` give the answers and
// record each call. No real credential is read and no budget is spent. A pull request is read and written to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, lender, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);

const READ = 'standin-read-token';

// state of each credential: 'ok' or 'limited' (every call answers "rate limit").
function drill({ login = 'ok', read = 'ok' } = {}) {
  let t = Date.parse('2026-12-23T10:00:00Z');
  const now = () => t;
  const st = { login, read };
  const calls = [];
  const who = o => (o?.env?.GH_TOKEN === READ ? 'read' : 'login');
  const standIn = async (cmd, args, opts) => {
    const token = who(opts);
    if (cmd === 'poolshark') return JSON.stringify({ secret: READ, lease: 'L-read', lease_ends_at: new Date(t + 3_600_000).toISOString() });
    if (cmd === 'poolshark-report') return '';
    calls.push({ token, line: `${cmd} ${args.join(' ')}`, at: t });
    if (cmd === 'git') return args[0] === 'rev-parse' ? 'abc\n' : '';
    if (st[token] === 'limited') throw new Error('gh exited 1: API rate limit exceeded');
    if (args[0] === 'api' && /^repos\/o\/r\/pulls\/\d+$/.test(args[1])) return JSON.stringify({ title: 'T', state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', changed_files: 1, head: { ref: 'b', sha: 'abc', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } });
    if (args[0] === 'api' && /check-runs/.test(args[1])) return JSON.stringify({ check_runs: [{ name: 'gate', status: 'completed', conclusion: 'success' }] });
    if (args[0] === 'api' && /\/status\?/.test(args[1])) return JSON.stringify({ statuses: [] });
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args[1])) return JSON.stringify({ allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
    return '';
  };
  const run = viaPrView(standIn);
  const kernel = createKernel({ run, lend: lender({ lend: ['poolshark', 'lend', 'github-reads'], report: ['poolshark-report'], run, now }), now, log: () => {} });
  const g = github({ repo: 'o/r', run, kernel });
  return { g, calls, st, advance: ms => { t += ms; } };
}
const by = (calls, part) => calls.filter(c => c.line.includes(part) && !c.line.includes('rate_limit')).map(c => c.token);
const real = (calls, token) => calls.filter(c => c.token === token && !c.line.includes('rate_limit'));

test('drill 1: every call of the login answers "rate limit": reads go with the app; the one login-only step (the repository merge settings) waits and then is read', async () => {
  const d = drill({ login: 'limited' });
  await d.g.strayOnBase('a', 'b');
  assert.ok(await d.g.pr(7));
  assert.deepEqual(by(d.calls, 'compare/a...b'), ['read']);
  assert.ok(by(d.calls, 'pulls/7').includes('read') && !by(d.calls, 'pulls/7').includes('login'));
  assert.deepEqual(real(d.calls, 'login').filter(c => c.line.startsWith('gh')).map(c => c.line), [], 'no read goes to the limited login');
  // The login-only step: the repository's merge settings are read with the login. While it is limited there is no answer yet.
  assert.equal(await d.g.rebaseOnly(), false);
  const tried = real(d.calls, 'login').filter(c => c.line.startsWith('gh')).length;
  assert.equal(await d.g.rebaseOnly(), false);
  assert.equal(real(d.calls, 'login').filter(c => c.line.startsWith('gh')).length, tried, 'it waits without calling again');
  d.st.login = 'ok'; d.advance(11 * 60_000);
  assert.equal(await d.g.rebaseOnly(), false);
  assert.ok(real(d.calls, 'login').filter(c => c.line.startsWith('gh')).length > tried, 'then it is read');
  assert.ok(d.calls.filter(c => c.line === 'gh api repos/o/r').every(c => c.token === 'login'), 'the settings read is the login\'s');
});

test('drill 2: the read app answers "rate limit": a read waits for the reset and never goes to the login; a write goes on with the login', async () => {
  const d = drill({ read: 'limited' });
  await assert.rejects(d.g.pr(7), e => e.rateLimited && e.retryAt > Date.parse('2026-12-23T10:00:00Z'));
  await assert.rejects(d.g.strayOnBase('a', 'b'), e => e.rateLimited);
  assert.ok(!by(d.calls, 'pulls/7').includes('login') && !by(d.calls, 'compare/a...b').includes('login'));
  await d.g.closePr(7, 'done');
  assert.deepEqual(by(d.calls, 'pr close 7'), ['login']);
});
