// The GitHub poll: pull requests, CI runs and releases become the same events the webhook door makes (adapters/github.mjs), for an
// engine no webhook can reach. Only repositories a waiting proof names are read, only the lists its triggers need; and for each
// repository with a required check, the newest runs of a push, so a red main reaches its repair (src/main-red.mjs). Every request is
// conditional (ETag): an unchanged list answers 304, which does not count against the hourly allowance. The token is the `gh` one,
// which the agents share, so the poll slows when the allowance runs low.
import { exec } from '../adapters/exec.mjs';
import { ticketOf, prEvent, runEvent, releaseEvent } from '../adapters/github.mjs';
import { triggerOf, proofRepos, SKEW, countingFrom, repoNames, keepRepoNames, GITHUB_EVENTS, workflowNames } from './proof-schedule.mjs';

export const SLOW_BELOW = 1500, STOP_BELOW = 500, SLOW_EVERY = 4, MAX_PAGES = 5;

const PATHS = {
  'pr-merged': 'pulls?state=closed&sort=updated&direction=desc&per_page=30',
  'ci-finished': 'actions/runs?status=completed&per_page=50',
  'release-published': 'releases?per_page=10',
  // The runs a merge started, on any branch: main-red.mjs keeps those at the tip of main. One page: only the newest result counts.
  'main-checked': 'actions/runs?event=push&status=completed&per_page=50',
};

// Each list's items as events. A list also says what can emit one (`seen`): no release at all, or the workflows that ran lately.
const READ = {
  'pr-merged': (body, repo, ticket) => body.filter(p => p.merged_at).map(p => prEvent(repo, p, ticket)),
  'ci-finished': (body, repo, ticket) => (body.workflow_runs ?? []).map(r => runEvent(repo, r, ticket)),
  'release-published': (body, repo) => body.filter(r => !r.draft && r.published_at).map(r => releaseEvent(repo, r)),
  'main-checked': (body, repo, ticket) => (body.workflow_runs ?? []).map(r => runEvent(repo, r, ticket)),
};
const SEEN = {
  'ci-finished': body => [...new Set((body.workflow_runs ?? []).flatMap(r => workflowNames(r)))],
  'release-published': body => (body.some(r => !r.draft) ? ['release'] : []),
};

