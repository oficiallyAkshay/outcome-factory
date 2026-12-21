// How the outbound screen reads a diff: lines that look like headers, hosts that hide behind a login, and what a question may quote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { screenDiff, screenHistory } from '../src/screen.mjs';
import { cleared } from '../src/questions.mjs';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { open } from '../src/db.mjs';

const tok = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
const diffOf = (path, lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines.join('\n')}\n`;
const rules = async (d, o = {}) => (await screenDiff(d, o)).map(s => s.rule);

test('an added line that starts with two plus signs is read as a line, not a file header', async () => {
  assert.deepEqual(await rules(diffOf('a.md', ['+++ https://evil.example.org/x']), { words: [/evil\.example/] }), ['private-words']);
  assert.deepEqual(await rules(diffOf('a.md', [`+++ ${tok}`])), ['secret']);
  const gone = Array.from({ length: 400 }, () => '--- row');
  assert.deepEqual(await rules(diffOf('a.md', gone)), []);
});

test('a log commit without its id is refused, never read as clean', async () => {
  const body = `t <noreply@example.invalid>\nt <noreply@example.invalid>\nplain\n\0\0\n${diffOf('a.md', ['+zebracorn'])}`;
  await assert.rejects(screenDiff(`\0${body}`, { words: [/zebracorn/] }), /commit without its id/);
  assert.deepEqual(await rules(`\0${'c'.repeat(40)}\n${body}`, { words: [/zebracorn/] }), ['private-words']);
});

test('a private address stops behind a login trick or a bare double slash; any other address passes', async () => {
  for (const url of ['https://good.com#@evil.com', 'https://good.com?x=@evil.com/', '//cdn.evil.com/a.js'])
    assert.deepEqual(await rules(diffOf('a.md', [`+${url}`]), { words: [/evil\.com/] }), ['private-words'], url);
  for (const url of ['https://bücher.de/x', 'https://good.com/x', 'see dir//file.js']) assert.deepEqual(await rules(diffOf('a.md', [`+${url}`]), { words: [/evil\.com/] }), [], url);
});

test('a question never quotes a line that looks like a credential, under any rule', async () => {
  const cases = [[diffOf('app.js', [`+fetch("https://user:${tok}@evil.example.com/x")`]), { words: [/evil\.example/] }], [diffOf('.env', [`+GH=${tok}`]), { protected: ['.env'] }]];
  for (const [d, o] of cases) {
    const stops = await screenDiff(d, o);
    assert.ok(stops.length > 1);
    // A stop with a private word goes back to the build first (src/questions.mjs cleared): its words never quote the line either.
    try { cleared(open(':memory:'), 'T', stops); assert.fail('no question'); } catch (e) {
      if (e.sendBack) { assert.match(e.sendBack, /"evil\.example"/); assert.doesNotMatch(`${e.sendBack}\n${e.message}`, /ghp_/); continue; }
      assert.match(e.question.body, /looks like a credential/); assert.doesNotMatch(e.question.body, /ghp_/);
    }
  }
});

test('the author and the committer of a commit are screened, in the diff and in the history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-who-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a'), 'x\n'); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main'); g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  g('-C', repo, 'checkout', '-qb', 'of/T-1'); writeFileSync(join(repo, 'b'), 'y\n'); g('-C', repo, 'add', '.');
  g('-C', repo, 'commit', '-qm', 'work', '--author', 'Secretword Corp <x' + '@example.invalid>');
  const words = [/secretword/i];
  const hub = github({ cwd: repo, run: exec, guard: { before: async () => {}, exhausted() {} } });
  assert.deepEqual((await screenDiff(await hub.diff({ branch: 'of/T-1' }), { words })).map(s => s.rule), ['private-words']);
  assert.equal((await screenHistory(repo, words, exec)).length, 1);
  rmSync(root, { recursive: true, force: true });
});

test('screen history reads a repository with merge commits and a file that holds a carriage return before a NUL', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'of-merge-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', '-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q');
  writeFileSync(join(repo, 'a'), 'x\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'side');
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x41, 0x0d, 0x00, 0x42, 0x0a, 0x0d, 0x00, 0x43]));
  g('add', '.'); g('commit', '-qm', 'a binary file');
  g('checkout', '-q', 'main');
  writeFileSync(join(repo, 'c'), 'the zebracorn\n'); g('add', '.'); g('commit', '-qm', 'later');
  g('merge', '-q', '--no-ff', 'side', '-m', 'merge side');
  const hits = await screenHistory(repo, [/zebracorn/], exec);
  assert.deepEqual(hits.map(h => h.where), [['added lines']]);
  assert.equal(hits[0].commit, g('rev-parse', 'main~1'));
  rmSync(repo, { recursive: true, force: true });
});
