import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickTests } from '../scripts/prepush.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tests = {
  'tests/core.test.mjs': "import { open } from '../src/db.mjs';",
  'tests/wiring.test.mjs': "import { open } from '../src/db.mjs';\nimport x from '../adapters/github.mjs';\njoin(root, 'bin/of.mjs')",
};
const read = f => tests[f];

test('prepush runs only the tests that import a changed module', () => {
  assert.deepEqual(pickTests(['adapters/github.mjs'], Object.keys(tests), read), ['tests/wiring.test.mjs']);
  assert.deepEqual(pickTests(['src/db.mjs'], Object.keys(tests), read), ['tests/core.test.mjs', 'tests/wiring.test.mjs']);
  assert.deepEqual(pickTests(['bin/of.mjs'], Object.keys(tests), read), ['tests/wiring.test.mjs']);
});

test('prepush runs a changed test file itself and skips docs-only changes', () => {
  assert.deepEqual(pickTests(['tests/core.test.mjs', 'README.md'], Object.keys(tests), read), ['tests/core.test.mjs']);
  assert.deepEqual(pickTests(['README.md', '.github/workflows/gate.yml'], Object.keys(tests), read), []);
});

test('prepush leaves a changed module that no test names to CI, never running the whole suite', () => {
  const all = Object.keys(tests);
  for (const changed of [['src/steps.mjs'], ['package.json']]) assert.notDeepEqual(pickTests(changed, all, read), all);
});

