// The quick pre-push check, a few seconds: the leak scan, the pull request's kind, the cell number (scripts/cell-version.mjs against the merge base), and whether each changed code file parses.
// It runs no test: CI runs them all. The scan and the kind run the gate's own code, so they fail with its message.
// Install once: git config core.hooksPath scripts/hooks   (or run `npm run prepush` by hand).
// Changed = files that differ from the merge base with origin/main, plus uncommitted and untracked files.
// The kind is read from PR_BODY, else from the branch's open pull request (gh); with neither, it is checked when the body exists.
import { existsSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { kindFault } from './pr-kind.mjs';

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

function changedFiles() {
  const base = git('merge-base', 'HEAD', 'origin/main') || 'HEAD';
  const out = [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')].join('\n');
  return [...new Set(out.split('\n').filter(Boolean))];
}

// The Shipsheet version the gate pins (the full commit in gate.yml). The push check runs that same version, so it refuses what the gate refuses.
export const shipsheetPin = (gate = null) => {
  try { return /outcome-factory\/shipsheet@([0-9a-f]{40})/.exec(gate ?? readFileSync(new URL('../.github/workflows/gate.yml', import.meta.url), 'utf8'))?.[1] ?? null; } catch { return null; } // a tree with no gate file (the push check's test tree) has no pin
};

// A copy of Shipsheet at a commit, kept in the temp folder (fetched once per commit). Returns its folder, or null when the fetch fails.
export function shipsheetDir(pin, cache = join(tmpdir(), 'of-shipsheet')) {
  const dir = join(cache, pin);
  if (existsSync(join(dir, 'src/run.mjs'))) return dir;
  const tmp = `${dir}.${process.pid}`;
  try {
    mkdirSync(tmp, { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', tmp, ...a], { stdio: 'ignore', timeout: 20000 });
    g('init', '-q'); g('fetch', '-q', '--depth', '1', 'https://github.com/outcome-factory/shipsheet.git', pin); g('checkout', '-q', 'FETCH_HEAD');
    renameSync(tmp, dir);
    return dir;
  } catch { return existsSync(join(dir, 'src/run.mjs')) ? dir : null; }
}

// Shipsheet's own check of the branch against the merge base: { ok, lines } or null when it is not run (no pin, no copy, no body and no change file).
export async function shipsheetCheck({ dir, base, body, cwd = process.cwd() }) {
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const head = git(['rev-parse', 'HEAD']).trim();
  const io = { git, read: p => (existsSync(join(cwd, p)) ? readFileSync(join(cwd, p), 'utf8') : null) };
  const event = { pull_request: { base: { sha: base }, head: { sha: head }, body: body ?? '', user: { login: 'dev', type: 'User' } } };
  const { run } = await import(pathToFileURL(join(dir, 'src/run.mjs')).href);
  // With no pull request yet, a branch that holds no change file is not judged: its description does not exist to be read.
  if (body === null && !git(['diff', '--name-only', `${base}...${head}`]).split('\n').some(f => f.startsWith('.shipsheet/changes/'))) return null;
  const r = run({ event, env: {}, io });
  return { ok: r.ok, lines: r.lines };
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
  const base = git('merge-base', 'HEAD', 'origin/main');
  // The change file, kind and note are Shipsheet's, at the version the gate pins. Without a pin or a copy of it, the old kind check stands in.
  const pin = shipsheetPin(), dir = pin && base ? shipsheetDir(pin) : null;
  if (dir) {
    const r = await shipsheetCheck({ dir, base, body });
    if (r && !r.ok) { console.error(`prepush: Shipsheet refuses this change:\n${r.lines.join('\n')}`); process.exit(1); }
    if (!r) console.log('prepush: no pull request body and no change file yet, so the change is not checked (set PR_BODY to check it)');
  } else {
    const fault = body === null ? null : kindFault(body);
    if (fault) { console.error(`prepush: ${fault}`); process.exit(1); }
    if (body === null) console.log('prepush: no pull request body yet, so its kind is not checked (set PR_BODY to check it)');
  }
  if (base && existsSync('scripts/cell-version.mjs') && run(['scripts/cell-version.mjs'], { BASE_SHA: base })) process.exit(1);
  const broken = changedFiles().filter(f => /\.m?js$/.test(f) && existsSync(f)).filter(f => run(['--check', f]));
  if (broken.length) { console.error(`prepush: these files do not parse: ${broken.join(', ')}`); process.exit(1); }
  console.log('prepush: passed; CI runs the tests');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
