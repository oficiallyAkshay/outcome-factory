// GitHub's limits on content ("was submitted too quickly (createPullRequest)", "temporarily blocked from content creation"):
// the pace and the shared wait are the limiter's (src/limiter.mjs, the github row of its settings). This file only words a hold
// the way the page reads it ("the next try is at HH:MM UTC") and tells the limiter what GitHub answered. Read by the pull
// request step (src/steps.mjs), and, as `writeLimiter`, by every adapter that writes to GitHub (src/github-write.mjs takes the turn).
import { isPrLimit, PR_PACE_WORDS, WRITE_PACE_WORDS, PR_REFUSAL_WORDS, WRITE_REFUSAL_WORDS } from './error-kind.mjs';
import { hold, settle } from './limiter.mjs';

const SERVICE = 'github', KIND = 'pr.new';
const clock = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const card = (ms, why, kind) => Object.assign(new Error(`${kind === KIND ? PR_REFUSAL_WORDS : WRITE_REFUSAL_WORDS}${why ? ` (${why})` : ''}: the next try is at ${clock(ms)}.`), { retryAt: ms });
const words = (h, kind) => h && (h.kind === 'pace' ? Object.assign(new Error(`${kind === KIND ? PR_PACE_WORDS : WRITE_PACE_WORDS}: the next try is at ${clock(h.at)}.`), { retryAt: h.at }) : card(h.at, h.why, kind));
// GitHub's refusal of content, or of a write too fast for it (secondary limit): a refusal of any write sets the shared wait.
const REFUSED = /secondary rate limit|abuse detection/i;
const refused = e => isPrLimit(e) || REFUSED.test(String(e?.message ?? e));

// Before the call: null when this run may ask GitHub, else the error that holds the step (its words are the card).
export const prLimitHold = (db, run, { paced = true } = {}) => words(hold(db, SERVICE, KIND, run, { paced }), KIND);

// After the call: a pass clears the wait; a refusal of this kind sets the next, longer one and returns the error that holds the step.
export const prLimitSettle = (db, run, error) => words(settle(db, SERVICE, KIND, run, !error ? 'pass' : refused(error) ? 'refused' : 'other'), KIND);

// The limiter an adapter takes its turn from (adapters/github.mjs, `limiter`): one for each write kind, keyed by the write itself.
export const writeLimiter = db => ({
  hold: (kind, key, { paced = true } = {}) => words(hold(db, SERVICE, kind, key, { paced }), kind),
  settle: (kind, key, error) => words(settle(db, SERVICE, kind, key, !error ? 'pass' : refused(error) ? 'refused' : 'other'), kind),
});
