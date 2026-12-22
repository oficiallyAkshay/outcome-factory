// What the first real goal run on a fresh install showed: the agent could not read its index file (it lives in
// the install folder, outside the repo worktree), the template's permission mode could not run tests or commit,
// the outcome review built the work itself, and the default load guard held every start on a normal Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { createPlatform } from '../adapters/platform/index.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const reply = '{"type":"result","subtype":"success","is_error":false,"result":"RESULT: {\\"status\\":\\"done\\",\\"result\\":\\"ok\\"}"}\n';

test('the agent prompt carries the index file text, so the agent never reads outside its worktree', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, 'index'));
  writeFileSync(join(home, 'index', 'build.md'), '# Build\nUNIQUE-INDEX-LINE');
  let prompt;
  const run = async (cmd, args, opts) => { prompt = opts.input; return reply; };
  await cliAgent({ run, home }).run({ index: 'index/build.md', ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.match(prompt, /UNIQUE-INDEX-LINE/);
  assert.match(prompt, /index\/build\.md/);
});

test('the install template lets the agent run commands in its worktree (tests, commits) with no prompt', () => {
  const cfg = JSON.parse(readFileSync(join(root, 'template', 'outcome-factory.json'), 'utf8'));
  assert.equal(cfg.adapters.agent.permissionMode, 'bypassPermissions');
});

test('the outcome review only checks and writes tickets: it never builds the work itself', () => {
  const text = readFileSync(join(root, 'template', 'index', 'review.md'), 'utf8');
  assert.match(text, /never change files/i);
});

test('the default load guard lets a normally busy machine start work', async () => {
  const p = createPlatform({ os: 'linux', home: mkdtempSync(join(tmpdir(), 'of-p-')), env: {}, run: async () => '', sys: { loadavg: () => [1.5, 1, 1], cpus: () => [{}], freemem: () => 8e9, totalmem: () => 16e9 } });
  assert.equal((await p.busy()).busy, false);
});

test('the build agent runs only the tests it touched, never a whole suite, and never pushes the default branch or merges', () => {
  const text = readFileSync(join(root, 'template', 'index', 'build.md'), 'utf8');
  assert.match(text, /never run a whole suite/i);
  assert.match(text, /never push the default branch and never merge/i);
  // The shipped check step is never set to the full suite on a developer machine: the required CI check runs it.
  assert.doesNotMatch(text, /such as `npm test`/);
  assert.match(text, /required CI check runs the whole suite/);
  const check = JSON.parse(readFileSync(join(root, 'template', 'runbooks', 'build.json'), 'utf8')).steps.find(s => s.id === 'check');
  assert.doesNotMatch(check.description, /such as npm test/);
});
