// GitHub's limit on new pull requests ("was submitted too quickly (createPullRequest)", "temporarily blocked from content creation"):
// the pace and the shared wait are the limiter's (src/limiter.mjs, the github row of its settings). This file only words a hold
// the way the page reads it ("the next try is at HH:MM UTC") and tells the limiter what GitHub answered. Read only by the pull
// request step (src/steps.mjs).
import { isPrLimit, PR_PACE_WORDS } from './error-kind.mjs';
import { hold, settle } from './limiter.mjs';

const SERVICE = 'github', KIND = 'pr.new';
const clock = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const card = (ms, why) => Object.assign(new Error(`GitHub takes no new pull requests for now${why ? ` (${why})` : ''}: the next try is at ${clock(ms)}.`), { retryAt: ms });
const words = h => h && (h.kind === 'pace' ? Object.assign(new Error(`${PR_PACE_WORDS}: the next try is at ${clock(h.at)}.`), { retryAt: h.at }) : card(h.at, h.why));

// Before the call: null when this run may ask GitHub, else the error that holds the step (its words are the card).
export const prLimitHold = (db, run, { paced = true } = {}) => words(hold(db, SERVICE, KIND, run, { paced }));

// After the call: a pass clears the wait; a refusal of this kind sets the next, longer one and returns the error that holds the step.
export const prLimitSettle = (db, run, error) => words(settle(db, SERVICE, KIND, run, !error ? 'pass' : isPrLimit(error) ? 'refused' : 'other'));
