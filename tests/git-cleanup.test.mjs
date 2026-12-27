import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, gitEnv } from '../adapters/exec.mjs';
import { serial, alarmed } from '../src/intake.mjs';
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
    await assert.rejects(cleanRepos([...dirs, dirs[0], '/no/such/folder', undefined], { run, log: m => said.push(m) }), e => e.message.includes(dirs[1]) && e.message.includes('broken') && !e.message.includes(dirs[0]));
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

test('the real cleanRepos, failing in every repository, raises engine:gitCleanup after three passes over 5 minutes, and a good pass clears it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-clean-'));
  const rows = [], real = Date.now, logged = [];
  const db = { alarms: () => rows, clearAlarm: key => { const i = rows.findIndex(r => r.key === key); if (i >= 0) rows.splice(i, 1); }, alarm: ({ key, text }) => { rows.push({ key, text, count: 1 }); } };
  let t = 1_000_000, fail = true;
  Date.now = () => t;
  try {
    const run = async () => { if (fail) throw new Error('maintenance broke\nsecond line'); };
    const one = serial(e => logged.push(e.message))(alarmed(db, 'gitCleanup', () => cleanRepos([dir], { run, log: () => {} })));
    for (let i = 0; i < 3; i++) { await one(); t += 3 * 60_000; }
    assert.deepEqual(rows.map(r => r.key), ['engine:gitCleanup']);
    assert.ok(logged[0].includes(dir) && logged[0].includes('maintenance broke') && !logged[0].includes('second line'));
    fail = false;
    await one();
    assert.deepEqual(rows, []);
  } finally { Date.now = real; rmSync(dir, { recursive: true, force: true }); }
});
