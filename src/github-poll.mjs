// The GitHub poll: pull requests, CI runs and releases become the same events the webhook door makes (adapters/github.mjs), for an
// engine no webhook can reach. Only repositories a waiting proof names are read, only the lists its triggers need; and for each
// repository with a required check, the newest runs of a push, so a red main reaches its repair (src/main-red.mjs). Every list is
// read through the GitHub kernel (src/github-kernel.mjs), which picks the sign-in, asks again with the ETag and waits on a spent
// limit. The poll decides what is new by what it last handled itself (a digest in its bookmark), never by whether the kernel had
// seen the answer before: another reader of the same list may have seen a change first.
import { createHash } from 'node:crypto';
import { ticketOfPull } from './pull-record.mjs';
import { prEvent, runEvent, releaseEvent } from '../adapters/github.mjs';
import { wantsCulprit } from './main-red.mjs';
import { guarded, pruneRefused, SKIPPED } from './refused-call.mjs';
import { processKernel } from './github-process.mjs';
import { isRateFault } from './error-kind.mjs';
import { triggerOf, proofRepos, SKEW, countingFrom, repoNames, keepRepoNames, GITHUB_EVENTS, workflowNames } from './proof-schedule.mjs';

export const MAX_PAGES = 5, PER_PAGE = 100, REQUEST_MS = 30_000, SILENT_MS = 5 * 60_000;
// A quiet repository's lists are asked this often; one with a run of ours that has not ended, a red main or a list that changed in the last
// RECENT_MS is busy and asked at every pass.
// health (src/hook-health.mjs): a repository whose webhooks reach the engine is asked only every backupMs, busy or not. An event such a
// read adds that no message brought tells that messages are lost.
export const QUIET_MS = 5 * 60_000, RECENT_MS = 10 * 60_000;
const ASKED = 'ghpoll:asked'; // when each quiet list last answered: { '<owner/name> <event>': ms }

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
// Whether a message would have brought this event: the hook stores a finished run only for a ticket, the default branch or the culprit
// workflow (adapters/github.mjs githubHook), so the poll finding any other run is no lost message.
const hookSends = e => e.type !== 'check.finished' || !!e.ticket || e.payload.name === 'culprit' || /^(main|master)$/.test(e.payload.branch ?? '');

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
// The page a saved `resume` names: its number, or the next page's address an older engine saved.
const pageOf = at => Number(/[?&]page=(\d+)/.exec(String(at))?.[1] ?? at);
const digest = body => createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32);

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

