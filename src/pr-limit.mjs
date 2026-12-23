// GitHub's limit on new pull requests ("was submitted too quickly (createPullRequest)", "temporarily blocked from content creation"):
// it holds the account, and each new try can lengthen its block. After one refusal no run asks for a pull request until a shared
// wait ends (5 minutes, doubled to 30 on each refusal). Then one run tries first; the others wait for its answer and go on only
// when it passes. A pass clears the wait. Read only by the pull request step (src/steps.mjs); the state is one engine fact.
import { isPrLimit } from './error-kind.mjs';

const KEY = 'github:pr-limit';
export const PR_LIMIT_FIRST = 5 * 60_000;
export const PR_LIMIT_MAX = 30 * 60_000;
// How soon a run that waits for the trying run looks again, and how long a try counts before its run is taken to be lost.
const LOOK = 30_000, STALE = 5 * 60_000;

const read = db => { try { return JSON.parse(db.kv(KEY)) ?? {}; } catch { return {}; } };
const clock = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const card = (ms, why) => Object.assign(new Error(`GitHub takes no new pull requests for now${why ? ` (${why})` : ''}: the next try is at ${clock(ms)}.`), { retryAt: ms });

// Before the call: null when this run may ask GitHub, else the error that holds the step (its words are the card).
export function prLimitHold(db, run) {
  const s = read(db), now = db.now();
  if (!s.wait) return null; // no refusal is on record
  if (now < s.until) return card(s.until);
  if (s.trial && s.trial.run !== run && now - s.trial.at < STALE) return card(now + LOOK, 'another run tries first');
  db.kv(KEY, JSON.stringify({ ...s, trial: { run, at: now } }));
  return null;
}

// After the call: a pass clears the wait; a refusal of this kind sets the next, longer one and returns the error that holds the step.
export function prLimitSettle(db, run, error) {
  if (!error) { db.kvDelete(KEY); return null; }
  const s = read(db);
  if (!isPrLimit(error)) { if (s.trial?.run === run) db.kv(KEY, JSON.stringify({ ...s, trial: null })); return null; }
  // The wait doubles only on the refusal of the run that tried after it ended; a late refusal of a run that asked before the first one came back changes nothing.
  const now = db.now(), wait = !s.wait ? PR_LIMIT_FIRST : s.trial?.run === run ? Math.min(PR_LIMIT_MAX, s.wait * 2) : s.wait;
  const until = !s.wait || s.trial?.run === run || s.until <= now ? now + wait : s.until;
  db.kv(KEY, JSON.stringify({ wait, until, trial: null }));
  return card(until);
}