// When an item of a list happened, to tell whether a page reaches back to the list's `since`.
const STAMP = {
  'pr-merged': p => Date.parse(p.updated_at ?? p.merged_at),
  'ci-finished': r => Date.parse(r.updated_at),
  'release-published': r => Date.parse(r.published_at ?? r.created_at),
};
const ITEMS = (event, body) => (event === 'ci-finished' ? body.workflow_runs : body) ?? [];
const nextOf = res => /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1] ?? null;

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
  api = 'https://api.github.com', now = () => Date.now(), log = () => {}, lend } = {}) {
  const ticket = ticketOf(prefix);
  let auth = null, until = 0, beat = 0, low = false;

  async function list(id, since) {
    const [repo, event] = id.split(' '), key = `ghpoll:${id}`;
    let kept = JSON.parse(db.kv(key) ?? 'null');
    // A proof that began counting earlier than the list was read from reads it again whole.
    if (!kept || since < kept.since) kept = { since, etag: null };
    else if (SEEN[event] && !kept.seen) kept.etag = null; // read whole once, to learn what can emit
    // A pool's lent token (adapters/github.mjs lender) serves the read while there is one; the login's token otherwise.
    const lent = lend ? (await lend().catch(() => null))?.token : null;
    if (!lent) auth ??= await token();
    const res = await fetch(`${api}/repos/${repo}/${PATHS[event]}`, { signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${lent ?? auth}`, 'user-agent': 'outcome-factory', ...(kept.etag && { 'if-none-match': kept.etag }) } });
    const left = Number(res.headers.get('x-ratelimit-remaining') ?? Infinity), reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
    low = left < SLOW_BELOW;
    if (left < STOP_BELOW) until = Math.max(reset, now() + 60_000);
    if (res.status === 304) return 0;
    if (res.status === 429 || (res.status === 403 && (left === 0 || res.headers.get('retry-after')))) {
      until = now() + (Number(res.headers.get('retry-after')) * 1000 || Math.max(reset - now(), 60_000));
      return 0;
    }
    if (res.status === 401 && !lent) auth = null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo} (${event})`);
    const body = await res.json();
    let found = READ[event](body, repo, ticket);
    // Follow the next page while the oldest item read is still newer than the last full read's newest item (never before `since`),
    // so an outage longer than one page covers loses nothing, and a busy list is not paged back to `since` at every change.
    const floor = Math.max(kept.since, (kept.newest ?? -Infinity) - SKEW), alarm = `ghpoll:short:${id}`;
    let page = body, pages = 1, more = event === 'main-checked' ? null : nextOf(res), short = null;
    while (more && ITEMS(event, page).length && Math.min(...ITEMS(event, page).map(STAMP[event])) >= floor) {
      if (pages >= MAX_PAGES) {
        short = Math.min(...ITEMS(event, page).map(STAMP[event])) - floor;
        log(`github poll stopped at ${MAX_PAGES} pages for ${repo} (${event}): older events may be missing`);
        break;
      }
      const more1 = await fetch(more, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${lent ?? auth}`, 'user-agent': 'outcome-factory' } });
      if (!more1.ok) throw new Error(`GitHub answered ${more1.status} for ${repo} (${event}) page ${pages + 1}`);
      page = await more1.json(); pages++; more = nextOf(more1);
      found = found.concat(READ[event](page, repo, ticket));
    }
    found = found.filter(e => e.payload.at >= kept.since).sort((a, b) => a.payload.at - b.payload.at);
    // A read that stopped short keeps the old newest time, so the next change reads back to the same point again.
    const newest = STAMP[event] ? (short == null ? Math.max(...ITEMS(event, body).map(STAMP[event]).filter(Number.isFinite), kept.newest ?? -Infinity) : kept.newest) : undefined;
    let added = 0;
    db.tx(() => {
      if (short != null && !db.alarmed(alarm).count) db.alarm({ key: alarm, text: `github poll for ${repo} (${event}) stopped at ${MAX_PAGES} pages, ${Math.ceil(short / 60_000)} minutes of events not reached` });
      else db.clearAlarm(alarm);
      for (const e of found) if (db.addEvent(e)) { added++; log(`${e.type} ${repo}${e.ticket ? ` ${e.ticket}` : ''}`); }
      db.kv(key, JSON.stringify({ since: kept.since, ...(Number.isFinite(newest) && { newest }), etag: res.headers.get('etag'), ...(SEEN[event] && { seen: SEEN[event](body) }) }));
    });
    return added;
  }

  // The list of each repository with a required check, from an hour before the first read, so a main that is red already is seen.
  const mains = () => [...new Set(Object.values(repos() ?? {}).filter(r => r?.github && r.requiredCheck).map(r => `${r.github} main-checked`))]
    .map(id => [id, JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null')?.since ?? now() - 3_600_000]);

  // One pass over every list a waiting proof or a required check needs. Returns the number of events added; throws the first list's failure after the rest.
  return {
    async pass() {
      keepRepoNames(db, Object.fromEntries(Object.entries(repos() ?? {}).filter(([, r]) => r?.github).map(([k, r]) => [k, r.github])));
      beat++;
      if (now() < until || (low && beat % SLOW_EVERY)) return 0;
      let added = 0, failed = null;
      for (const [id, since] of [...watched(db), ...mains()]) {
        if (now() < until) break;
        try { added += await list(id, since); } catch (e) { failed ??= e; }
      }
      if (failed) throw failed;
      return added;
    },
  };
}
