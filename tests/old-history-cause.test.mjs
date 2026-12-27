// A push refused for old history ends the step with its own cause code, read from the error's flag, never filed as unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { checkRoots } from '../src/roots.mjs';

for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];
const run = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

test('the run record of a branch whose history starts where main does not ends as old-history, not unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-oldhist-'));
  run(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a'), 'one'); run(dir, 'add', 'a'); run(dir, 'commit', '-q', '-m', 'first');
  run(dir, 'checkout', '-q', '--orphan', 'other');
  writeFileSync(join(dir, 'b'), 'two'); run(dir, 'add', 'b'); run(dir, 'commit', '-q', '-m', 'second');
  const failure = await checkRoots(async (...a) => run(dir, ...a), { branch: 'work', commit: 'other', main: 'main' }).then(() => null, x => x);
  assert.equal(failure.faultCause, 'old-history');
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  const make = () => { throw failure; };
  await executeRun(db, 'S-1#1', { runbooks: { build: rb }, code: { make }, rules: { filing: { alarms: { under: 'FIXES', repo: 'engine' } } }, adapters: { tracker: local({ db }) } });
  const [r] = db.keyed('fault:').filter(x => x.kind === 'fault');
  assert.equal(r.body.code, 'old-history');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), []);
});
