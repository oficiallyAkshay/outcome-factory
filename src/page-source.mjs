// The app page the engine serves, and whether it holds a merged change. The engine serves the config's `web` folder, else the
// copy the app's page store writes (<engine home>/../web/current, src/config.mjs): a pinned copy that no branch switch changes.
// The commit a page was built from is its page.json `commit` (and `branch`); with none, git names it when the folder is a working
// checkout, or when the page is the app's dev link of one (page.json `dev`, the app repository's scripts/dev-page.sh).
import { readFile, realpath, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';

const gitRead = (cwd, args) => new Promise(ok => execFile('git', args, { cwd, timeout: 5000 }, (e, out) => ok(e ? null : String(out).trim() || null)));
const STAMP = /^\d{14}$/;
// A page release's version is its commit time in UTC, as yyyyMMddHHmmss (the app repository's scripts/page-pack.mjs).
export const stampOf = time => new Date(time).toISOString().replace(/\D/g, '').slice(0, 14);

// { source: 'pinned' | 'checkout' | 'dev', commit, branch, stamp }, or null when the engine serves no page.
export async function servedPage(web) {
  const dir = web && (await realpath(web).catch(() => null));
  if (!dir) return null;
  const info = await readFile(join(dir, 'page.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const stamp = STAMP.test(String(info?.version)) ? String(info.version) : null;
  if (typeof info?.commit === 'string' && info.commit) return { source: 'pinned', commit: info.commit, branch: typeof info.branch === 'string' ? info.branch : null, stamp };
  const from = typeof info?.dev === 'string' && info.dev ? info.dev : dir;
  const commit = await gitRead(from, ['rev-parse', 'HEAD']);
  if (!commit) return { source: 'pinned', commit: null, branch: null, stamp };
  return { source: from === dir ? 'checkout' : 'dev', commit, branch: await gitRead(from, ['branch', '--show-current']), stamp };
}

// Whether the served page holds the merge commit `shipped`: { live, why }. host.holds(sha, ref) and host.commitTime(sha) read the
// repository's host. A page with a commit holds it when that commit is it or comes after it; a page with only a release stamp,
// when the stamp is not older than the merge. A read that fails, or a page that names neither, is not live.
export async function pageLive(page, shipped, host) {
  if (!page) return { live: false, why: 'the engine serves no app page' };
  let live = false;
  try {
    if (page.commit) live = page.commit === shipped || (await host.holds(shipped, page.commit)) === true;
    else if (page.stamp) { const t = await host.commitTime(shipped); live = !!t && page.stamp >= stampOf(t); }
  } catch { live = false; }
  const at = page.commit ? `page commit ${page.commit.slice(0, 12)}${page.branch ? ` on branch ${page.branch}` : ''}` : page.stamp ? `page release ${page.stamp}` : 'a page that names no commit';
  return { live, why: `The app serves ${at}, which ${live ? 'holds' : 'does not hold'} merge commit ${String(shipped).slice(0, 12)}.` };
}

// The page releases kept beside the served page (the folders of the page store next to `web/current`): every folder whose page.json names a
// commit, newest release first: [{ dir, commit, branch, stamp }].
export async function pageReleases(web) {
  const dir = web && (await realpath(web).catch(() => null));
  if (!dir) return [];
  const root = join(dir, '..'), out = [];
  for (const name of await readdir(root).catch(() => [])) {
    const d = join(root, name), info = await readFile(join(d, 'page.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (typeof info?.commit === 'string' && info.commit && d !== dir) out.push({ dir: d, commit: info.commit, branch: typeof info.branch === 'string' ? info.branch : null, stamp: STAMP.test(String(info.version)) ? String(info.version) : name });
  }
  return out.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
}

// The page a planted press opens: { page: { source, commit, branch }, dir, behind }. The served page when it holds main of the app repository
// (`holdsMain(commit)` is true); when it is a development copy or a checkout that does not, the newest release that holds it. `behind` is
// true when the served page was set aside. With no release that holds main, the served page is pressed and `behind` is still set.
export async function pressedPage({ served, releases = [], holdsMain }) {
  const note = p => ({ source: p?.source ?? 'pinned', commit: p?.commit ?? null, branch: p?.branch ?? null });
  const current = served ?? null;
  const copy = current && (current.source === 'dev' || current.source === 'checkout');
  const holds = async c => { try { return !!c && (await holdsMain(c)) === true; } catch { return false; } };
  if (current && !(copy && !(await holds(current.commit)))) return { page: note(current), dir: null, behind: false };
  if (!current) return { page: note(null), dir: null, behind: false };
  for (const r of releases) if (await holds(r.commit)) return { page: { source: 'pinned', commit: r.commit, branch: r.branch }, dir: r.dir, behind: true };
  return { page: note(current), dir: null, behind: true };
}
