// The GitHub poll: pull requests, CI runs and releases become the same events the webhook door makes (adapters/github.mjs), for an
// engine no webhook can reach. Only repositories a waiting proof names are read, only the lists its triggers need; and for each
// repository with a required check, the newest runs of a push, so a red main reaches its repair (src/main-red.mjs). Every request is
// conditional (ETag): an unchanged list answers 304, which does not count against the hourly allowance. The token is the `gh` one,
// which the agents share, so the poll slows when the allowance runs low.
import { ticketOfPull } from './pull-record.mjs';
import { prEvent, runEvent, releaseEvent } from '../adapters/github.mjs';
import { wantsCulprit } from './main-red.mjs';
import { guarded, pruneRefused, SKIPPED } from './refused-call.mjs';
import { http, run as outboundRun } from '../adapters/outbound.mjs';
import { triggerOf, proofRepos, SKEW, countingFrom, repoNames, keepRepoNames, GITHUB_EVENTS, workflowNames } from './proof-schedule.mjs';

export const SLOW_BELOW = 1500, STOP_BELOW = 500, SLOW_EVERY = 4, MAX_PAGES = 5, REQUEST_MS = 30_000, SILENT_MS = 5 * 60_000;

// A promise that ends at `ms` with a timeout error, whether or not the call behind it listens to its abort signal.
const asked = (ms, what, p) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(Object.assign(new Error(`${what} gave no answer in ${Math.round(ms / 1000)} seconds`), { timedOut: true })), ms); })]).finally(() => clearTimeout(t)); };

const PATHS = {
  'pr-merged': 'pulls?state=closed&sort=updated&direction=desc&per_page=100',
  'ci-finished': 'actions/runs?status=completed&per_page=100',
  'release-published': 'releases?per_page=100',
  // The runs a merge started, on any branch: main-red.mjs keeps those at the tip of main. One page: only the newest result counts.
  'main-checked': 'actions/runs?event=push&status=completed&per_page=50',
  // The finished runs of the culprit workflow (event workflow_run), read only while main is red or a repair has no answer yet.
  'culprit-runs': 'actions/runs?event=workflow_run&status=completed&per_page=50',
};

// Each list's items as events. A list also says what can emit one (`seen`): no release at all, or the workflows that ran lately.
const READ = {
  'pr-merged': (body, repo, ticket) => body.filter(p => p.merged_at).map(p => prEvent(repo, p, ticket)),
  'ci-finished': (body, repo, ticket) => (body.workflow_runs ?? []).map(r => runEvent(repo, r, ticket)),
  'release-published': (body, repo) => body.filter(r => !r.draft && r.published_at).map(r => releaseEvent(repo, r)),
  'main-checked': (body, repo, ticket) => (body.workflow_runs ?? []).map(r => runEvent(repo, r, ticket)),
  'culprit-runs': (body, repo, ticket) => (body.workflow_runs ?? []).filter(r => r.name === 'culprit').map(r => runEvent(repo, r, ticket)),
};
const ONE_PAGE = new Set(['main-checked', 'culprit-runs']);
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
      if (!GITHUB_EVENTS.includes(event) || l.state === 'met' || (l.mark?.state === 'met' && !l.mark.lock)) continue;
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

