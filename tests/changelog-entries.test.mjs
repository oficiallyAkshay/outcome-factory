import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each changelog entry is its own file in docs/changes/, so two pull requests that each add one share no line and merge
// one after the other with no resolution. The list in docs/changelog.md is closed.
const root = fileURLToPath(new URL('..', import.meta.url));
const CLOSED = 256; // the bullet lines of "## Next" when the list closed
const NAME = /^(\d{4})-(\d{2})-(\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

const nextLines = (text) => {
  const at = text.indexOf('\n## Next\n'), end = text.indexOf('\n## ', at + 1);
  return text.slice(at, end).split('\n').filter((l) => l.startsWith('- '));
};

test('the changelog list is closed: a new entry is a file in docs/changes/, never a line in docs/changelog.md', () => {
  const text = readFileSync(join(root, 'docs/changelog.md'), 'utf8');
  const n = nextLines(text).length;
  assert.ok(n <= CLOSED, `docs/changelog.md has ${n - CLOSED} new line(s) under "## Next". Put each in its own file in docs/changes/ (see docs/changes/README.md) and take it out of docs/changelog.md.`);
  assert.match(text, /\]\(changes\/\)/, 'the changelog points to docs/changes/');
});

test('each entry file has a dated name and holds one paragraph with no heading or bullet', () => {
  const dir = join(root, 'docs/changes');
  const files = readdirSync(dir).filter((f) => f !== 'README.md');
  assert.ok(files.length > 0);
  for (const f of files) {
    const m = NAME.exec(f);
    assert.ok(m, `docs/changes/${f}: name it <YYYY-MM-DD>-<lowercase-words>.md`);
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
    assert.equal(d.toISOString().slice(0, 10), `${m[1]}-${m[2]}-${m[3]}`, `docs/changes/${f}: not a real date`);
    const body = readFileSync(join(dir, f), 'utf8').trim();
    assert.ok(body.length > 0, `docs/changes/${f} is empty`);
    assert.doesNotMatch(body, /^(?:#|- )/m, `docs/changes/${f}: write the entry as a paragraph, with no heading or leading "- "`);
    assert.doesNotMatch(body, /\n\s*\n/, `docs/changes/${f}: one entry is one paragraph`);
  }
});

test('two pull requests that each add an entry file merge into main one after the other with no conflict', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'of-changes-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { cwd: tmp, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(tmp, 'docs'));
  cpSync(join(root, 'docs/changelog.md'), join(tmp, 'docs/changelog.md'));
  cpSync(join(root, 'docs/changes'), join(tmp, 'docs/changes'), { recursive: true });
  git('add', '.'); git('commit', '-q', '-m', 'base');
  for (const [branch, file] of [['a', '2026-12-14-first-fix.md'], ['b', '2026-12-14-second-fix.md']]) {
    git('checkout', '-q', '-b', branch, 'main');
    writeFileSync(join(tmp, 'docs/changes', file), `The ${branch} change.\n`);
    git('add', '.'); git('commit', '-q', '-m', branch);
  }
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'a');
  git('merge', '-q', '--no-ff', '--no-edit', 'b'); // throws on a conflict
  assert.deepEqual(readdirSync(join(tmp, 'docs/changes')).filter((f) => f.endsWith('-first-fix.md') || f.endsWith('-second-fix.md')), ['2026-12-14-first-fix.md', '2026-12-14-second-fix.md']);

  // The old way, a line each at the top of the list, conflicts on the second merge.
  for (const branch of ['c', 'd']) {
    git('checkout', '-q', '-b', branch, 'main');
    const p = join(tmp, 'docs/changelog.md');
    writeFileSync(p, readFileSync(p, 'utf8').replace('\n- ', `\n- The ${branch} change.\n- `));
    git('commit', '-q', '-am', branch);
  }
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'c');
  assert.throws(() => git('merge', '-q', '--no-ff', '--no-edit', 'd'));
});
