// The one save of a run that ends short of done (a withdrawal, heat, a pause, a wait, a cancel, a shutdown, a time limit, a crash found at
// start). It lists every changed file of the folder as it stands, commits what may be committed on the ticket's branch, copies the rest into
// the folder kept for the ticket, and reads each file back. Never `.proof/`, `.report/` or an ignored file in a commit, and never a file
// the outbound screen stops (a credential or a private word): those are copied, never committed or pushed.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RUN_FOLDERS } from '../../src/documents.mjs';
import { screenDiff } from '../../src/screen.mjs';

// Fewer deletions than this are a run's own, however small the repository.
export const MIN_GONE = 5;
export const BOARD_WIP = 'WIP: work of a run that ended before it finished';

// The old copy goes first: a read-only one (a git object) cannot be written over, so the second save of a stop failed on it.
const copyFile = (from, to) => { mkdirSync(dirname(to), { recursive: true }); rmSync(to, { force: true }); copyFileSync(from, to); };
const same = (a, b) => { try { return readFileSync(a).equals(readFileSync(b)); } catch { return false; } };
// Every file under dir, as paths relative to it.
export function filesUnder(dir, rel = '') {
  let out = [];
  try {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out = out.concat(filesUnder(dir, r)); else if (e.isFile()) out.push(r);
    }
  } catch { /* gone */ }
  return out;
}

// The whole folder of a run with no repository, copied into the kept folder and read back. Returns the entry's parts.
export function keepFolder(src, kept, { copy = copyFile } = {}) {
  const files = [];
  for (const rel of filesUnder(src)) {
    let ok = true;
    try { copy(join(src, rel), join(kept, rel)); } catch { ok = false; }
    files.push({ path: rel, where: ok && same(join(src, rel), join(kept, rel)) ? 'kept' : 'failed' });
  }
  return { head: null, files, leftOut: [], kept: files.length ? kept : null, commits: [], whole: files.every(f => f.where === 'kept') };
}

