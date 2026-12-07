// The quick pre-push check: the leak scan, then only the tests that touch what this branch changed.
// Install once: git config core.hooksPath scripts/hooks   (or run `npm run prepush` by hand).
// Changed = files that differ from the merge base with origin/main, plus uncommitted and untracked files.
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CODE = /^(src|adapters|bin)\/.+\.mjs$/;
const ENGINE = /^(src|adapters|bin|template|schemas)\/|^package\.json$/;

// Which test files to run for a list of changed paths.
// A changed test runs itself; a changed module runs every test that names it;
// a changed engine file that no test names runs the whole suite; anything else (docs, CI) runs nothing.
export function pickTests(changed, testFiles, read) {
  const picked = new Set();
  for (const f of changed) {
    if (testFiles.includes(f)) { picked.add(f); continue; }
    if (!ENGINE.test(f)) continue;
    const users = CODE.test(f) ? testFiles.filter(t => read(t).includes(f)) : [];
    if (!users.length) return [...testFiles];
    users.forEach(t => picked.add(t));
  }
  return testFiles.filter(t => picked.has(t));
}

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

function changedFiles() {
  const base = git('merge-base', 'HEAD', 'origin/main') || 'HEAD';
  const out = [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')].join('\n');
  return [...new Set(out.split('\n').filter(Boolean))];
}

function main() {
  const run = args => spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1;
  if (run(['scripts/leak-scan.mjs'])) process.exit(1);
  const testFiles = readdirSync('tests').filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`).sort();
  const picked = pickTests(changedFiles(), testFiles, f => readFileSync(f, 'utf8'));
  if (!picked.length) { console.log('prepush: no engine change, no tests to run'); return; }
  console.log(`prepush: ${picked.length} of ${testFiles.length} test files`);
  process.exit(run(['--no-warnings', '--test', ...picked]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