export function githubPoll(db, { repos = () => ({}), prefix, fetch = globalThis.fetch, token = async () => (await outboundRun({ call: 'github-poll', target: 'login' }, 'gh', ['auth', 'token'])).trim(),
  api = 'https://api.github.com', now = () => Date.now(), log = () => {}, lend, requestMs = REQUEST_MS, silentMs = SILENT_MS } = {}) {
  const ticket = ticketOfPull(db, prefix);
  // The allowance is kept for each sign-in: the login, and each token a pool lends. A spent lent sign-in is given back to the pool
  // (the next read uses another one) and never stops a list; only the login's own allowance holds the reads.
  let auth = null, beat = 0, answered = now(), lastCause = null;
  const marks = new Map(), mark = k => marks.get(k) ?? marks.set(k, { until: 0, low: false }).get(k);

  // `login`: read with the login's token though the pool lends one (a read refused to the lent sign-in is made once with the login).
  async function list(id, since, { login = false } = {}) {
    const [repo, event] = id.split(' '), key = `ghpoll:${id}`;
    let kept = JSON.parse(db.kv(key) ?? 'null');
    // A proof that began counting earlier than the list was read from reads it again whole.
    if (!kept || since < kept.since) kept = { since, etag: null };
    else if ((SEEN[event] && !kept.seen) || kept.resume) kept.etag = null; // read whole once, to learn what can emit; a read still catching up goes on at every cycle
    // A pool's lent token (adapters/github.mjs lender) serves the read while there is one; the login's token otherwise.
    const hand = lend && !login ? await asked(requestMs, 'the pool', Promise.resolve(lend())).catch(() => null) : null, lent = hand?.token ?? null, signIn = lent ? 'lent' : 'login';
    const me = mark(lent ? `lent:${lent}` : 'login');
    if (!lent) {
      if (now() < me.until || (me.low && beat % SLOW_EVERY)) return 0; // the login's own allowance is spent or low
      auth ??= await asked(requestMs, 'the sign-in token', Promise.resolve(token()));
    }
    const bad = (text, r) => Object.assign(new Error(text), { status: r.status, signIn });
    const meta = { call: 'github-poll', target: id, signIn, named: true, fetch };
    const res = await asked(requestMs, `${repo} (${event})`, http({ ...meta, timeout: requestMs }, `${api}/repos/${repo}/${PATHS[event]}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${lent ?? auth}`, 'user-agent': 'outcome-factory', ...(kept.etag && { 'if-none-match': kept.etag }) } }));
    answered = now();
    const left = Number(res.headers.get('x-ratelimit-remaining') ?? Infinity), reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
    // A lent sign-in that runs low is handed back (spent when it is nearly out, low when it only runs short); the answer in hand is still read.
    if (lent) { if (left < STOP_BELOW) hand.spent?.(); else if (left < SLOW_BELOW) hand.low?.(); }
    else { me.low = left < SLOW_BELOW; if (left < STOP_BELOW) me.until = Math.max(reset, now() + 60_000); }
    if (res.status === 304) return 0;
    if (res.status === 429 || (res.status === 403 && (left === 0 || res.headers.get('retry-after')))) {
      if (lent) { hand.spent?.(); me.until = now() + 60_000; } // the next read asks the pool for another sign-in
      else me.until = now() + (Number(res.headers.get('retry-after')) * 1000 || Math.max(reset - now(), 60_000));
      return 0;
    }
    if (res.status === 401 && !lent) auth = null;
    if (!res.ok) throw bad(`GitHub answered ${res.status} for ${repo} (${event})`, res);
    const body = await res.json();
    let found = READ[event](body, repo, ticket);
    // Follow the next page while the oldest item read is still newer than the last read's newest item (never before `since`),
    // so an outage longer than one page covers loses nothing, and a busy list is not paged back to `since` at every change.
    // A read that stops at the page cap saves where it stopped (`resume`, the next page's address, and `head`, the newest item read):
    // the next cycles read only the new head, then go on from `resume` toward `since`, until one read has covered it all.
    const get = u => asked(requestMs, `${repo} (${event}) page`, http({ ...meta, timeout: requestMs }, u, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${lent ?? auth}`, 'user-agent': 'outcome-factory' } }));
    const stamps = items => items.map(STAMP[event]).filter(Number.isFinite);
    const top = items => Math.max(...stamps(items), -Infinity), low1 = items => Math.min(...stamps(items), Infinity);
    const head = Math.max(kept.newest ?? -Infinity, kept.head ?? -Infinity);
    const floor = Math.max(kept.since, head - SKEW), alarm = `ghpoll:short:${id}`;
    let page = body, pages = 1, more = ONE_PAGE.has(event) ? null : nextOf(res), short = null;
    while (more && ITEMS(event, page).length && low1(ITEMS(event, page)) >= floor) {
      if (pages >= MAX_PAGES) {
        short = low1(ITEMS(event, page)) - floor;
        log(`github poll stopped at ${MAX_PAGES} pages for ${repo} (${event}): older events may be missing`);
        break;
      }
      const more1 = await get(more);
      if (!more1.ok) throw bad(`GitHub answered ${more1.status} for ${repo} (${event}) page ${pages + 1}`, more1);
      page = await more1.json(); pages++; more = nextOf(more1);
      found = found.concat(READ[event](page, repo, ticket));
    }
    // The head is whole (it reached the last read) or it stopped short. Then the older part goes on from `resume`, or starts at the head's end.
    let resume = kept.resume ?? null, reached = kept.reached ?? null;
    if (short != null) {
      if (!resume) { resume = more; reached = low1(ITEMS(event, page)); }
    } else if (resume) {
      resume = null; // the head is whole: read the older part from where the last cycle stopped
      let url = kept.resume, n = 0;
      while (url && n < MAX_PAGES) {
        const older = await get(url);
        if (!older.ok) throw bad(`GitHub answered ${older.status} for ${repo} (${event}) catch-up page`, older);
        const part = await older.json(); n++; url = nextOf(older);
        found = found.concat(READ[event](part, repo, ticket));
        reached = Math.min(reached ?? Infinity, low1(ITEMS(event, part)));
        if (!ITEMS(event, part).length || low1(ITEMS(event, part)) < kept.since) url = null;
      }
      if (url) { resume = url; short = reached - kept.since; log(`github poll still catching up for ${repo} (${event}): older events not yet reached`); }
    }
    found = found.filter(e => e.payload.at >= kept.since).sort((a, b) => a.payload.at - b.payload.at);
    // A read that has not covered back to `since` keeps no `newest`: only one whole read sets it.
    const newest = STAMP[event] && resume == null ? Math.max(top(ITEMS(event, body)), head) : undefined;
    const newHead = short != null || resume ? Math.max(top(ITEMS(event, body)), head) : undefined;
    let added = 0;
    db.tx(() => {
      if (resume != null && short == null) short = (reached ?? kept.since) - kept.since;
      if (short != null) { if (!db.alarmed(alarm).count) db.alarm({ key: alarm, text: `github poll for ${repo} (${event}) stopped at ${MAX_PAGES} pages, ${Math.ceil(short / 60_000)} minutes of events not reached` }); }
      else db.clearAlarm(alarm);
      for (const e of found) if (db.addEvent(e)) { added++; log(`${e.type} ${repo}${e.ticket ? ` ${e.ticket}` : ''}`); }
      db.kv(key, JSON.stringify({ since: kept.since, ...(Number.isFinite(newest) && { newest }), ...(resume && { resume, reached, head: newHead }), etag: res.headers.get('etag'), ...(SEEN[event] && { seen: SEEN[event](body) }) }));
    });
    return added;
  }

  // The list of each repository with a required check, from an hour before the first read, so a main that is red already is seen.
  const mains = () => [...new Set(Object.values(repos() ?? {}).filter(r => r?.github && r.requiredCheck).map(r => `${r.github} main-checked`))]
    .map(id => [id, JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null')?.since ?? now() - 3_600_000]);
  // The culprit runs of each such repository whose main is red or whose repair has no answer yet (a green one is not read).
  const culprits = () => [...new Set(Object.values(repos() ?? {}).filter(r => r?.github && r.requiredCheck && wantsCulprit(db, r.github)).map(r => `${r.github} culprit-runs`))]
    .map(id => [id, JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null')?.since ?? now() - 3_600_000]);

  // No answer from GitHub for `silentMs` is an alarm that names the cause, and the poll starts again by itself (its holds are forgotten).
  const SILENT = 'ghpoll:silent';
  function silence() {
    if (!lists().length) { answered = now(); return; } // nothing to read is no silence
    // A sign-in held by its allowance waits for a known time (and engine:github-limit says so): that is no silence.
    if ([...marks.values()].some(m => m.until > now())) { answered = now(); if (db.alarmed(SILENT).count) db.clearAlarm(SILENT); return; }
    const quiet = now() - answered;
    if (quiet < silentMs) { if (db.alarmed(SILENT).count) db.clearAlarm(SILENT); return; }
    const cause = lastCause ? `the last failure was: ${lastCause}` : 'no list was read (nothing waits, or a request never answered)';
    db.alarm({ key: SILENT, text: `the GitHub poll got no answer for ${Math.round(quiet / 60_000)} minutes: ${cause}; it starts again`, cause: 'github-poll-silent' });
    marks.clear(); auth = null; answered = now();
  }
  const lists = () => [...watched(db), ...mains(), ...culprits()];

  // One pass over every list a waiting proof or a required check needs. Returns the number of events added; throws the first list's failure after the rest.
  return {
    async pass() {
      keepRepoNames(db, Object.fromEntries(Object.entries(repos() ?? {}).filter(([, r]) => r?.github).map(([k, r]) => [k, r.github])));
      beat++;
      silence();
      let added = 0, failed = null;
      const todo = lists(), settings = repos();
      pruneRefused(db, 'github-poll', todo.map(([id]) => id));
      for (const [id, since] of todo) {
        // A refused list is read once, then skipped while the settings, the engine start and the sign-in stay the same (src/refused-call.mjs).
        try { const n = await guarded(db, { name: 'github-poll', target: id, settings, lender: !!lend, named: true }, o => list(id, since, o)); if (n !== SKIPPED) added += n; } catch (e) { failed ??= e; lastCause = e?.message ?? String(e); }
      }
      if (failed) throw failed;
      return added;
    },
  };
}
