import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, gitEnv } from '../adapters/exec.mjs';
import { cleanRepos } from '../src/git-cleanup.mjs';

test("a git call of the engine and an agent's session start no cleanup of git's own", async () => {
  assert.equal(String(await exec('git', ['config', '--get', 'maintenance.auto'])).trim(), 'false');
  assert.equal(String(await exec('git', ['config', '--get', 'core.hooksPath'])).trim(), '/dev/null');
  const env = gitEnv('/x/hooks');
  assert.equal(String(await exec('git', ['config', '--get', 'maintenance.auto'], { env })).trim(), 'false');
  assert.equal(String(await exec('git', ['config', '--get', 'core.hooksPath'], { env })).trim(), '/x/hooks');
});

test('the cleanup runs one repository at a time, each once, and a failed one stops no other', async () => {
  const dirs = [1, 2, 3].map(() => mkdtempSync(join(tmpdir(), 'of-clean-')));
  let now = 0, most = 0; const seen = [], said = [];
  const run = async (_, args) => { seen.push(args[1]); most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 5)); now--; if (args[1] === dirs[1]) throw new Error('broken'); };
  try {
    assert.equal(await cleanRepos([...dirs, dirs[0], '/no/such/folder', undefined], { run, log: m => said.push(m) }), 2);
    assert.deepEqual(seen, dirs);
    assert.equal(most, 1);
    assert.equal(said.length, 1);
  } finally { dirs.forEach(d => rmSync(d, { recursive: true, force: true })); }
});

test('git takes the cleanup command on a real repository and it ends in the foreground', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-clean-'));
  try { await exec('git', ['init', '-q', dir]); assert.equal(await cleanRepos([dir], { log: m => assert.fail(m) }), 1); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
