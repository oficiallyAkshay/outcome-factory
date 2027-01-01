// What the release job reads from tags, merged pull requests and the tracker. Shipsheet makes the version, the notes and the
// release (.github/workflows/release.yml); these helpers only find the newest release, the pull requests merged since it and
// whether each outcome of a held note is done.
import { execFileSync } from 'node:child_process';
import { compare } from '../src/update.mjs';
import { OUTCOME } from '../src/outcome-id.mjs';

export const newestTag = tags => tags.map(t => /^v(\d+\.\d+\.\d+)$/.exec(t.trim())?.[1]).filter(Boolean).sort(compare).at(-1) ?? null;

// The pull requests merged into a repository after a time (ISO). The REST list, not search: search lags, and the pull request
// whose merge started this release must count. Sorted by update, newest first: a merge updates the pull request, so the list
// stops at the first page that reaches back past the time. tagSha: the released commit. Its own pull request is already
// released, though GitHub can stamp its merge a second after the commit's date. within(sha): whether a merge commit is in the
// commit being released; a pull request merged after that commit, while its gate ran, goes to the next release.
export function mergedPulls(repo, since, gh, tagSha = null, within = null) {
  const merged = [];
  for (let page = 1; ; page++) {
    const prs = JSON.parse(gh(['api', `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`]));
    for (const p of prs) if (p.merged_at && p.merged_at > since && p.merge_commit_sha !== tagSha && (!within || within(p.merge_commit_sha))) merged.push(p);
    if (prs.length < 100 || prs.at(-1).updated_at <= since) return merged;
  }
}
// Whether a commit is in HEAD of the checkout (the commit being released); a commit this checkout lacks is not.
export function inHead(sha) {
  if (!sha) return false;
  try { execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { stdio: 'ignore' }); return true; } catch { return false; }
}

// The released commit of a tag and its date (ISO): merges after that date are not in the release yet.
export function released(repo, tag, gh) {
  const [sha, since] = gh(['api', `repos/${repo}/commits/v${tag}`, '--jq', '.sha + " " + .commit.committer.date']).trim().split(' ');
  return { sha, since };
}

// The outcome a feature's ticket belongs to, from its "Outcome: <id>" line, or null.
export function outcomeOf(body) {
  const v = [...String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').matchAll(/^[ \t]*Outcome:[ \t]*(\S+)[ \t]*\r?$/gim)].map(m => m[1]);
  return v.length === 1 && OUTCOME.test(v[0]) ? v[0] : null;
}

// The state of each outcome ('done', 'cancelled' or 'open'), read from Linear with a read-only key; an outcome it cannot read is
// left out. No key: not read, left out and held, no failure. An outcome it could not read (a refused key, a failed request) is
// also pushed to `refused`, so the command can warn. The key and the response stay out of the log.
export async function outcomeStates(ids, { key, fetch = globalThis.fetch, refused = [] } = {}) {
  const states = {};
  if (!key) return states;
  for (const id of new Set(ids)) {
    try {
      const r = await fetch('https://api.linear.app/graphql', { method: 'POST', headers: { 'content-type': 'application/json', authorization: key },
        body: JSON.stringify({ query: 'query($id: String!) { issue(id: $id) { state { type } } }', variables: { id } }), signal: AbortSignal.timeout(20000) });
      const type = r.ok ? (await r.json())?.data?.issue?.state?.type : null;
      if (type) states[id] = type === 'completed' ? 'done' : ['canceled', 'duplicate'].includes(type) ? 'cancelled' : 'open';
      else if (!r.ok) refused.push(id);
    } catch { refused.push(id); }
  }
  return states;
}
