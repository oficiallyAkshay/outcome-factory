// The draw step's pictures come home as a pictures commit that the engine lifts off the branch and hides in the run's worktree.
// A later step on another machine gets a checkout of the branch only, so it never sees them (a review failed four times for it):
// such a step must be known as one that reads pictures only this machine holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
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

test('a file deleted from a screen on the other machine goes here too, and nothing else does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hidden-')), at = p => join(dir, '.report/design', p);
  const put = files => { for (const f of files) { mkdirSync(join(at(f), '..'), { recursive: true }); writeFileSync(at(f), f); } };
  sh(dir, 'init', '-q', '-b', 'main', '.');
  writeFileSync(join(dir, '.gitignore'), '.report/\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'first');
  const there = ['front/index.html', 'shared/base.css', 'today/index.html', 'today/front/index.html', 'shots/index.html', 'shots/front-0123456789ab/full-390.png', 'part/note.png'];
  put(there); sh(dir, 'add', '-f', '.report'); sh(dir, 'commit', '-q', '-m', PICTURES_MARK);
  const tip = sh(dir, 'rev-parse', 'HEAD').trim(), shots = await picturesCommit(git, dir, tip);
  sh(dir, 'reset', '-q', '--hard', shots.parent);
  const gone = ['front/old.css', 'front/parts/old.js', 'shared/old.css'];
  // `part` came without its page, so it is no whole folder; `back` did not come at all.
  const stay = ['back/index.html', 'today/front/old.css', 'shots/front-0123456789ab/full-1500.png', 'shots/back-0123456789ab/full-390.png', 'loose.css', 'part/index.html', 'front-page/index.html'];
  put([...gone, ...stay]);
  await liftPictures(git, dir, tip, shots);
  assert.deepEqual(gone.filter(f => existsSync(at(f))), []);
  assert.deepEqual([...there, ...stay].filter(f => !existsSync(at(f))), []);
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

test('the HTML pages of .report/ and the whole of .report/design/ go to the other machine with the pictures', async () => {
  // A picture inside a page is not read as text, so bytes that look like a key or a word there stop nothing.
  const s = run({ 'a.png': 'png', 'index.html': `<img src="data:image/png;base64,eyJ${'A'.repeat(60)}">`, 'notes.md': 'note' });
  const paths = await hiddenPictures(git, s.dir);
  assert.deepEqual(paths.sort(), ['.report/design/a.png', '.report/design/index.html', '.report/design/notes.md']);
  const r = await carry({ git, push: s.push, dir: s.dir, ref, paths, words: async () => ['aaaa'] });
  assert.equal(r.reason, undefined);
  assert.deepEqual(sh(s.origin, 'ls-tree', '-r', '--name-only', ref).trim().split('\n'), ['.report/design/a.png', '.report/design/index.html', '.report/design/notes.md']);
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

// A design run that redrew 19 times took every round along: 212 MB, over the limit, so the step waited for a local slot.
import { chooseCarried, carriedNote, CARRIED_MAX } from '../adapters/agent/carried.mjs';
const MB = 1024 * 1024;
const rounds = Array.from({ length: 17 }, (_, i) => i + 3).flatMap(n => [`.report/design${n}/a.png`, `.report/design${n}/b.html`]);
const sizes = p => (p.includes('design19') ? 1 : 12) * MB;

test('19 rounds over the limit: the newest round and the named files go, older rounds stay', () => {
  const named = '{"draw":{"mock":".report/design5/a.png"}} and the instruction reads .report/design7/b.html';
  const r = chooseCarried({ paths: rounds, named, size: sizes });
  assert.deepEqual(r.take.sort(), ['.report/design19/a.png', '.report/design19/b.html', '.report/design5/a.png', '.report/design7/b.html']);
  assert.equal(r.take.length + r.left.length, rounds.length);
  assert.match(carriedNote('refs/of/carried/x', r.take, 'origin', r.left), /30 files of older rounds .* stayed on the engine machine/);
});

test('a file a step names is never left out, even when the set is still over the limit', () => {
  const big = p => 60 * MB; // the two named files alone pass CARRIED_MAX
  const named = '.report/design3/a.png .report/design4/a.png';
  const r = chooseCarried({ paths: rounds, named, size: big });
  assert.ok(r.take.includes('.report/design3/a.png') && r.take.includes('.report/design4/a.png'));
  assert.ok(!r.take.includes('.report/design19/a.png'), 'the newest round, not named, goes before a named file would');
  assert.ok(r.left.includes('.report/design19/a.png'));
  const plain = chooseCarried({ paths: ['.report/x/a.png', '.report/design1/a.png', '.report/design2/a.png'], size: () => 1 });
  assert.deepEqual(plain, { take: ['.report/design2/a.png', '.report/x/a.png'], left: ['.report/design1/a.png'] });
});

test('a set of 57 MB goes whole; one step takes at most 100 MB', () => {
  assert.equal(CARRIED_MAX, 100 * MB);
  const paths = ['.report/pics/a.png', '.report/pics/b.png', '.report/pics/c.png'];
  assert.deepEqual(chooseCarried({ paths, size: () => 19 * MB }), { take: paths, left: [] });
  assert.equal(chooseCarried({ paths, size: () => 40 * MB }).left.length, 1);
});

// A draw step saved its sealed pictures in .shots/, outside .report/; they came home hidden, but the ask step on another machine
// never got them, so its question was refused as changed after review.
test('a hidden picture outside .report/ is found too, and node_modules is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hidden-'));
  sh(dir, 'init', '-q', '-b', 'main', '.');
  writeFileSync(join(dir, '.gitignore'), '.shots/\nnode_modules/\n.proof/\n'); writeFileSync(join(dir, 'a.txt'), 'a\n');
  sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'first');
  mkdirSync(join(dir, '.shots'), { recursive: true }); mkdirSync(join(dir, 'node_modules/x'), { recursive: true });
  writeFileSync(join(dir, '.shots/graph-off-desktop.png'), 'png'); writeFileSync(join(dir, '.shots/notes.txt'), 'n');
  writeFileSync(join(dir, 'node_modules/x/logo.png'), 'png');
  mkdirSync(join(dir, '.proof'), { recursive: true }); writeFileSync(join(dir, '.proof/shot.png'), 'png');
  assert.deepEqual(await hiddenPictures(git, dir), ['.shots/graph-off-desktop.png']);
});
