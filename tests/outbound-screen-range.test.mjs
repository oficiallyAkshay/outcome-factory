// What the outbound screen reads is what leaves: the whole diff, against a base fetched from the remote, and the push
// sends the exact commit that was read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { screened } from '../src/engine.mjs';
import { open } from '../src/db.mjs';
import { screenHistory, screenDiff } from '../src/screen.mjs';

const guard = { before: async () => {}, exhausted() {} };
function repoWith(branch = 'of/T-1') {
  const root = mkdtempSync(join(tmpdir(), 'of-range-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe', maxBuffer: 1 << 28 }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main'); g('-C', repo, 'checkout', '-qb', branch);
  const commit = (file, text, msg = 'work') => { mkdirSync(join(repo, file, '..'), { recursive: true }); writeFileSync(join(repo, file), text); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', msg); };
  return { root, repo, remote, g: (...a) => g('-C', repo, ...a), commit, hub: github({ cwd: repo, run: exec, guard }) };
}

test('a command whose output passes the keep limit rejects when asked for the whole of it', async () => {
  const big = ['-e', 'process.stdout.write("x".repeat(17 * 2 ** 20))'];
  assert.equal((await exec('node', big)).length, 16 * 2 ** 20, 'by default the tail is kept');
  await assert.rejects(exec('node', big, { whole: true }), /printed more than/);
});

test('a diff too long to read whole is read in pieces, and a private word deep in it still stops the push', async () => {
  const { root, commit, hub } = repoWith();
  commit('.github/ci.yml', 'on: push\n');
  commit('big.txt', `${'line of text\n'.repeat(700_000)}a hidden-word here\n${'line of text\n'.repeat(700_000)}`);
  commit('c.js', 'z\n');
  await assert.rejects(hub.diff({ branch: 'of/T-1' }), /printed more than/);
  const pieces = await hub.diffChunks({ branch: 'of/T-1' });
  assert.ok(pieces.length > 2 && pieces.every(p => p.length < 6 * 2 ** 20));
  const wordsFile = join(root, 'words.txt');
  writeFileSync(wordsFile, 'hidden-word\n');
  let pushed = false;
  const out = screened({ github: { ...hub, push: async () => { pushed = true; } } }, { screen: { wordsFile }, db: null });
  await assert.rejects(out.github.push({ branch: 'of/T-1', ticket: 'T-1' }), e => /private-words/.test(e.message) && !/cannot be read/.test(e.message));
  assert.equal(pushed, false);
  rmSync(root, { recursive: true, force: true });
});

test('the pieces of a diff keep each line with its commit and path, and a clean oversized diff is not refused for its size', async () => {
  const { root, commit, hub } = repoWith();
  commit('big.txt', 'line of text\n'.repeat(1_400_000));
  const out = screened({ github: { ...hub, push: async () => 'sent' } }, { screen: {}, db: open(':memory:') });
  assert.equal(await out.github.push({ branch: 'of/T-1', ticket: 'T-1' }), 'sent');
  const stops = await screenDiff((await hub.diffChunks({ branch: 'of/T-1', limit: 1 << 20 })).join(''), { words: [] });
  assert.deepEqual(stops, []);
  const found = [];
  for (const p of await hub.diffChunks({ branch: 'of/T-1', limit: 1 << 20 })) found.push(...(await screenDiff(p, { words: [/line of text/] })).flatMap(s => s.lines.map(l => `${l.path}`)));
  assert.ok(found.length > 1 && found.every(f => f === 'big.txt'), 'every piece names its file');
  rmSync(root, { recursive: true, force: true });
});

test('the diff base is fetched: a moved local origin/main hides nothing', async () => {
  const { root, commit, g, hub } = repoWith();
  commit('.github/ci.yml', 'on: push\n');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.match(await hub.diff({ branch: 'of/T-1' }), /\+\+\+ b\/\.github\/ci\.yml/);
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(await hub.named('on: push', {}), false, 'the named check reads the fetched base too');
  rmSync(root, { recursive: true, force: true });
});

test('a diff whose base cannot be fetched is refused', async () => {
  const { root, commit, g, hub } = repoWith();
  commit('b.js', 'y\n');
  g('remote', 'set-url', 'origin', join(root, 'gone.git'));
  const out = screened({ github: { ...hub, push: async () => 'sent' } }, { screen: {}, db: open(':memory:') });
  await assert.rejects(out.github.push({ branch: 'of/T-1', ticket: 'T-1' }), /the diff cannot be read/);
  rmSync(root, { recursive: true, force: true });
});

test('the push sends the commit the screen read, though the branch moves after it', async () => {
  const { root, remote, g, commit, hub } = repoWith();
  commit('b.js', 'y\n');
  const read = g('rev-parse', 'HEAD');
  const moving = { ...hub, diff: async a => { const d = await hub.diff(a); commit('.github/ci.yml', 'on: push\n', 'sneaked'); return d; } };
  const out = screened({ github: moving }, { screen: {}, db: open(':memory:') });
  await out.github.push({ branch: 'of/T-1', ticket: 'T-1' });
  assert.equal(execFileSync('git', ['-C', remote, 'rev-parse', 'refs/heads/of/T-1']).toString().trim(), read);
  assert.notEqual(g('rev-parse', 'HEAD'), read);
  rmSync(root, { recursive: true, force: true });
});

test('the history screen asks for the whole log, never its tail', async () => {
  const seen = [];
  await screenHistory('.', [/word/], async (cmd, args, opts) => { seen.push(opts); return ''; });
  assert.deepEqual(seen, [{ whole: true }]);
});
