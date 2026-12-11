#!/usr/bin/env node
// The version the next release gets, set only at release (so two open pull requests never claim the same number). It reads the
// kind of each pull request merged since the newest release tag (scripts/pr-kind.mjs): any feature raises the minor and sets
// the patch to 0, otherwise the patch goes up. Pull requests merged in the app repository count too: an app feature raises
// the engine's version line, which the app's own release reads. The app repository is private, so the engine does not read
// it: on each merge the app's workflow records the pull request's kind here, as a ref refs/app-kinds/<merged at>-<number>-<kind>
// (merged at as 20261211T031254Z), with the token it already publishes the page and the app with. A pull request with no kind
// counts as a fix.
// Usage (the release workflow): node scripts/next-version.mjs --repo <owner/name> [tag ...]
//   tags such as v0.3.0; other tags are ignored.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compare } from '../src/update.mjs';
import { kindOf } from './pr-kind.mjs';

export const newestTag = tags => tags.map(t => /^v(\d+\.\d+\.\d+)$/.exec(t.trim())?.[1]).filter(Boolean).sort(compare).at(-1) ?? null;

// first: the version of the first release, when there is no release tag yet.
export function nextVersion(tags, kinds, first = '0.1.0') {
  const released = newestTag(tags);
  if (!released) return first;
  const [major, minor, patch] = released.split('.').map(Number);
  return kinds.includes('feature') ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

// The pull requests merged into a repository after a time (ISO), and their kinds. The REST list, not search: search lags, and the
// pull request whose merge started this release must count. Sorted by update, newest first: a merge updates the pull request,
// so the list stops at the first page that reaches back past the time.
export function mergedPulls(repo, since, gh) {
  const merged = [];
  for (let page = 1; ; page++) {
    const prs = JSON.parse(gh(['api', `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`]));
    for (const p of prs) if (p.merged_at && p.merged_at > since) merged.push(p);
    if (prs.length < 100 || prs.at(-1).updated_at <= since) return merged;
  }
}
export const mergedKinds = (repo, since, gh) => mergedPulls(repo, since, gh).map(p => kindOf(p.body) ?? 'fix');

// The kinds of the app pull requests recorded after a time (ISO), from the names of the refs under refs/app-kinds/.
export const APP_KINDS = 'refs/app-kinds/';
export const compactTime = iso => new Date(iso).toISOString().replace(/\.\d+/, '').replace(/[-:]/g, '');
export function appKinds(refs, since) {
  const after = compactTime(since), kinds = [];
  for (const r of refs) {
    const m = /^refs\/app-kinds\/(\d{8}T\d{6}Z)-\d+-(feature|fix)$/.exec(String(r).trim());
    if (m && m[1] > after) kinds.push(m[2]);
  }
  return kinds;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opt = name => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const repo = opt('--repo');
  if (!repo) { console.error('usage: next-version.mjs --repo <owner/name> [tag ...]'); process.exit(2); }
  const gh = a => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
  const tag = newestTag(args);
  let kinds = [];
  if (tag) {
    const since = gh(['api', `repos/${repo}/commits/v${tag}`, '--jq', '.commit.committer.date']).trim();
    kinds = mergedKinds(repo, since, gh);
    const app = appKinds(gh(['api', '--paginate', `repos/${repo}/git/matching-refs/app-kinds/`, '--jq', '.[].ref']).split('\n'), since);
    kinds.push(...app);
    const count = (list, k) => list.filter(x => x === k).length;
    console.error(`merged since v${tag}: ${count(kinds, 'feature')} feature, ${count(kinds, 'fix')} fix (app: ${count(app, 'feature')} feature, ${count(app, 'fix')} fix)`);
  }
  const first = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  console.log(nextVersion(args, kinds, first));
}