// path: the worktree. git(...args): its output as a string, failing on a non-zero exit. words(): the screen's word patterns (throws when
// the list cannot be read). kept: the folder for this run's copies. started: when the worktree was made (ms), for ignored files.
export async function saveWork({ path, git, words, kept, started = 0, copy = copyFile }) {
  const lines = async (...a) => String(await git(...a)).split('\0').filter(Boolean);
  const files = [], failed = new Set();
  const put = (p, where, extra) => files.push({ path: p, where, ...extra });

  // What git sees: tracked edits, deletions and untracked files (never the ignored ones, which include the run's own folders).
  const parts = await lines('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const changed = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2), p = parts[i].slice(3);
    if (/[RC]/.test(code)) i++; // the old name of a rename follows
    if (!RUN_FOLDERS.some(f => p === f || p.startsWith(`${f}/`))) changed.push(p);
  }
  const ignored = await lines('ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z');
  const copies = []; // [path, why] to copy into the kept folder
  const leftOut = [];
  for (const f of RUN_FOLDERS) for (const rel of filesUnder(join(path, f))) copies.push([`${f}/${rel}`, 'run folder']);
  for (const p of ignored) {
    if (RUN_FOLDERS.some(f => p === `${f}/` || p.startsWith(`${f}/`))) continue;
    if (p.endsWith('/')) { leftOut.push(p); continue; } // an ignored folder as a whole (dependencies, build output) is not work
    let at = 0; try { at = statSync(join(path, p)).mtimeMs; } catch {}
    if (at >= started) copies.push([p, 'ignored']);
  }

  // Commit what may be committed.
  const nothing = !changed.length;
  let stopped = new Set(), withheld = null, gone = 0;
  if (!nothing) {
    await git('add', '-A');
    // A folder that is half removed (its git link gone, or most of its tracked files) is not a run's deletion: commit none of it.
    const total = (await lines('ls-tree', '-r', '--name-only', '-z', 'HEAD')).length;
    gone = (await lines('diff', '--cached', '--diff-filter=D', '--name-only', '-z', '--no-renames')).length;
    const linked = existsSync(join(path, '.git'));
    if (gone && (!linked || (gone >= MIN_GONE && gone * 2 > total))) {
      withheld = { gone, total, linked };
      await git('reset', '-q');
      await git('add', '--ignore-removal', '.');
    }
    await git('reset', '-q', '--', ...RUN_FOLDERS);
    const staged = await lines('diff', '--cached', '--name-status', '-z', '--no-renames');
    const adds = []; // staged files that are not deletions
    for (let i = 0; i + 1 < staged.length; i += 2) if (staged[i] !== 'D') adds.push(staged[i + 1]);
    let list = null;
    try { list = words ? await words() : []; } catch { list = null; }
    for (const p of adds) {
      let stop = list === null;
      if (!stop) {
        try {
          const diff = String(await git('diff', '--cached', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--src-prefix=a/', '--dst-prefix=b/', '--', p));
          stop = (await screenDiff(diff, { words: list })).length > 0;
        } catch { stop = true; }
      }
      if (stop) { stopped.add(p); await git('reset', '-q', '--', p); }
    }
    if ((await lines('diff', '--cached', '--name-only', '-z')).length) await git('commit', '-q', '--no-verify', '-m', BOARD_WIP);
    for (const p of stopped) copies.push([p, 'screen']);
  }

  // Copy what the commit left out, then read every listed file back.
  const noted = await blobsSame(git, path, copies.filter(([, why]) => why === 'run folder').map(([rel]) => rel));
  for (const [rel, why] of copies) {
    // A note the saved commit already holds, with the same content, is the repository's own file: it is no note of this run.
    if (why === 'run folder' && noted.get(rel) === true) continue;
    let ok = true;
    try { copy(join(path, rel), join(kept, rel)); } catch { ok = false; }
    if (!ok || !same(join(path, rel), join(kept, rel))) failed.add(rel);
    put(rel, failed.has(rel) ? 'failed' : 'kept', { why });
  }
  const head = String(await git('rev-parse', 'HEAD')).trim();
  if (withheld) put(`not whole: ${withheld.gone} of ${withheld.total} tracked files are gone${withheld.linked ? '' : ' and the git link is gone'}`, 'failed', { why: 'no deletion was committed; the folder is kept as it is' });
  const here = await blobsSame(git, path, changed.filter(p => existsSync(join(path, p)) && !stopped.has(p)), true);
  for (const p of changed) {
    if (stopped.has(p)) continue;
    if (withheld && !existsSync(join(path, p))) continue;
    let ok;
    if (existsSync(join(path, p))) ok = here.get(p) === true;
    else ok = !(await git('cat-file', '-e', `HEAD:${p}`).then(() => true, () => false)); // a deletion is in the commit
    put(p, ok ? (existsSync(join(path, p)) ? 'commit' : 'deleted') : 'failed');
  }
  const commits = (await lines('rev-list', '-z', 'HEAD', '--not', '--remotes')).map(c => c.slice(0, 40));
  return { head, files, leftOut, kept: files.some(f => f.where === 'kept') ? kept : null, commits, whole: files.every(f => f.where !== 'failed') };
}

// blobSame for many files with two git calls for each 100 of them, not two for each file (live, 2026-12-26: the saves of stopped runs
// were a tenth of the engine's time, most of it starting git). Map path -> true when the committed copy is the file. A chunk that
// fails is read file by file, so one odd path costs only its own answer. `all`: every path is answered, else only the ones in HEAD.
async function blobsSame(git, path, paths, all = false) {
  const out = new Map();
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    try {
      const inHead = new Map();
      for (const row of String(await git('ls-tree', '-z', 'HEAD', '--', ...chunk)).split('\0').filter(Boolean)) inHead.set(row.slice(row.indexOf('\t') + 1), row.split(/\s/)[2]);
      const have = chunk.filter(p => inHead.has(p));
      const sums = have.length ? String(await git('hash-object', '--', ...have.map(p => join(path, p)))).split('\n').filter(Boolean) : [];
      if (sums.length !== have.length) throw new Error('hash count');
      have.forEach((p, k) => out.set(p, sums[k] === inHead.get(p)));
      if (all) for (const p of chunk) if (!inHead.has(p)) out.set(p, false);
    } catch {
      for (const p of chunk) out.set(p, await blobSame(git, path, p).catch(() => false));
    }
  }
  return out;
}

// The committed copy of a file is the file: git hashes it the same way the working copy would be.
async function blobSame(git, path, p) {
  const inHead = String(await git('rev-parse', `HEAD:${p}`)).trim();
  const here = String(await git('hash-object', '--', join(path, p))).trim();
  return inHead === here;
}

export const dropKept = dir => rmSync(dir, { recursive: true, force: true });

// Removes the kept folder of each ticket the callback calls over (done, cancelled or gone). `keptRoot` holds one folder for each ticket.
// Returns the ticket folders it removed. A folder of a ticket that can still start stays.
export function dropEndedKept(keptRoot, over) {
  if (!keptRoot || !existsSync(keptRoot)) return [];
  const gone = [];
  for (const name of readdirSync(keptRoot)) {
    if (!over(name)) continue;
    dropKept(join(keptRoot, name));
    gone.push(name);
  }
  return gone;
}