test('the npm package ships the engine and leaves out tests and repo scripts', () => {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const paths = pack.files.map(f => f.path);
  for (const need of ['bin/of.mjs', 'src/db.mjs', 'adapters/github.mjs', 'template/runbooks/build.json', 'LICENSE', 'README.md', 'package.json'])
    assert.ok(paths.includes(need), `missing ${need}`);
  // The engine checks a feature's note with the gate's own rules before it opens the pull request (src/steps.mjs), so those three
  // scripts ship with it; every other script stays a repository tool.
  const engineScripts = ['scripts/leak-scan.mjs', 'scripts/plain-note.mjs', 'scripts/pr-kind.mjs'];
  assert.deepEqual(paths.filter(p => p.startsWith('scripts/')).sort(), engineScripts, 'ships only the scripts the engine imports');
  assert.ok(!paths.some(p => p.startsWith('tests/') || p.startsWith('.github/')), 'ships repo-only files');
  // Every file the shipped code imports by a relative path ships too, so the installed engine never fails on a missing module.
  for (const from of paths.filter(p => p.endsWith('.mjs')))
    for (const [, spec] of readFileSync(join(root, from), 'utf8').matchAll(/(?:^|\n)\s*import\s[^'"]*?from\s+'(\.{1,2}\/[^']+)'/g)) {
      const target = join(dirname(from), spec);
      assert.ok(paths.includes(target), `${from} imports ${target}, which the package leaves out`);
    }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const home = mkdtempSync(join(tmpdir(), 'of-bin-')); // the package's bin runs: it answers its version
  assert.equal(execFileSync('node', [join(root, pkg.bin['outcome-factory']), 'version'], { encoding: 'utf8', env: { ...process.env, OF_HOME: home } }).trim(), pkg.version);
  rmSync(home, { recursive: true, force: true });
  assert.ok(pkg.engines.node && pkg.publishConfig?.access, 'engines and publishConfig are set');
});

test('each release takes the next patch after the newest tag when every merged pull request is a fix', async () => {
  const { nextVersion } = await import('../scripts/next-version.mjs');
  assert.equal(nextVersion(['v0.2.0', 'v0.3.0', 'page-20261209030721'], ['fix']), '0.3.1');
  assert.equal(nextVersion(['v0.3.9', 'v0.3.10', 'v0.3.2'], []), '0.3.11');
  assert.equal(nextVersion(['v0.3.7'], ['feature']), '0.4.0');
  assert.equal(nextVersion([], [], '0.3.0'), '0.3.0');
  assert.equal(nextVersion(['app', 'page-1'], ['fix'], '0.3.0'), '0.3.0');
});

test('an app pull request marked feature, merged after the newest engine tag, raises the next minor', async () => {
  const { nextVersion, appKinds, compactTime } = await import('../scripts/next-version.mjs');
  const since = '2026-12-11T03:12:54Z'; // the commit time of the newest engine tag, v0.4.0
  assert.equal(compactTime(since), '20261211T031254Z');
  const refs = ['refs/app-kinds/20261211T031000Z-40-feature', 'refs/app-kinds/20261211T031255Z-41-feature', 'refs/app-kinds/20261211T031300Z-42-fix', 'refs/app-kinds/junk', ''];
  assert.deepEqual(appKinds(refs, since), ['feature', 'fix']); // the feature merged before the tag is already in v0.4.0
  assert.equal(nextVersion(['v0.4.0'], ['fix', ...appKinds(refs, since)]), '0.5.0');
  assert.equal(nextVersion(['v0.4.0'], ['fix', ...appKinds(refs.slice(2), since)]), '0.4.1');
});

test('the pull request of the released commit never counts again, though GitHub stamps its merge a second late', async () => {
  const { mergedKinds, released } = await import('../scripts/next-version.mjs');
  // v0.9.0 is commit d17f at 23:53:25; its pull request #185 says merged at 23:53:26. v0.10.0 counted it and raised the minor.
  const pulls = [
    { number: 194, merged_at: '2026-12-12T00:02:49Z', updated_at: '2026-12-12T00:02:50Z', merge_commit_sha: 'f019', body: 'Kind: fix' },
    { number: 185, merged_at: '2026-12-11T23:53:26Z', updated_at: '2026-12-11T23:53:27Z', merge_commit_sha: 'd17f', body: 'Kind: feature' },
    { number: 193, merged_at: '2026-12-11T12:22:49Z', updated_at: '2026-12-11T12:22:50Z', merge_commit_sha: '6fdd', body: 'Kind: fix' }];
  const gh = a => a[1].includes('/commits/') ? 'd17f 2026-12-11T23:53:25Z\n' : JSON.stringify(pulls);
  const { sha, since } = released('o/r', '0.9.0', gh);
  assert.deepEqual({ sha, since }, { sha: 'd17f', since: '2026-12-11T23:53:25Z' });
  assert.deepEqual(mergedKinds('o/r', since, gh, sha), ['fix']);
});

test('the release workflow cuts a release on every engine merge and carries the Mac app from its own release', () => {
  const wf = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  for (const p of ['src/**', 'bin/**', 'adapters/**', 'template/**', 'schemas/**', 'package.json']) assert.ok(wf.includes(p), `release.yml does not watch ${p}`);
  assert.match(wf, /scripts\/next-version\.mjs/);
  assert.doesNotMatch(wf, /ALSO_TOKEN|APP_READ_TOKEN|--also/, 'the release reads the app kinds from refs here, with no app token');
  assert.match(wf, /gh release download app /);
});

// The files the notes build reads: the modules scripts/release-notes.mjs imports (followed through), the files they open
// next to themselves, the schemas, and each picture a note rewrite links. A change to any of them must start a release,
// or the published feed lags main (the 0.9.0 picture and steps waited on a release nobody started).
function notesInputs(read = f => readFileSync(join(root, f), 'utf8')) {
  const seen = new Set(), todo = ['scripts/release-notes.mjs'];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const text = read(f), at = dirname(f);
    for (const m of text.matchAll(/(?:from\s+|new URL\()\s*'(\.\.?\/[^']+)'/g)) {
      const p = join(at, m[1]);
      if (p.endsWith('.mjs')) todo.push(p); else seen.add(p);
    }
  }
  const rewrites = JSON.parse(read('scripts/note-rewrites.json')).rewrites;
  return [...seen, 'schemas/notes.json', ...rewrites.map(r => r.picture).filter(Boolean)];
}
const pushPaths = wf => /^\s+RELEASE_PATHS: '([^']*)'/m.exec(wf)[1].split(' ');
const glob = g => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')}$`);

