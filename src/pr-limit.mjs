// GitHub's limit on new pull requests ("was submitted too quickly (createPullRequest)", "temporarily blocked from content creation"):
// it holds the account, and each new try can lengthen its block. After one refusal no run asks for a pull request until a shared
// wait ends (5 minutes, doubled to 30 on each refusal). Then one run tries first; the others wait for its answer and go on only
// when it passes. A pass clears the wait. Read only by the pull request step (src/steps.mjs); the state is one engine fact.
//
// The pace keeps the factory under that limit: each new pull request takes the next turn, one PR_PACE apart, over all repositories.
// GitHub names no number for pull requests: it allows 500 content requests an hour for the account, on all endpoints together, and
// less on some. Live, 2026-12-23: it refused after 44 in an hour, though 72 had passed before. 50 an hour kept most waits that day short.
// A refusal makes the pace half as slow again, up to PR_PACE_MAX, and each pass brings it back a little.
import { isPrLimit, PR_PACE_WORDS } from './error-kind.mjs';

const KEY = 'github:pr-limit';
export const PR_LIMIT_FIRST = 5 * 60_000;
export const PR_LIMIT_MAX = 30 * 60_000;
const PACE_KEY = 'github:pr-pace';
export const PR_PACE = 72_000, PR_PACE_MAX = 4 * 60_000;
// A turn its run did not take in this time is given up (the run was stopped).
const TURN_STALE = 60 * 60_000;
// How soon a run that waits for the trying run looks again, and how long a try counts before its run is taken to be lost.
const LOOK = 30_000, STALE = 5 * 60_000;

const read = db => { try { return JSON.parse(db.kv(KEY)) ?? {}; } catch { return {}; } };
const clock = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const card = (ms, why) => Object.assign(new Error(`GitHub takes no new pull requests for now${why ? ` (${why})` : ''}: the next try is at ${clock(ms)}.`), { retryAt: ms });

const readPace = db => { let p; try { p = JSON.parse(db.kv(PACE_KEY)); } catch { /* none yet */ } return { gap: PR_PACE, next: 0, turns: {}, ...p }; };
const writePace = (db, p) => db.kv(PACE_KEY, JSON.stringify(p));

// This run's turn: null when it is now, else the error that holds the step until then. A run keeps the turn it was given.
const paceHold = (db, run) => db.tx(() => {
  const p = readPace(db), now = db.now();
  for (const [r, at] of Object.entries(p.turns)) if (now - at > TURN_STALE) delete p.turns[r];
  const at = p.turns[run] ?? Math.max(now, p.next);
  if (p.turns[run] === undefined) p.next = at + p.gap;
  if (at <= now) delete p.turns[run]; else p.turns[run] = at;
  writePace(db, p);
  return at <= now ? null : Object.assign(new Error(`${PR_PACE_WORDS}: the next try is at ${clock(at)}.`), { retryAt: at });
});
// The pace after GitHub's answer. A refusal takes every turn back: they are given again once the wait ends, so no crowd goes out then.
const paceSlower = db => { const p = readPace(db); writePace(db, { gap: Math.min(PR_PACE_MAX, p.gap * 1.5), next: 0, turns: {} }); };
const paceFaster = db => { const p = readPace(db); if (p.gap > PR_PACE) writePace(db, { ...p, gap: Math.max(PR_PACE, p.gap * .95) }); };

// Before the call: null when this run may ask GitHub, else the error that holds the step (its words are the card).
export function prLimitHold(db, run, { paced = true } = {}) {
  const s = read(db), now = db.now();
  if (!s.wait) return paced ? paceHold(db, run) : null; // no refusal is on record
  if (now < s.until) return card(s.until);
  if (s.trial && s.trial.run !== run && now - s.trial.at < STALE) return card(now + LOOK, 'another run tries first');
  db.kv(KEY, JSON.stringify({ ...s, trial: { run, at: now } }));
  return null;
}

// After the call: a pass clears the wait; a refusal of this kind sets the next, longer one and returns the error that holds the step.
export function prLimitSettle(db, run, error) {
  const s = read(db);
  if (!error) {
    if (s.wait) { db.kvDelete(KEY); const p = readPace(db); writePace(db, { ...p, next: Math.max(p.next, db.now() + p.gap) }); } // the try that passed was a turn too
    paceFaster(db);
    return null;
  }
  if (!isPrLimit(error)) { if (s.trial?.run === run) db.kv(KEY, JSON.stringify({ ...s, trial: null })); return null; }
  // The wait doubles only on the refusal of the run that tried after it ended; a late refusal of a run that asked before the first one came back changes nothing.
  const now = db.now(), wait = !s.wait ? PR_LIMIT_FIRST : s.trial?.run === run ? Math.min(PR_LIMIT_MAX, s.wait * 2) : s.wait;
  const until = !s.wait || s.trial?.run === run || s.until <= now ? now + wait : s.until;
  if (!s.wait || s.trial?.run === run) paceSlower(db); // once for each refusal that sets a wait
  db.kv(KEY, JSON.stringify({ wait, until, trial: null }));
  return card(until);
}
