// Merge calls that could not work: a method the repository does not take, a merge asked again right after it raced another one,
// and a disarm of a pull request that is not armed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github as realGithub, useKernel, MERGE_LATER } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { keptFacts } from '../src/kept-facts.mjs';
import { builtins } from '../src/steps.mjs';
import { open } from '../src/db.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';
import { GH } from './fixtures/gh-errors.mjs';

useKernel(createKernel);

const FLAGS = { default_branch: 'main', allow_squash_merge: true, allow_rebase_merge: true, allow_merge_commit: true };
const rebaseOnly = [{ type: 'pull_request', parameters: { allowed_merge_methods: ['rebase'] } }];

// One repository on the host: its flags, the rules of main and the refusals `pr merge` answers, by method.
const host = ({ rules = [], refuse = {} } = {}) => {
  const calls = [], facts = keptFacts();
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line === 'gh api repos/o/r') return JSON.stringify(FLAGS);
    if (line.startsWith('gh api repos/o/r/rules/branches/main')) return JSON.stringify(rules);
    if (line.startsWith('gh pr merge')) { const e = refuse[/--(squash|rebase|merge) /.exec(line)?.[1]]; if (e) throw e; return ''; }
    if (line.includes('pr view')) return JSON.stringify({ state: 'OPEN', statusCheckRollup: [], headRefName: 'b', headRefOid: 'abc', isCrossRepository: false });
    if (line.startsWith('git rev-parse --verify refs/heads/b')) return 'abc\n';
    return '';
  };
  // The engine builds a new adapter for each look; the facts are what it keeps between them.
  const adapter = () => realGithub({ repo: 'o/r', run: viaPrView(run), facts, base: 'main' });
  const merges = () => calls.filter(c => c.startsWith('gh pr merge')).map(c => /--(squash|rebase|merge) /.exec(c)[1]);
  const reads = () => calls.filter(c => c === 'gh api repos/o/r').length;
  return { adapter, merges, reads };
};

test('a repository whose rules take no squash is merged with an allowed method: no refused call, read once', async () => {
  const h = host({ rules: rebaseOnly });
  assert.equal(await h.adapter().armMerge(3), 'armed');
  assert.equal(await h.adapter().merge(4), 'merged');
  assert.deepEqual(h.merges(), ['rebase', 'rebase']);
  assert.equal(h.reads(), 1);
});

test('a refusal that names the method reads the methods again and leaves that one out', async () => {
  const h = host({ refuse: { squash: GH.squashRefused() } });
  assert.equal(await h.adapter().armMerge(3), 'armed');
  assert.equal(await h.adapter().armMerge(4), 'armed');
  assert.deepEqual(h.merges(), ['squash', 'rebase', 'rebase']);
  assert.equal(h.reads(), 2, 'once, and once after the refusal');
});

test('a disarm still goes out when the armed state cannot be read', async () => {
  const calls = [];
  const run = async (cmd, args) => { calls.push(args.join(' ')); if (args[0] === 'api') throw new Error('HTTP 502'); return ''; };
  await realGithub({ repo: 'o/r', run }).disarmMerge(4);
  assert.equal(calls.filter(c => c.includes('--disable-auto')).length, 1);
});

test('the adapter tells of a merge that raced another one, with its head', async () => {
  const h = host({ refuse: { squash: GH.baseModified() } }), seen = [];
  assert.equal(await h.adapter().armMerge(3, undefined, { onRace: head => seen.push(head) }), MERGE_LATER);
  assert.deepEqual(seen, ['abc']);
});

test('a merge refused because the base was modified is asked once more, later', async () => {
  let now = 1_000_000, raced = true, asks = 0;
  const db = open(':memory:', { now: () => now });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'abc' };
  const github = { pr: async () => pr, checks: async () => ({}), mergeIfReady: async () => 'merged',
    armMerge: async (n, m, { onRace }) => { asks++; if (!raced) return 'armed'; onRace('abc'); return MERGE_LATER; } };
  const { code, waits } = builtins({ github });
  const ctx = () => ({ db, run: 'r', ticket: db.ticket('T'), outputs: { pr: { pr: 'u' }, arm: MERGE_LATER } });
  const look = async () => { const c = ctx(); await (waits['github.pr.merged'].check ?? waits['github.pr.merged'])(c); return c; };
  assert.equal(await code['github.pr.arm']({ ...ctx(), outputs: { pr: { pr: 'u' } } }), MERGE_LATER);
  const soon = (await look()).soon;
  await look();
  assert.equal(asks, 1, 'no ask before its time, however often the run is looked at');
  assert.ok(soon > 0 && soon <= 30_000, 'the run is woken when the time comes');
  raced = false;
  now += 31_000;
  await look();
  assert.equal(asks, 2, 'one retry');
});