export function githubPoll(db, { repos = () => ({}), prefix, kernel = processKernel(), now = () => Date.now(), log = () => {},
  health = null, backupMs = 10 * 60_000, requestMs = REQUEST_MS, silentMs = SILENT_MS, quietMs = QUIET_MS, perPage = PER_PAGE } = {}) {
  const ticket = ticketOfPull(db, prefix);
  let answered = now(), lastCause = null, spentUntil = 0, held = new Set(); // held: the lists the last pass skipped, refused before

  async function list(id, since) {
    const [repo, event] = id.split(' '), key = `ghpoll:${id}`;
    let kept = JSON.parse(db.kv(key) ?? 'null');
    // A proof that began counting earlier than the list was read from reads it again whole.
    if (!kept || since < kept.since) kept = { since };
    else if (SEEN[event] && !kept.seen) delete kept.hash; // read whole once, to learn what can emit
    const path = `repos/${repo}/${PATHS[event].replace(`per_page=${PER_PAGE}`, `per_page=${perPage}`)}`;
    const get = async n => {
      const res = await asked(requestMs, `${repo} (${event})${n > 1 ? ' page' : ''}`, Promise.resolve(kernel.get(n > 1 ? `${path}&page=${n}` : path, { timeout: requestMs })));
      answered = now();
      spentUntil = 0; // an answer ends the limit, so an old one cannot hide a later silence
      return res.body;
    };
    const body = await get(1), hash = digest(body);
    if (kept.hash === hash && !kept.resume) return 0; // handled already, and no older part is left to read
    let found = READ[event](body, repo, ticket);
    // Follow the next page while the oldest item read is still newer than the last read's newest item (never before `since`),
    // so an outage longer than one page covers loses nothing, and a busy list is not paged back to `since` at every change.
    // A read that stops at the page cap saves where it stopped (`resume`, the next page's number, and `head`, the newest item read):
    // the next cycles read only the new head, then go on from `resume` toward `since`, until one read has covered it all.
    const after = (part, n) => (ITEMS(event, part).length >= perPage ? n + 1 : null);
    const stamps = items => items.map(STAMP[event]).filter(Number.isFinite);
    const top = items => Math.max(...stamps(items), -Infinity), low1 = items => Math.min(...stamps(items), Infinity);
    const head = Math.max(kept.newest ?? -Infinity, kept.head ?? -Infinity);
    const floor = Math.max(kept.since, head - SKEW), alarm = `ghpoll:short:${id}`;
    let page = body, pages = 1, more = ONE_PAGE.has(event) ? null : after(body, 1), short = null;
    while (more && ITEMS(event, page).length && low1(ITEMS(event, page)) >= floor) {
      if (pages >= MAX_PAGES) {
        short = low1(ITEMS(event, page)) - floor;
        log(`github poll stopped at ${MAX_PAGES} pages for ${repo} (${event}): older events may be missing`);
        break;
      }
      page = await get(more); pages++; more = after(page, more);
      found = found.concat(READ[event](page, repo, ticket));
    }
    // The head is whole (it reached the last read) or it stopped short. Then the older part goes on from `resume`, or starts at the head's end.
    let resume = kept.resume ?? null, reached = kept.reached ?? null;
    if (short != null) {
      if (!resume) { resume = more; reached = low1(ITEMS(event, page)); }
    } else if (resume) {
      resume = null; // the head is whole: read the older part from where the last cycle stopped
      let at = pageOf(kept.resume), n = 0;
      while (at && n < MAX_PAGES) {
        const part = await get(at); n++; at = after(part, at);
        found = found.concat(READ[event](part, repo, ticket));
        reached = Math.min(reached ?? Infinity, low1(ITEMS(event, part)));
        if (!ITEMS(event, part).length || low1(ITEMS(event, part)) < kept.since) at = null;
      }
      if (at) { resume = at; short = reached - kept.since; log(`github poll still catching up for ${repo} (${event}): older events not yet reached`); }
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
      for (const e of found) if (db.addEvent(e)) { added++; hookSends(e) && health?.missed(repo, `${e.type}${e.payload.number ? ` of #${e.payload.number}` : ''}`, e.payload.at); log(`${e.type} ${repo}${e.ticket ? ` ${e.ticket}` : ''}`); }
      db.kv(key, JSON.stringify({ since: kept.since, ...(Number.isFinite(newest) && { newest }), ...(resume && { resume, reached, head: newHead }), hash, changed: now(), ...(SEEN[event] && { seen: SEEN[event](body) }) }));
    });
    return added;
  }

  // The list of each repository with a required check, from an hour before the first read, so a main that is red already is seen.
  const mains = () => [...new Set(Object.values(repos() ?? {}).filter(r => r?.github && r.requiredCheck).map(r => `${r.github} main-checked`))]
    .map(id => [id, JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null')?.since ?? now() - 3_600_000]);
  // The culprit runs of each such repository whose main is red or whose repair has no answer yet (a green one is not read).
  const culprits = () => [...new Set(Object.values(repos() ?? {}).filter(r => r?.github && r.requiredCheck && wantsCulprit(db, r.github)).map(r => `${r.github} culprit-runs`))]
    .map(id => [id, JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null')?.since ?? now() - 3_600_000]);

  // No answer from GitHub for `silentMs` is an alarm that names the cause; the poll keeps asking at each pass.
  const SILENT = 'ghpoll:silent';
  function silence(todo) {
    if (!todo.length) { answered = now(); return; } // nothing to read now is no silence
    if (spentUntil > now()) { answered = now(); if (db.alarmed(SILENT).count) db.clearAlarm(SILENT); return; } // a spent limit is a wait, no silence
    const quiet = now() - answered;
    if (quiet < silentMs) { if (db.alarmed(SILENT).count) db.clearAlarm(SILENT); return; }
    const cause = lastCause ? `the last failure was: ${lastCause}` : 'no list was read (nothing waits, or a request never answered)';
    db.alarm({ key: SILENT, text: `the GitHub poll got no answer for ${Math.round(quiet / 60_000)} minutes: ${cause}; it keeps asking`, cause: 'github-poll-silent' });
    answered = now();
  }
  const lists = () => [...watched(db), ...mains(), ...culprits()];

  // The repositories with a run that has not ended, by their slug; null (every one is busy) when the settings name no repositories, so a
  // run cannot be told to be of one.
  function busyRepos() {
    const by = repos() ?? {}, out = new Set();
    if (!Object.values(by).some(r => r?.github)) return null;
    for (const state of ['running', 'waiting', 'interrupted']) for (const r of db.runsIn(state)) {
      const slug = by[db.ticket(r.ticket)?.repo]?.github;
      if (slug) out.add(slug.toLowerCase());
    }
    return out;
  }
  // The lists to ask in this pass. A list with a part still to read, one never read whole, or one a proof needs from an earlier time is
  // never left for later.
  function dueLists(asked) {
    const all = lists(), busy = busyRepos();
    return all.filter(([id, since]) => {
      const [repo, event] = id.split(' '), kept = JSON.parse(db.kv(`ghpoll:${id}`) ?? 'null');
      if (health?.live(repo) && kept && !kept.resume && since >= kept.since && !(SEEN[event] && !kept.seen)) return now() - (asked[id] ?? 0) >= backupMs;
      if (!busy || busy.has(repo.toLowerCase()) || !kept || kept.resume || since < kept.since || (SEEN[event] && !kept.seen)) return true;
      if (now() - (kept.changed ?? 0) < RECENT_MS || wantsCulprit(db, repo)) return true;
      return now() - (asked[id] ?? 0) >= quietMs;
    });
  }

  // One pass over every list a waiting proof or a required check needs. Returns the number of events added; throws the first list's failure after the rest.
  return {
    async pass() {
      keepRepoNames(db, Object.fromEntries(Object.entries(repos() ?? {}).filter(([, r]) => r?.github).map(([k, r]) => [k, r.github])));
      const all = lists().map(([id]) => id), was = JSON.parse(db.kv(ASKED) ?? '{}'), asked = Object.fromEntries(all.filter(id => was[id]).map(id => [id, was[id]]));
      let added = 0, failed = null;
      const todo = dueLists(asked), settings = repos();
      const open = todo.filter(([id]) => !held.has(id)); // a refused list is not asked, so its lack of an answer is no silence beside one that is
      silence(open.length || todo.length < all.length ? open : todo);
      pruneRefused(db, 'github-poll', all);
      for (const [id, since] of todo) {
        // A refused list is read once, then skipped while the settings, the engine start and the sign-in stay the same (src/refused-call.mjs).
        try { const n = await guarded(db, { name: 'github-poll', target: id, settings, named: true }, () => list(id, since)); if (n === SKIPPED) held.add(id); else { held.delete(id); added += n; asked[id] = now(); } } catch (e) {
          if (e?.retryAt && isRateFault(e)) { spentUntil = e.retryAt; continue; } // a spent limit waits: it is no failure of the pass
          if (e?.status) answered = now();
          failed ??= e; lastCause = e?.message ?? String(e);
        }
      }
      // Written when a quiet list was due, not at every pass of a busy one.
      if (todo.some(([id]) => now() - (was[id] ?? 0) >= quietMs)) db.kv(ASKED, JSON.stringify(asked));
      if (failed) throw failed;
      return added;
    },
  };
}
