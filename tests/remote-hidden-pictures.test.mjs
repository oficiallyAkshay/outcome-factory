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
import { carry } from '../adapters/agent/carried.mjs';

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

// A review on another machine found the draw step's pictures and none of its HTML mocks, and failed the design for it.
function run(files) {
  const root = mkdtempSync(join(tmpdir(), 'of-pages-')), origin = join(root, 'origin.git'), dir = join(root, 'run');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, dir);
  writeFileSync(join(dir, '.gitignore'), '.report/\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'first');
  mkdirSync(join(dir, '.report/design'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, '.report/design', name), text);
  return { origin, dir, push: async a => sh(dir, 'push', ...a) };
}
const ref = 'refs/of/carried/of/b-1';

test('the HTML pages of .report/ go to the other machine with the pictures', async () => {
  // A picture inside a page is not read as text, so bytes that look like a key or a word there stop nothing.
  const s = run({ 'a.png': 'png', 'index.html': `<img src="data:image/png;base64,eyJ${'A'.repeat(60)}">`, 'notes.md': 'note' });
  const paths = await hiddenPictures(git, s.dir);
  assert.deepEqual(paths.sort(), ['.report/design/a.png', '.report/design/index.html']);
  const r = await carry({ git, push: s.push, dir: s.dir, ref, paths, words: async () => ['aaaa'] });
  assert.equal(r.reason, undefined);
  assert.deepEqual(sh(s.origin, 'ls-tree', '-r', '--name-only', ref).trim().split('\n'), ['.report/design/a.png', '.report/design/index.html']);
});

test('a page with a credential, a secret value or a private word is not pushed, and the reason names it', async () => {
  for (const [text, opts] of [
    [`<p>ghp_${'a1'.repeat(12)}</p>`, {}],
    ['<p>s3cr3t-value</p>', { held: t => t.includes('s3cr3t-value') }],
    ['<p>Nightjar</p>', { words: async () => ['nightjar'] }],
    ['<p>ok</p>', { words: async () => { throw new Error('the private word list is stale'); } }],
  ]) {
    const s = run({ 'a.png': 'png', 'index.html': text });
    const r = await carry({ git, push: s.push, dir: s.dir, ref, paths: await hiddenPictures(git, s.dir), ...opts });
    assert.match(r.reason, /outbound screen (stopped \.report\/design\/index\.html|could not read)/);
    assert.equal(sh(s.origin, 'for-each-ref', 'refs/of').trim(), '', 'nothing left this machine');
  }
});
