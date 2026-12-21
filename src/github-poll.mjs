// The GitHub poll: pull requests, CI runs and releases become the same events the webhook door makes (adapters/github.mjs), for an
// engine no webhook can reach. Only repositories a waiting proof names are read, only the lists its triggers need. Every request is
// conditional (ETag): an unchanged list answers 304, which does not count against the hourly allowance. The token is the `gh` one,
// which the agents share, so the poll slows when the allowance runs low.
import { exec } from '../adapters/exec.mjs';
import { ticketOf } from '../adapters/github.mjs';
import { triggerOf, proofRepos, SKEW, countingFrom, repoNames, keepRepoNames, GITHUB_EVENTS } from './proof-schedule.mjs';

export const SLOW_BELOW = 1500, STOP_BELOW = 500, SLOW_EVERY = 4;

const PATHS = {
  'pr-merged': 'pulls?state=closed&sort=updated&direction=desc&per_page=30',
  'ci-finished': 'actions/runs?status=completed&per_page=50',
  'release-published': 'releases?per_page=10',
};

// Each list's items as events: { at (when it happened), event }.
const READ = {
  'pr-merged': (body, repo, ticket) => body.filter(p => p.merged_at).map(p => ({ at: Date.parse(p.merged_at), event: {
    key: `github:${repo}#${p.number}:merged`, type: 'pr.merged', ticket: ticket(p.head?.ref, p.title),
    payload: { repo, number: p.number, sha: p.merge_commit_sha, branch: p.head?.ref, url: p.html_url } } })),
  'ci-finished': (body, repo, ticket) => (body.workflow_runs ?? []).map(r => ({ at: Date.parse(r.updated_at), event: {
    key: `github:${repo}:run:${r.id}:${r.run_attempt ?? 1}`, type: 'check.finished', ticket: ticket(r.head_branch, r.display_title),
    payload: { repo, name: r.name, path: r.path, conclusion: r.conclusion, sha: r.head_sha, branch: r.head_branch, prs: (r.pull_requests ?? []).map(p => p.number), url: r.html_url } } })),
  'release-published': (body, repo) => body.filter(r => !r.draft && r.published_at).map(r => ({ at: Date.parse(r.published_at), event: {
    key: `github:${repo}:release:${r.id}`, type: 'release.published', ticket: null, payload: { repo, tag: r.tag_name, url: r.html_url } } })),
};

// What waiting proofs need: `owner/name trigger` -> the earliest time counting began for one of them.
export function watched(db) {
  const names = repoNames(db), out = new Map();
  for (const [outcome, lines] of db.proofLines()) {
    const t = db.ticket(outcome);
    if (t?.intent !== 'open' || t.stage === 'done') continue;
    for (const l of lines) {
      const event = triggerOf(l)?.event;
      if (!GITHUB_EVENTS.includes(event) || l.state === 'met' || l.mark?.state === 'met') continue;
      for (const want of proofRepos(db, outcome, l)) {
        const slug = want.includes('/') ? want : names[want];
        if (!slug) continue;
        const id = `${slug} ${event}`, since = (countingFrom(db, outcome, l) ?? db.now()) - SKEW;
        out.set(id, Math.min(out.get(id) ?? Infinity, since));
      }
    }
  }
  return out;
}

export function githubPoll(db, { repos = () => ({}), prefix, fetch = globalThis.fetch, token = async () => (await exec('gh', ['auth', 'token'])).trim(),
  api = 'https://api.github.com', now = () => Date.now(), log = () => {} } = {}) {
  const ticket = ticketOf(prefix);
  let auth = null, until = 0, beat = 0, low = false;

  async function list(id, since) {
    const [repo, event] = id.split(' '), key = `ghpoll:${id}`;
    let kept = JSON.parse(db.kv(key) ?? 'null');
    // A proof that began counting earlier than the list was read from reads it again whole.
    if (!kept || since < kept.since) kept = { since, etag: null };
    auth ??= await token();
    const res = await fetch(`${api}/repos/${repo}/${PATHS[event]}`, { signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${auth}`, 'user-agent': 'outcome-factory', ...(kept.etag && { 'if-none-match': kept.etag }) } });
    const left = Number(res.headers.get('x-ratelimit-remaining') ?? Infinity), reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
    low = left < SLOW_BELOW;
    if (left < STOP_BELOW) until = Math.max(reset, now() + 60_000);
    if (res.status === 304) return 0;
    if (res.status === 429 || (res.status === 403 && (left === 0 || res.headers.get('retry-after')))) {
      until = now() + (Number(res.headers.get('retry-after')) * 1000 || Math.max(reset - now(), 60_000));
      return 0;
    }
    if (res.status === 401) auth = null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo} (${event})`);
    const found = READ[event](await res.json(), repo, ticket).filter(x => x.at >= kept.since).sort((a, b) => a.at - b.at);
    let added = 0;
    db.tx(() => {
      for (const { at, event: e } of found) if (db.addEvent({ ...e, source: 'github', payload: { ...e.payload, at } })) { added++; log(`${e.type} ${repo}${e.ticket ? ` ${e.ticket}` : ''}`); }
      db.kv(key, JSON.stringify({ since: kept.since, etag: res.headers.get('etag') }));
    });
    return added;
  }

  // One pass over every list a waiting proof needs. Returns the number of events added; throws the first list's failure after the rest.
  return {
    async pass() {
      keepRepoNames(db, Object.fromEntries(Object.entries(repos() ?? {}).filter(([, r]) => r?.github).map(([k, r]) => [k, r.github])));
      beat++;
      if (now() < until || (low && beat % SLOW_EVERY)) return 0;
      let added = 0, failed = null;
      for (const [id, since] of watched(db)) {
        if (now() < until) break;
        try { added += await list(id, since); } catch (e) { failed ??= e; }
      }
      if (failed) throw failed;
      return added;
    },
  };
}
