// The files of a run that git does not hold, taken along to another machine. A run's pictures and reports (.report/, lifted off the
// branch by ./remote.mjs liftPictures) and the files a person attached (.of-attachments/, src/attachment-files.mjs) sit in the run's
// folder on the engine machine, hidden from git. A job on another machine works in a checkout of the branch, which never holds them,
// so a step that reads them stayed on the engine machine: such runs held every local slot while the other places stood free.
// Before the step is sent the engine puts those files in one commit and pushes it to a ref of the run outside refs/heads/, so no
// branch, pull request or check ever sees it. In the repository's own remote the commit sits on top of main: a push screen may
// refuse, in a public repository, a commit whose history does not start where main's does. Another repository gets a commit with
// no parent, so it never receives this one's history. The tree holds only the files in both cases. The job's brief names the ref and the two commands that bring the
// files into the checkout at the same paths. The ticket branch is never touched: a job there cannot rewrite it, and a commit of
// these files on it would reach the pull request. The ref is deleted when its run has ended (sweep).
import { readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { patterns, screenText } from '../../src/screen.mjs';

export const CARRIED_MARK = 'of: carried files';
export const CARRIED_MAX = 100 * 1024 * 1024; // bytes one step takes along; a larger set stays on the engine machine
export const CARRIED = 'carried:'; // carried:<run id> = { ref, tree, repo, at }
export const carriedRef = branch => `refs/of/carried/${branch}`;
const WHO = ['-c', 'user.name=Outcome Factory', '-c', 'user.email=noreply@outcome-factory.invalid', '-c', 'commit.gpgsign=false'];
const literal = p => `:(literal)${p}`;

// An HTML page of .report/ is text, so it is screened before it goes: a credential shape, a secret value read for a run (`held`)
// and, for a public place, a private word (`words`) stop it. A picture or a font inside the page is not read, as no picture file is.
export const PAGE = /\.html$/i;
// The stylesheets, scripts and other text of a drawing are screened as its pages are; a picture or a font is not read.
const BINARY = /\.(?:png|jpe?g|gif|webp|woff2?|ttf|otf)$/i;
const screened = p => PAGE.test(p) || (p.startsWith('.report/design/') && !BINARY.test(p));
const INLINE = /data:(?:image|font)\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g;

// The top folders of the paths, for the brief: the commit holds nothing else, so a folder names exactly its carried files.
export const topFolders = paths => [...new Set(paths.map(p => String(p).split('/')[0]))].sort();

// Where a run's files may go: the repository's own remote when it is private; else the one private repository the settings name
// (adapters.agent.carryRepo), by its address. A public repository holds them only when the set is the run's own pictures and reports
// (`pictures`): they sit in the hidden ref until the run ends, readable by anyone meanwhile, and the owner chose that so such a step
// runs on any machine. A file a person attached never goes to a public repository: with no private place the step stays on the
// engine machine. closed(slug): is that repository private, read now? Returns the remote to push to and to fetch from, or null.
export async function carryTarget({ own, closed, carryRepo, at = 'origin', pictures = false }) {
  const yes = async slug => { try { return await closed(slug) === true; } catch { return false; } };
  if (await yes(own)) return at;
  if (carryRepo && carryRepo !== own && await yes(carryRepo)) return `https://github.com/${carryRepo}.git`;
  return pictures && own ? at : null;
}

// Which of a run's hidden files go along. A design run that redraws keeps one folder for each round (.report/design3 ... design19), and
// every old round going along made the set pass CARRIED_MAX, so the step waited for a slot of this machine (live, 2026-12-29: 19 rounds,
// 212 MB; the current drawings were 3 MB). Taken: each file the text names (`named`: the stored step outputs and the current
// instruction, searched for the path) and the newest round of each numbered folder, with every file in no numbered folder. Older rounds
// stay here. Still over `max`: the oldest rounds go first; a named file never does. Returns { take, left } (paths).
export const ROUND = /^(.*?\/[A-Za-z_-]*?)(\d+)(?=\/)/;
export function chooseCarried({ paths, dir, named = '', max = CARRIED_MAX, size = p => { try { return statSync(join(dir, p)).size; } catch { return 0; } } }) {
  const list = [...new Set(paths)].sort(), text = String(named), isNamed = p => text.includes(p);
  // A screen's folder in .report/design/ may end in a number (option-2): it is a screen, not a round.
  const round = p => { const m = p.startsWith('.report/design/') ? null : ROUND.exec(p); return m ? { key: m[1], n: Number(m[2]) } : null; };
  const newest = new Map();
  for (const p of list) { const r = round(p); if (r) newest.set(r.key, Math.max(newest.get(r.key) ?? -1, r.n)); }
  const take = [], left = [];
  for (const p of list) { const r = round(p); (isNamed(p) || !r || newest.get(r.key) === r.n ? take : left).push(p); }
  let total = take.reduce((n, p) => n + size(p), 0);
  const order = take.filter(p => !isNamed(p)).sort((a, b) => (round(a)?.n ?? Infinity) - (round(b)?.n ?? Infinity));
  for (const p of order) {
    if (total <= max) break;
    total -= size(p); take.splice(take.indexOf(p), 1); left.push(p);
  }
  return { take, left: left.sort() };
}

// What the job is told. `at`: the name of the remote in its checkout (origin). `not`: folders a helper of this job already brought in
// and drew again, so the commands leave them as they are.
export const carriedNote = (ref, paths, at = 'origin', left = [], not = []) => {
  const want = paths.filter(p => !not.some(d => p.startsWith(`${d}/`)));
  if (!want.length) return '';
  const folders = topFolders(want), skip = not.filter(d => folders.includes(d.split('/')[0]));
  return `\nFiles of this run that git does not hold are ready for you: ${want.length === 1 ? want[0] : `${want.length} files in ${folders.join(' and ')}`}. ` +
    `Before you read one of them, bring them into your working folder with these two commands, from its top folder: \`git fetch -q ${at} ${ref}\` and then \`git restore --overlay --source=FETCH_HEAD --worktree -- ${[...folders, ...skip.map(d => `':(exclude)${d}'`)].join(' ')}\`. ` +
    (skip.length ? `Do not bring back ${skip.join(', ')} in any other way: the helpers drew there again. ` : '') +
    'They are not your work: never add one of them to a commit of your work.\n' +
    (left.length ? `${left.length} files of older rounds (${topFolders(left).join(', ')}) stayed on the engine machine; ask for one by name if you need it.\n` : '');
};

// What a helper is told when it mends files that only the run's ref holds. The helpers run side by side in one checkout, so each
// fetches into a ref of its own and reads it with `git archive`, which takes no index lock. Empty when the ref holds none of `dirs`.
export const bringNote = (ref, paths, at, id, dirs = []) => {
  const have = dirs.filter(d => paths.some(p => p.startsWith(`${d}/`)));
  if (!have.length) return '';
  const mine = `refs/of/brought/${String(id).replace(/[^a-z0-9-]/g, '-')}`;
  return `\nThe files you mend are not in this checkout yet. Before anything else, run these two commands from its top folder: \`git fetch -q --no-write-fetch-head ${at} +${ref}:${mine}\` and then \`git archive ${mine} ${have.join(' ')} | tar -xf -\`. ` +
    'They are not your work: never add one of them to a commit.\n';
};

// The line of a failed push that says why: git's first line only names the command.
function faultLine(e) {
  const message = String(e?.message ?? e), lines = [message, e?.stderr, e?.err].filter(Boolean).join('\n').split('\n');
  if (lines[0].startsWith('Command failed')) lines.shift();
  return lines.find(l => /refused|rejected|denied|error|fatal/i.test(l)) ?? message.split('\n')[0];
}

/**
 * Puts `paths` of the worktree `dir` in one commit and pushes it to `ref`. Nothing of the worktree, its index or its
 * branch changes: the commit is built in an index file of its own. Returns { ref, tree, paths }, or { reason } when the files
 * cannot go (too large, a file is gone, git or the push refused).
 * git(args, env?): runs git with these arguments, with `env` added to its environment when given. push(args): a push, as the
 * caller makes every push (its write limiter and its hooks). main: a ref of the remote's main as this clone holds it, given only when
 * the push goes to that remote. When it resolves, its commit is the one parent (a push screen refuses a public commit with another
 * first commit); else the commit has no parent. last: the tree pushed for this run before, so the same files go once.
 */
export async function carry({ git, push, dir, ref, paths, at = 'origin', main = null, last = null, max = CARRIED_MAX, words = async () => [], held = () => false }) {
  const list = [...new Set(paths)].sort();
  if (!list.length) return { reason: 'no file to take along' };
  let bytes = 0;
  for (const p of list) { try { bytes += statSync(join(dir, p)).size; } catch { return { reason: `the file ${p} is not in the run's folder` }; } }
  if (bytes > max) return { reason: `its files are ${Math.ceil(bytes / 1024 / 1024)} MB, over the ${Math.floor(max / 1024 / 1024)} MB one step takes along` };
  // One stopped page keeps the whole set here: the step then reads every file, and none is left out without a word.
  const pages = list.filter(screened), stopped = [];
  if (pages.length) {
    try {
      const list = patterns(await words());
      for (const p of pages) {
        const text = `${p}\n${readFileSync(join(dir, p), 'utf8').replace(INLINE, '')}`;
        if (held(text) || screenText({ [p]: text }, list).length) stopped.push(p);
      }
    } catch (e) { return { reason: `the outbound screen could not read its pages (${String(e?.message ?? e).split('\n')[0].slice(0, 160)})` }; }
  }
  if (stopped.length) return { reason: `the outbound screen stopped ${stopped.slice(0, 3).join(', ')}${stopped.length > 3 ? ` and ${stopped.length - 3} more` : ''}` };
  const index = join(tmpdir(), `of-carried-${randomBytes(6).toString('hex')}.index`), env = { GIT_INDEX_FILE: index };
  try {
    await git(['-C', dir, 'read-tree', '--empty'], env);
    await git(['-C', dir, 'add', '-f', '--', ...list.map(literal)], env);
    const tree = String(await git(['-C', dir, 'write-tree'], env)).trim();
    if (!tree) return { reason: 'git wrote no tree for its files' };
    if (last === tree) return { ref, tree, paths: list };
    let parent = '';
    if (main) { try { parent = String(await git(['-C', dir, 'rev-parse', '--verify', '-q', `${main}^{commit}`])).trim(); } catch {} }
    const commit = String(await git(['-C', dir, ...WHO, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', CARRIED_MARK])).trim();
    await push(['-q', '--force', at, `${commit}:${ref}`]);
    return { ref, tree, paths: list };
  } catch (e) {
    return { reason: `its files could not be pushed to ${ref} (${faultLine(e).slice(0, 160)})` };
  } finally { rmSync(index, { force: true }); rmSync(`${index}.lock`, { force: true }); }
}

/**
 * Deletes the ref of each run of this repository that has ended, and its row. open(runId): is the run still open? push(args): a
 * push from the repository's own folder. A delete that fails stays for the next sweep; a ref already gone counts as deleted.
 */
export async function sweep({ db, repo, push, open, at = 'origin' }) {
  for (const key of db.kvKeys(CARRIED)) {
    const id = key.slice(CARRIED.length);
    let row = null; try { row = db.kvJson(key); } catch {}
    if (row && row.repo !== repo) continue;
    if (row && open(id)) continue;
    if (row?.ref) { try { await push(['-q', row.at ?? at, `:${row.ref}`]); } catch (e) { if (!/remote ref does not exist|unable to delete/i.test(String(e?.message ?? e))) continue; } }
    db.kvDelete(key);
  }
}
