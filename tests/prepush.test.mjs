// The push check refuses, before the push, what the gate would refuse, in the gate's own words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { shipsheetPin, shipsheetDir, shipsheetCheck } from '../scripts/prepush.mjs';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The relative imports of a file, as paths of the real tree.
const importsOf = (rel, from) => [...readFileSync(join(from, rel), 'utf8').matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+'(\.{1,2}\/[^']+)'/g)].map(m => join(dirname(rel), m[1]));
// The files an entry script needs: itself and every module it imports, found by walking the imports. A module the real tree
// lacks makes readFileSync throw, so a broken import fails the test loudly and is never skipped.
export function needed(entry, from = root) {
  const seen = new Set(), todo = [entry];
  if (entry === 'scripts/prepush.mjs') todo.push('scripts/leak-scan.mjs'); // the push check runs the leak scan as a child process, so no import shows it
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...importsOf(f, from));
  }
  return [...seen].sort();
}

// A small git repository with no remote that holds only what the push check needs (its scripts and the modules they import)
// and one made-up test, so the check sees nothing else of the real tree: a hit planted there cannot come from another file.
function clone(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-prepush-'));
  const files = { ...Object.fromEntries(needed('scripts/prepush.mjs').map(f => [f, readFileSync(join(root, f), 'utf8')])),
    'tests/made-up.test.mjs': "import { test } from 'node:test';\ntest('made up', () => {});\n", ...extra };
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, dirname(f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'made-up tree');
  return dir;
}
// The push check's own test run reports to itself, not to this runner (NODE_TEST_CONTEXT would send it here).
const env = body => { const e = { ...process.env, PR_BODY: body }; delete e.NODE_TEST_CONTEXT; return e; };
const prepush = (cwd, body) => spawnSync(process.execPath, ['scripts/prepush.mjs'], { cwd, encoding: 'utf8', env: env(body) });

