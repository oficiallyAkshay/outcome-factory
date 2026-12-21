// An agent was told that a public repository holds nothing private, but not which words count: it learned them only when a push
// was refused, after they were in its commits. A step for a repository that is not private now reads the private words in its
// prompt, less the names of public repositories; the stored prompt never holds them; and a run's worktree ignores .proof/ and .report/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { agentWords } from '../src/engine.mjs';

const reply = '{"type":"result","subtype":"success","is_error":false,"result":"RESULT: {\\"status\\":\\"done\\",\\"result\\":\\"ok\\"}"}\n';
// A made-up word list: one secret word, and the name of a public repository, which is no private word.
const list = () => {
  const f = join(mkdtempSync(join(tmpdir(), 'of-words-')), 'words.txt');
  writeFileSync(f, '# made-up\n\\bzorblax\\b\nopenthing\n');
  return f;
};
const hub = { slug: 'acme/openthing', visibility: async () => 'public' };
const shut = { slug: 'acme/shut', visibility: async () => 'private' };
const blind = { slug: 'acme/blind', visibility: async () => null }; // GitHub cannot say
const broke = { slug: 'acme/broke', visibility: async () => { throw new Error('no answer'); } };

const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', '-C', cwd, ...a], { encoding: 'utf8' });
const gitRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), 'of-wt-repo-'));
  g(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-qm', 'first');
  return repo;
};

// One agent step, in a run's worktree, for the repository `slug`; returns the prompt sent and the prompts stored.
async function step(slug) {
  const words = agentWords({ wordsFile: list() }, () => [hub, shut, blind, broke]);
  let sent;
  const stored = [];
  const db = { recordInputs: (run, id, x) => { if (x.prompt) stored.push(x.prompt); }, run: () => ({ repo_commit: 'x' }), noteRun() {}, noteAct() {}, entries: () => [] };
  const run = async (cmd, args, o) => { sent = o.input; return reply; };
  await cliAgent({ run, repo: gitRepo(), worktrees: mkdtempSync(join(tmpdir(), 'of-wt-')), guard: { repo: slug }, words })
    .run({ db, run: 'r1', ticket: { id: 'T-1', title: 't' }, outputs: {} });
  return { sent, stored };
}

test('a public build reads the listed words in its prompt, less the public repository names', async () => {
  const { sent } = await step('acme/openthing');
  assert.match(sent, /This repository is public/);
  assert.ok(sent.includes('- \\bzorblax\\b'), 'the private word is in the prompt');
  assert.ok(!sent.includes('openthing\n'), 'a public repository name is no private word');
});

test('a repository whose visibility cannot be read counts as public', async () => {
  for (const slug of ['acme/blind', 'acme/broke', 'acme/unknown']) assert.ok((await step(slug)).sent.includes('zorblax'), slug);
});

test('a private build reads no private words', async () => {
  const { sent } = await step('acme/shut');
  assert.doesNotMatch(sent, /zorblax|This repository is public/);
});

test('the stored prompt, which a report can send off the machine, never holds the words', async () => {
  const { sent, stored } = await step('acme/openthing');
  assert.ok(sent.includes('zorblax'));
  assert.equal(stored.length, 1);
  assert.doesNotMatch(stored[0], /zorblax/);
});

test("a file in .proof/ or .report/ is not added by git add . in a run's worktree", async () => {
  const repo = gitRepo();
  const path = await worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-wt-')) }).open('run-1', 'T-1');
  for (const d of ['.proof', '.report']) { mkdirSync(join(path, d)); writeFileSync(join(path, d, 'progress.md'), 'notes\n'); }
  writeFileSync(join(path, 'b.txt'), 'b\n');
  g(path, 'add', '.');
  assert.deepEqual(g(path, 'diff', '--cached', '--name-only').trim().split('\n'), ['b.txt']);
  assert.equal(g(repo, 'status', '--porcelain', '--ignored').includes('.proof'), false, 'the repository itself is not changed');
});
