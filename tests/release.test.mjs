import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the npm package ships the engine and leaves out tests and repo scripts', () => {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const paths = pack.files.map(f => f.path);
  for (const need of ['bin/of.mjs', 'src/db.mjs', 'adapters/github.mjs', 'template/runbooks/build.json', 'LICENSE', 'README.md', 'package.json'])
    assert.ok(paths.includes(need), `missing ${need}`);
  // The engine checks a feature's note with the gate's own rules before it opens the pull request (src/steps.mjs), so those three
  // scripts ship with it, and scripts/chrome.mjs finds the Chrome that loads a kept page and runs the planted page press; every other script stays a repository tool.
  const engineScripts = ['scripts/chrome.mjs', 'scripts/leak-scan.mjs', 'scripts/plain-note.mjs', 'scripts/pr-kind.mjs'];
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

test('the pull request of the released commit never counts again, though GitHub stamps its merge a second late', async () => {
  const { mergedPulls, released } = await import('../scripts/release-tags.mjs');
  // v0.9.0 is commit d17f at 23:53:25; its pull request #185 says merged at 23:53:26. v0.10.0 counted it and raised the minor.
  const pulls = [
    { number: 194, merged_at: '2026-12-12T00:02:49Z', updated_at: '2026-12-12T00:02:50Z', merge_commit_sha: 'f019', body: 'Kind: fix' },
    { number: 185, merged_at: '2026-12-11T23:53:26Z', updated_at: '2026-12-11T23:53:27Z', merge_commit_sha: 'd17f', body: 'Kind: feature' },
    { number: 193, merged_at: '2026-12-11T12:22:49Z', updated_at: '2026-12-11T12:22:50Z', merge_commit_sha: '6fdd', body: 'Kind: fix' }];
  const gh = a => a[1].includes('/commits/') ? 'd17f 2026-12-11T23:53:25Z\n' : JSON.stringify(pulls);
  const { sha, since } = released('o/r', '0.9.0', gh);
  assert.deepEqual({ sha, since }, { sha: 'd17f', since: '2026-12-11T23:53:25Z' });
  assert.deepEqual(mergedPulls('o/r', since, gh, sha).map(p => p.number), [194]);
});

test('the release workflow cuts a release on every engine merge and carries the Mac app from its own release', () => {
  const wf = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  for (const p of ['src/**', 'bin/**', 'adapters/**', 'template/**', 'schemas/**', 'package.json']) assert.ok(wf.includes(p), `release.yml does not watch ${p}`);
  assert.match(wf, /scripts\/release-scope\.mjs/);
  assert.doesNotMatch(wf, /ALSO_TOKEN|APP_READ_TOKEN|--also/, 'the release reads the app kinds from refs here, with no app token');
  assert.match(wf, /gh release download app /);
});

// The files the notes build reads: the modules scripts/release-switch.mjs imports (followed through), the files they open
// next to themselves, and the schemas. A change to any of them must start a release,
// or the published feed lags main (the 0.9.0 picture and steps waited on a release nobody started).
function notesInputs(read = f => readFileSync(join(root, f), 'utf8')) {
  const seen = new Set(), todo = ['scripts/release-switch.mjs'];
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
  return [...seen, 'schemas/notes.json'];
}
const pushPaths = wf => /^\s+RELEASE_PATHS: '([^']*)'/m.exec(wf)[1].split(' ');
const glob = g => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')}$`);

test('a change to any file the notes build reads starts a release', () => {
  const paths = pushPaths(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')).map(glob);
  const inputs = notesInputs();
  for (const need of ['scripts/release-tags.mjs', 'scripts/pr-kind.mjs', 'src/update.mjs'])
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
  const { mergedPulls, released } = await import('../scripts/release-tags.mjs');
  // v0.140.0 is commit c1 at 02:45; pull request 1433 merged at 03:02, while the gate ran, so c1 does not hold it.
  const pulls = [
    { number: 1433, merged_at: '2026-12-26T03:02:26Z', updated_at: '2026-12-26T03:02:27Z', merge_commit_sha: 'c2', body: 'Kind: feature' },
    { number: 1432, merged_at: '2026-12-26T02:44:00Z', updated_at: '2026-12-26T02:44:01Z', merge_commit_sha: 'c1', body: 'Kind: fix' },
    { number: 1431, merged_at: '2026-12-26T02:30:00Z', updated_at: '2026-12-26T02:30:01Z', merge_commit_sha: 'c0', body: 'Kind: fix' }];
  const gh = a => a[1].includes('/commits/') ? 'c0 2026-12-26T02:20:00Z\n' : JSON.stringify(pulls);
  const holds = held => sha => held.includes(sha);
  const first = mergedPulls('o/r', '2026-12-26T02:20:00Z', gh, null, holds(['c0', 'c1']));
  assert.deepEqual(first.map(p => p.number), [1432, 1431]);
  // The next release, from commit c2 and the tag of c1: 1433 counts, and nothing before is counted twice.
  const second = mergedPulls('o/r', '2026-12-26T02:45:00Z', gh, 'c1', holds(['c0', 'c1', 'c2']));
  assert.deepEqual(second.map(p => p.number), [1433]);
  assert.deepEqual([...first, ...second].map(p => p.number).sort(), [1431, 1432, 1433], 'each is in exactly one release');
  assert.equal(released('o/r', '0.140.0', gh).sha, 'c0');
});
