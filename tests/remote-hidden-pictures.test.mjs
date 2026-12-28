// The draw step's pictures come home as a pictures commit that the engine lifts off the branch and hides in the run's worktree.
// A later step on another machine gets a checkout of the branch only, so it never sees them (a review failed four times for it):
// such a step must be known as one that reads pictures only this machine holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hiddenPictures, picturesCommit, liftPictures, PICTURES_MARK } from '../adapters/agent/remote.mjs';

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const git = async a => sh(process.cwd(), ...a);

test('pictures lifted off the branch into .report/ are found hidden; none before, none for a tracked or other file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hidden-'));
  sh(dir, 'init', '-q', '-b', 'main', '.');
  writeFileSync(join(dir, '.gitignore'), '.report/\n'); writeFileSync(join(dir, 'a.txt'), 'a\n');
  sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'first');
  assert.deepEqual(await hiddenPictures(git, dir), []);
  mkdirSync(join(dir, '.report/draw'), { recursive: true });
  writeFileSync(join(dir, '.report/draw/a.png'), 'png'); writeFileSync(join(dir, '.report/draw/b.png'), 'png'); writeFileSync(join(dir, '.report/draw/notes.md'), 'note');
  sh(dir, 'add', '-f', '.report'); sh(dir, 'commit', '-q', '-m', PICTURES_MARK);
  const tip = sh(dir, 'rev-parse', 'HEAD').trim();
  const shots = await picturesCommit(git, dir, tip);
  assert.ok(shots);
  sh(dir, 'reset', '-q', '--hard', shots.parent);
  assert.deepEqual(await hiddenPictures(git, dir), [], 'the files are gone from the worktree until they are lifted back');
  await liftPictures(git, dir, tip, shots);
  assert.deepEqual((await hiddenPictures(git, dir)).sort(), ['.report/draw/a.png', '.report/draw/b.png']);
});
