// A pull request whose files pass the outbound screen but whose branch holds an earlier commit the screen refused: the engine makes the one
// commit of the same files with REST (src/engine.mjs squashRefused), screens it again, and never rewrites a branch whose files still hold the text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { screened } from '../src/engine.mjs';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';

useKernel(createKernel);

const ID = c => c.repeat(40);
const OLD = ID('a'), NEWEST = ID('b'), ONE = ID('c');
const wordsFile = () => { const f = join(mkdtempSync(join(tmpdir(), 'sq-')), 'words.txt'); writeFileSync(f, '# words\nhushword\n'); return f; };
// One commit of the log format the screen reads: its id, author, committer, message, then its patch.
const commit = (id, message, patch = '') => `\0${id}\nA <noreply@example.test>\nA <noreply@example.test>\n${message}\n\0\0\n${patch}`;
const file = (path, add) => `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${add}\n`;

// The branch: an earlier commit with the refused word in its message, a newest commit that is clean. `net`: the one commit of the same files.
function hub({ net = commit(ONE, 'Add the sum', file('a.js', 'const a = 1;')) } = {}) {
  const w = { made: [], posted: [], heads: [{ number: 7, commit: NEWEST, branch: 'of/b-1', base: 'main', title: 'Add the sum', contexts: [] }] };
  w.hub = { slug: 'o/r', prHeads: async () => w.heads.map(h => ({ ...h })), fetchPr: async () => {},
    diff: async a => (a.commit === ONE ? net : commit(OLD, 'hushword first try', file('a.js', 'const a = 0;')) + commit(NEWEST, 'Add the sum', file('b.js', 'const b = 1;'))),
    oneDiff: async a => { w.asked = a; return net; },
    oneCommit: async (n, o) => { w.made.push([n, o]); w.heads = [{ ...w.heads[0], commit: ONE, contexts: [] }]; return { head: ONE }; },
    status: async a => { w.posted.push([a.commit, a.state]); } };
  w.sweep = () => screened({ github: w.hub }, { screen: { status: 'scan', tracker: false, wordsFile: wordsFile() } }).screenOpen();
  return w;
}

test('a refused earlier commit with clean files: the engine makes one commit as itself, and the new head is screened before any merge', async () => {
  const w = hub();
  await w.sweep();
  assert.equal(w.made.length, 1);
  assert.deepEqual([w.made[0][0], w.made[0][1].force, w.made[0][1].head, w.made[0][1].message], [7, true, NEWEST, 'Add the sum']);
  assert.equal(w.made[0][1].author.name, 'Outcome Factory');
  assert.deepEqual(w.posted, [], 'no verdict is posted on the old head');
  await w.sweep();
  assert.deepEqual(w.posted, [[ONE, 'success']], 'the new head is screened and passes');
  assert.equal(w.made.length, 1, 'once');
});

test('files that still hold the refused text are not rewritten: the head fails the screen as before', async () => {
  const w = hub({ net: commit(ONE, 'Add the sum', file('a.js', 'const hushword = 1;')) });
  await w.sweep();
  assert.equal(w.made.length, 0);
  assert.deepEqual(w.posted, [[NEWEST, 'failure']]);
});

test('a refused newest commit is left to the build: only an earlier commit is squashed', async () => {
  const w = hub();
  w.hub.diff = async () => commit(NEWEST, 'hushword', file('b.js', 'const b = 1;'));
  await w.sweep();
  assert.equal(w.made.length, 0);
  assert.deepEqual(w.posted, [[NEWEST, 'failure']]);
});

// The adapter against a fake GitHub: a branch that moved between the screen and the write is never overwritten.
function remote({ moved = false } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = args.join(' '), out = x => JSON.stringify(x);
    calls.push(line);
    if (args.includes('rate_limit')) return out({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (/repos\/o\/r$/.test(line)) return out({ full_name: 'o/r', allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true });
    if (/pulls\/7$/.test(line)) return out({ number: 7, state: 'open', title: 'Add the sum', head: { sha: moved ? ID('d') : NEWEST, ref: 'of/b-1' }, base: { ref: 'main' } });
    if (/git\/ref\/heads\/of\/b-1/.test(line)) return out({ object: { sha: moved ? ID('d') : NEWEST } });
    if (/git\/ref\/heads\/main/.test(line)) return out({ object: { sha: ID('e') } });
    if (/compare\//.test(line)) return out({ behind_by: 0 });
    if (/git\/commits\/[0-9a-f]+$/.test(line)) return out({ tree: { sha: 'tree1' }, author: { name: 'Ada', email: 'noreply@example.test' } });
    if (/git\/commits /.test(`${line} `)) return out({ sha: ONE });
    if (/-X PATCH/.test(line)) return out({});
    throw new Error(`unexpected call: ${line}`);
  };
  return { calls, g: github({ repo: 'o/r', run }) };
}
const opts = { force: true, head: NEWEST, message: 'Add the sum', author: { name: 'Outcome Factory', email: 'noreply@outcome-factory.invalid' } };

test('with force, a branch with no merge commit becomes one commit by the engine; a branch that moved is left alone', async () => {
  const a = remote();
  assert.deepEqual(await a.g.oneCommit(7, opts), { head: ONE });
  const made = a.calls.find(c => c.includes('parents[]'));
  assert.match(made, /message=Add the sum/);
  assert.match(made, /author\[name\]=Outcome Factory/);
  assert.ok(a.calls.some(c => /-X PATCH .*sha=c{40}/.test(c)));
  const b = remote({ moved: true });
  assert.equal(await b.g.oneCommit(7, opts), false);
  assert.ok(!b.calls.some(c => /-X PATCH/.test(c)), 'the branch is never written');
});