test('a change to any file the notes build reads starts a release', () => {
  const paths = pushPaths(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')).map(glob);
  const inputs = notesInputs();
  for (const need of ['scripts/note-rewrites.json', 'scripts/pr-kind.mjs', 'src/update.mjs', 'docs/design/illustrations/stop-sign.svg'])
    assert.ok(inputs.includes(need), `the notes build input list misses ${need}`);
  const unwatched = inputs.filter(f => !paths.some(p => p.test(f)));
  assert.deepEqual(unwatched, [], `release.yml push paths miss files the notes build reads: ${unwatched.join(', ')}`);
});

test('a release waits for the gate on the same commit and runs no test suite itself', () => {
  const wf = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  assert.match(wf, /workflow_run: \{ workflows: \[gate\], types: \[completed\], branches: \[main\] \}/);
  assert.match(wf, /RELEASE_SHA: \$\{\{ github\.event\.workflow_run\.head_sha/, 'the release is built from the commit the gate ran on');
  assert.match(wf, /ref: '\$\{\{ env\.RELEASE_SHA \}\}'/);
  assert.match(wf, /^\s+if: .*workflow_run\.conclusion == 'success'/m, 'a red or cancelled gate skips the release');
  assert.doesNotMatch(wf, /macos|npm test|scripts\/test\.mjs|\bmac:/, 'the suite runs in the gate only');
  assert.doesNotMatch(wf, /GITHUB_SHA/, 'no step uses the latest main commit in place of the gated one');
});

test('a pull request merged after the commit being released is in neither its version nor its notes, and in the next release once', async () => {
  const { mergedPulls, mergedKinds, released } = await import('../scripts/next-version.mjs');
  // v0.140.0 is commit c1 at 02:45; pull request 1433 merged at 03:02, while the gate ran, so c1 does not hold it.
  const pulls = [
    { number: 1433, merged_at: '2026-12-26T03:02:26Z', updated_at: '2026-12-26T03:02:27Z', merge_commit_sha: 'c2', body: 'Kind: feature' },
    { number: 1432, merged_at: '2026-12-26T02:44:00Z', updated_at: '2026-12-26T02:44:01Z', merge_commit_sha: 'c1', body: 'Kind: fix' },
    { number: 1431, merged_at: '2026-12-26T02:30:00Z', updated_at: '2026-12-26T02:30:01Z', merge_commit_sha: 'c0', body: 'Kind: fix' }];
  const gh = a => a[1].includes('/commits/') ? 'c0 2026-12-26T02:20:00Z\n' : JSON.stringify(pulls);
  const holds = held => sha => held.includes(sha);
  const first = mergedPulls('o/r', '2026-12-26T02:20:00Z', gh, null, holds(['c0', 'c1']));
  assert.deepEqual(first.map(p => p.number), [1432, 1431]);
  assert.deepEqual(mergedKinds('o/r', '2026-12-26T02:20:00Z', gh, null, holds(['c0', 'c1'])), ['fix', 'fix'], 'the later feature does not raise the version');
  // The next release, from commit c2 and the tag of c1: 1433 counts, and nothing before is counted twice.
  const second = mergedPulls('o/r', '2026-12-26T02:45:00Z', gh, 'c1', holds(['c0', 'c1', 'c2']));
  assert.deepEqual(second.map(p => p.number), [1433]);
  assert.deepEqual([...first, ...second].map(p => p.number).sort(), [1431, 1432, 1433], 'each is in exactly one release');
  assert.equal(released('o/r', '0.140.0', gh).sha, 'c0');
});
