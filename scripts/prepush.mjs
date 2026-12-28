// The quick pre-push check, a few seconds: the leak scan, the pull request's kind, the cell number (scripts/cell-version.mjs against the merge base), and whether each changed code file parses.
// It runs no test: CI runs them all. The scan and the kind run the gate's own code, so they fail with its message.
// Install once: git config core.hooksPath scripts/hooks   (or run `npm run prepush` by hand).
// Changed = files that differ from the merge base with origin/main, plus uncommitted and untracked files.
// The kind is read from PR_BODY, else from the branch's open pull request (gh); with neither, it is checked when the body exists.
import { existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { kindFault } from './pr-kind.mjs';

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
  const run = (args, env) => spawnSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1;
  if (run(['scripts/leak-scan.mjs'])) process.exit(1);
  const body = prBody();
  const fault = body === null ? null : kindFault(body);
  if (fault) { console.error(`prepush: ${fault}`); process.exit(1); }
  if (body === null) console.log('prepush: no pull request body yet, so its kind is not checked (set PR_BODY to check it)');
  const base = git('merge-base', 'HEAD', 'origin/main');
  if (base && existsSync('scripts/cell-version.mjs') && run(['scripts/cell-version.mjs'], { BASE_SHA: base })) process.exit(1);
  const broken = changedFiles().filter(f => /\.m?js$/.test(f) && existsSync(f)).filter(f => run(['--check', f]));
  if (broken.length) { console.error(`prepush: these files do not parse: ${broken.join(', ')}`); process.exit(1); }
  console.log('prepush: passed; CI runs the tests');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
