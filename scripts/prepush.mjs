// The quick pre-push check: the leak scan, the pull request's kind, then only the tests that touch what this branch changed.
// Each runs the gate's own code, so it fails with the message the gate gives.
// Install once: git config core.hooksPath scripts/hooks   (or run `npm run prepush` by hand).
// Changed = files that differ from the merge base with origin/main, plus uncommitted and untracked files.
// The kind is read from PR_BODY, else from the branch's open pull request (gh); with neither, it is checked when the body exists.
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { kindFault } from './pr-kind.mjs';
import { runTests } from './test.mjs';

const CODE = /^(src|adapters|bin)\/.+\.mjs$/;
const ENGINE = /^(src|adapters|bin|template|schemas)\/|^package\.json$/;
// A test that reads the whole tree, not one module: the README size line counts every engine file, so any change can move it.
const WHOLE = ['tests/doc-facts.test.mjs'];

// Which test files to run for a list of changed paths.
// A changed test runs itself; a changed module runs every test that names it;
// a changed engine file that no test names runs the whole suite; any change runs the tests that read the whole tree.
export function pickTests(changed, testFiles, read) {
  const picked = new Set(changed.length ? WHOLE : []);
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

// The body the gate check reads: PR_BODY, else the open pull request of this branch, else null (no pull request yet).
function prBody() {
  if (process.env.PR_BODY !== undefined) return process.env.PR_BODY;
  try { return execFileSync('gh', ['pr', 'view', '--json', 'body', '-q', '.body'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}

async function main() {
  const run = args => spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1;
  if (run(['scripts/leak-scan.mjs'])) process.exit(1);
  const body = prBody();
  const fault = body === null ? null : kindFault(body);
  if (fault) { console.error(`prepush: ${fault}`); process.exit(1); }
  if (body === null) console.log('prepush: no pull request body yet, so its kind is not checked (set PR_BODY to check it)');
  const testFiles = readdirSync('tests').filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`).sort();
  const picked = pickTests(changedFiles(), testFiles, f => readFileSync(f, 'utf8'));
  if (!picked.length) { console.log('prepush: no engine change, no tests to run'); return; }
  console.log(`prepush: ${picked.length} of ${testFiles.length} test files`);
  process.exit(await runTests(picked));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
