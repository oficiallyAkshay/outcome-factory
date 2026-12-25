// GitHub's limits on content ("was submitted too quickly (createPullRequest)", "temporarily blocked from content creation"):
// the pace and the shared wait are the limiter's (src/limiter.mjs, the github row of its settings). This file only words a hold
// the way the page reads it ("the next try is at HH:MM UTC") and tells the limiter what GitHub answered. Read by the pull
// request step (src/steps.mjs), and, as `writeLimiter`, by every adapter that writes to GitHub (src/github-write.mjs takes the turn).
import { isPrLimit, PR_PACE_WORDS, WRITE_PACE_WORDS, PR_REFUSAL_WORDS, WRITE_REFUSAL_WORDS } from './error-kind.mjs';
import { hold, settle, release } from './limiter.mjs';
import { urgentTicket } from './merge-turn.mjs';

const SERVICE = 'github', KIND = 'pr.new';
const clock = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const card = (ms, why, kind) => Object.assign(new Error(`${kind === KIND ? PR_REFUSAL_WORDS : WRITE_REFUSAL_WORDS}${why ? ` (${why})` : ''}: the next try is at ${clock(ms)}.`), { retryAt: ms });
const words = (h, kind) => h && (h.kind === 'pace' ? Object.assign(new Error(`${kind === KIND ? PR_PACE_WORDS : WRITE_PACE_WORDS}: the next try is at ${clock(h.at)}.`), { retryAt: h.at }) : card(h.at, h.why, kind));
// GitHub's refusal of content, or of a write too fast for it (secondary limit): a refusal of any write sets the shared wait.
const REFUSED = /secondary rate limit|abuse detection/i;
// The wait GitHub names, in ms: a retry-after on the error (seconds), or "try again in N seconds|minutes" in its words; 0 when it names none.
export function namedWait(e) {
  const h = Number(e?.retryAfter ?? e?.headers?.['retry-after']);
  if (Number.isFinite(h) && h > 0) return h * 1000;
  const m = /(?:retry|try again)[^0-9]{0,20}(\d+)\s*(second|minute|sec|min)/i.exec(String(e?.message ?? ''));
  return m ? Number(m[1]) * (/^min/i.test(m[2]) ? 60_000 : 1000) : 0;
}
// What a failed write says, for the limiter's fault record: the HTTP status when there is one, then the first line of the words.
export const causeOf = e => { const m = String(e?.message ?? e ?? ''), h = /HTTP (\d{3})/.exec(m); return `${h ? `http ${h[1]}: ` : ''}${m.split('\n')[0]}`.slice(0, 200); };
// Our own push check refused the push and GitHub said nothing, so no write reached GitHub.
export const keptHere = e => { const m = String(e?.message ?? e ?? ''); return /(?:^|exited \d+: )(?:spillproof pre-push|push guard): refused: /m.test(m) && !/remote: |\[(?:remote )?rejected\]/.test(m); };
const refused = e => isPrLimit(e) || REFUSED.test(String(e?.message ?? e));

// Before the call: null when this run may ask GitHub, else the error that holds the step (its words are the card).
// rank: 'urgent' goes before the queue, 'bulk' after it (src/limiter.mjs); `rankOf` reads it from the ticket.
export const prLimitHold = (db, run, { paced = true, rank } = {}) => words(hold(db, SERVICE, KIND, run, { paced, ...(rank && { rank }) }), KIND);

// An urgent ticket (its own priority or that of an outcome above it) goes first; a ticket whose job has made many issues goes last.
export const BULK_MADE = 5;
export const rankOf = (db, ticket) => urgentTicket(db, ticket) ? 'urgent' : db.entries(ticket.id, 'made').length >= BULK_MADE ? 'bulk' : 'normal';

// After the call: a pass clears the wait; a refusal of this kind sets the next, longer one and returns the error that holds the step.
export const prLimitSettle = (db, run, error) => words(settle(db, SERVICE, KIND, run, !error ? 'pass' : refused(error) ? 'refused' : 'other'), KIND);

// The limiter an adapter takes its turn from (adapters/github.mjs, `limiter`): one for each write kind, keyed by the write itself.
export const writeLimiter = db => ({
  hold: (kind, key, { paced = true } = {}) => words(hold(db, SERVICE, kind, key, { paced }), kind),
  settle: (kind, key, error) => words(settle(db, SERVICE, kind, key, !error ? 'pass' : refused(error) ? 'refused' : 'other', { after: error ? namedWait(error) : 0, cause: error ? causeOf(error) : '', sent: !(kind === 'git.push' && error && keptHere(error)) }), kind),
  // The run ended or was lost: its turn goes back.
  giveBack: key => release(db, SERVICE, key),
});