test('the push check holds no old kind check: with no pinned Shipsheet step it says the change is not checked and passes', () => {
  const dir = clone();
  try {
    const r = prepush(dir, 'Closes nothing\n\nBuilt by hand.');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pinned Shipsheet step is not available here/);
    assert.doesNotMatch(readFileSync(join(root, 'scripts/prepush.mjs'), 'utf8'), /kind(?:Fault|Of)|names no kind/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// An address no real file holds, built from pieces so this file holds none itself.

test('the push check runs no test and refuses a changed file that does not parse', () => {
  const dir = clone();
  try {
    writeFileSync(join(dir, 'tests/made-up.test.mjs'), "throw new Error('a test ran');\n");
    assert.equal(prepush(dir, 'Kind: fix').status, 0);
    writeFileSync(join(dir, 'broken.mjs'), 'const = 1;\n');
    const r = prepush(dir, 'Kind: fix');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /do not parse: broken\.mjs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the push check refuses a branch that changes the cell image files without raising the cell number', () => {
  const real = f => readFileSync(join(root, f), 'utf8');
  const dir = clone({ 'scripts/cell-version.mjs': real('scripts/cell-version.mjs'), 'cell/VERSION': '7\n', 'cell/Dockerfile': 'FROM made-up\n' });
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { stdio: 'ignore' });
  try {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(dir, 'cell/Dockerfile'), 'FROM made-up-two\n');
    git('commit', '-qam', 'change the image');
    const r = prepush(dir, 'Kind: fix');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cell\/VERSION is still 7/);
    writeFileSync(join(dir, 'cell/VERSION'), '8\n');
    git('commit', '-qam', 'raise the number');
    assert.equal(prepush(dir, 'Kind: fix').status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the push check test tree holds only the push check and what it imports, so no other file can fail it', () => {
  const dir = clone();
  try {
    const held = execFileSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
    assert.deepEqual(held, [...needed('scripts/prepush.mjs'), 'tests/made-up.test.mjs'].sort());
    for (const f of ['tests/repo-sync.test.mjs', 'tests/core.test.mjs', 'src/db.mjs']) assert.ok(!held.includes(f), f);
    assert.ok(held.includes('scripts/leak-scan.mjs'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a module the push check imports that the real tree lacks fails the test loudly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-needed-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts/a.mjs'), "import { x } from './gone.mjs';\n");
    assert.throws(() => needed('scripts/a.mjs', dir), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the pack job of the gate has no leak scan of its own, and repo-checks runs Spillproof', () => {
  const gate = readFileSync(join(root, '.github/workflows/gate.yml'), 'utf8');
  const pack = gate.slice(gate.indexOf('\n  pack:'), gate.indexOf('\n  # One stable check name'));
  assert.doesNotMatch(pack, /leak-scan/);
  const checks = readFileSync(join(root, '.github/workflows/repo-checks.yml'), 'utf8');
  assert.match(checks, /oficiallyAkshay\/spillproof@[0-9a-f]{40}/);
});

// Shipsheet checks the pull request in the gate and in the push check, at one pinned version.
test('the gate, the release and the push check use one Shipsheet commit, and the gate calls it in mode check', () => {
  const gate = readFileSync(join(root, '.github/workflows/gate.yml'), 'utf8'), release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  const pin = shipsheetPin();
  assert.match(pin, /^[0-9a-f]{40}$/);
  assert.equal(/outcome-factory\/shipsheet@([0-9a-f]{40})/.exec(release)[1], pin);
  assert.match(gate, new RegExp(`outcome-factory/shipsheet@${pin}\\n\\s+with:\\n\\s+mode: check`));
  assert.match(gate, /change:\n\s+if: github\.event_name == 'pull_request'/);
  assert.match(gate, /needs: \[scope, test, test-mac, pack, change\]/);
  assert.doesNotMatch(gate, /note-check\.mjs/, 'the gate no longer calls the old note scripts');
});

// A small repository: main holds the settings, the branch changes one shipped file and adds what the case gives.
function branchWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'of-shipsheet-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, '.shipsheet/changes'), { recursive: true }); mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, '.shipsheet/settings.json'), JSON.stringify({ writing: 'default', pictures: 'default' }));
  writeFileSync(join(dir, 'src/a.mjs'), 'export const a = 1;\n');
  git('add', '-A'); git('commit', '-q', '-m', 'main');
  const base = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'src/a.mjs'), 'export const a = 2;\n');
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  git('add', '-A'); git('commit', '-q', '-m', 'change');
  return { dir, base };
}

test('Shipsheet at the pin fails a bad change file and passes the old description lines, a good change file and a fix', async t => {
  const sheet = shipsheetDir(shipsheetPin());
  if (!sheet) return t.skip('Shipsheet cannot be fetched here');
  const cases = [
    ['a bad change file', { '.shipsheet/changes/x.md': '---\nkind: wish\n---\nText.\n' }, '', false],
    ['a feature with no picture', { '.shipsheet/changes/x.md': '---\nkind: feature\ntitle: Export a board\nsentence: Export a board as CSV from its menu.\n---\nText.\n' }, '', false],
    ['no change file and no description line', {}, 'Built by hand.', false],
    ['the old description lines', {}, 'Kind: fix', true],
    ['a fix change file', { '.shipsheet/changes/x.md': '---\nkind: fix\n---\nDeveloper text.\n' }, '', true],
  ];
  for (const [name, files, body, ok] of cases) {
    const { dir, base } = branchWith(files);
    try { assert.equal((await shipsheetCheck({ dir: sheet, base, body, cwd: dir })).ok, ok, name); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const { dir, base } = branchWith({});
  try { assert.equal(await shipsheetCheck({ dir: sheet, base, body: null, cwd: dir }), null, 'no body and no change file: not judged yet'); } finally { rmSync(dir, { recursive: true, force: true }); }
});
