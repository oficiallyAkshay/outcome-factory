// A run handed to another machine holds its branch only on the remote: reading its diff died with
// "ambiguous argument 'refs/remotes/origin/main...refs/heads/<branch>'" 4 times with no cause (git exited 128).
// The branch is now read from the remote's copy, and a branch nowhere has its own cause code, branch-missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github } from '../adapters/github.mjs';
import { CODES, RAISED } from '../src/fault-record.mjs';

const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-remote-only-'));
  const seed = join(root, 'seed'), origin = join(root, 'origin.git'), engine = join(root, 'engine');
  execFileSync('git', ['init', '-q', '-b', 'main', seed], { stdio: 'pipe' });
  writeFileSync(join(seed, 'a.txt'), '1\n'); git(seed, 'add', 'a.txt'); git(seed, 'commit', '-q', '-m', 'first');
  git(seed, 'checkout', '-q', '-b', 'of/b-a7009e116edf');
  writeFileSync(join(seed, 'b.txt'), '2\n'); git(seed, 'add', 'b.txt'); git(seed, 'commit', '-q', '-m', 'work');
  git(seed, 'checkout', '-q', 'main');
  execFileSync('git', ['clone', '-q', '--bare', seed, origin], { stdio: 'pipe' });
  execFileSync('git', ['clone', '-q', '-b', 'main', origin, engine], { stdio: 'pipe' }); // holds no local copy of the branch
  return { g: github({ repo: 'o/r', cwd: engine }), engine };
}

test('a branch only the remote holds is read from the remote', async () => {
  const { g, engine } = setup();
  const branch = 'of/b-a7009e116edf';
  assert.deepEqual(await g.changedFiles({ branch }), ['b.txt']);
  assert.deepEqual(await g.addedFiles({ branch }), ['b.txt']);
  assert.match(String(await g.diff({ branch })), /work/);
  assert.equal(engine.length > 0, true);
});

test('a branch on neither side ends with the cause branch-missing', async () => {
  const { g } = setup();
  const e = await g.changedFiles({ branch: 'of/b-none' }).then(() => null, x => x);
  assert.equal(e.faultCause, 'branch-missing');
  assert.equal(CODES['branch-missing'].engine, true);
  assert.ok(RAISED['branch-missing']);
});
