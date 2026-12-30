// The copy check of every route that files audit findings (the filing door, the tree filer and the owner's picks): a finding is compared
// by meaning (what is wrong, and where) with the open tickets of its repository and with those finished since the audit started. A copy
// is not filed, and the one that covers it is named. Pure reads of the board; a read that fails throws, so the route files nothing and
// tells the audit why (copyRefusal).
import { wordsOf } from './instructions.mjs';
import { withKey } from './stage.mjs';
import { auditTitle } from './audit-shape.mjs';
import { isGate, ended, isOutcome } from './board-facts.mjs';

// The routes that file audit findings, each with the file that holds it and the call that runs the check there. A test lists them
// (tests/audit-copy.test.mjs): it fails when a route's file lacks its call, and when a file that files tickets is in neither this list
// nor FILERS_OF_OTHER_WORK.
export const AUDIT_ROUTES = Object.freeze([
  { route: 'the filing door: audit runbook, design audit, PostHog audit, the filing plan of a result, the chat', file: 'src/filing-door.mjs', call: 'placePlan(' },
  { route: 'the tree filer: an audit pick plan, a review verdict `files`, and the owner\'s picks', file: 'src/outcome-file.mjs', call: 'copyOf(' },
  { route: 'the owner\'s answer on a build finding', file: 'src/build-findings.mjs', call: 'copyOf(' },
]);
// The other files that file tickets, each with its reason: none of them files an audit finding on its own.
export const FILERS_OF_OTHER_WORK = Object.freeze({
  'src/child.mjs': 'the one writer every route calls',
  'src/fixes.mjs': 'the engine\'s own fault fixes: they reuse an open fix of the same cause (coveredBy)',
  'src/follow-up.mjs': 'a follow-up of one ticket, no audit finding',
  'src/workflows.mjs': 'the steps a runbook declares itself, no audit finding',
  'src/api.mjs': 'POST /api/filing calls the door',
  'src/chat-answers.mjs': 'an answer in a chat files through the door',
  'src/chats-runs.mjs': 'a chat run files through the door',
  'src/picks.mjs': 'an owner\'s pick files through the tree filer',
  'src/steps.mjs': 'a review\'s plan: each ticket first meets coveredBy (src/fixes.mjs), and its plan trees file through the tree filer',
  'bin/of.mjs': 'the command line calls the door',
});

const STOP = new Set(['when', 'are', 'not', 'was', 'all', 'can', 'any', 'one', 'each', 'every', 'now', 'too', 'does', 'still', 'because', 'has', 'have', 'its', 'than', 'then', 'also', 'into']);
const stem = w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
// The words of a text that say what is wrong and where: stems, no small word.
export const faultWords = text => new Set([...wordsOf(String(text ?? '').split('\n')[0]).values()].map(stem).filter(w => /\d/.test(w) || !STOP.has(w)));

// Do two texts name one fault? At least 3 words each and three quarters of the shorter one in the longer, or two words each that are
// both shared. A number one holds and the other lacks is other work (a round, a count). Pure.
export function sameFault(a, b) {
  const x = a instanceof Set ? a : faultWords(a), y = b instanceof Set ? b : faultWords(b);
  const small = Math.min(x.size, y.size);
  if (small < 2) return false;
  const apart = [...x, ...y].some(w => /\d/.test(w) && !(x.has(w) && y.has(w)));
  if (apart) return false;
  const both = [...x].filter(w => y.has(w)).length;
  return small === 2 ? both === 2 && Math.max(x.size, y.size) <= 3 : both / small >= 0.75;
}

const titleOf = t => withKey(t?.title ?? '', null);
const DAYS = 14 * 86_400_000;
// The start of an audit: the newest audit ticket of its round (by its creation time), else the round's own, else 14 days back. Pure.
export function auditStart(db, round, now = Date.now()) {
  const r = round ? db.ticket(round) : null;
  const audits = round ? db.children(round).filter(t => !isGate(t) && auditTitle(t)).map(t => Number(t.created)).filter(Number.isFinite) : [];
  const own = Number(r?.created);
  return audits.length ? Math.max(...audits) : Number.isFinite(own) ? own : now - DAYS;
}

// The tickets a finding may be a copy of: work tickets of its repository (a ticket of another repository is other work), open, or
// finished since `since`. An outcome head, a question, an audit, a cancelled ticket and the ids in `skip` are left out.
export function copyPool(db, { repo = null, since = 0, skip = [], parentJob = 'review' } = {}) {
  const no = new Set(skip);
  return db.tickets().filter(t => !no.has(t.id) && !isGate(t) && !isOutcome(db, t, parentJob) && !auditTitle(t) && !(repo && t.repo && t.repo !== repo)
    && t.intent !== 'cancelled' && (!ended(t) || (t.stage === 'done' && t.intent !== 'cancelled' && Number(t.updated) >= since)));
}

// The ticket that already covers a finding, or null: { id, title, open }. cand: { title, repo }. pool: copyPool(...).
export function copyOf(cand, pool) {
  const mine = faultWords(withKey(cand?.title ?? '', null));
  for (const t of pool) if (!(cand?.repo && t.repo && t.repo !== cand.repo) && sameFault(mine, faultWords(titleOf(t)))) return { id: t.id, title: titleOf(t), open: !ended(t) };
  return null;
}

// Each candidate of a filing in order: [{ cand, copy }]. A candidate that repeats an earlier candidate of the same filing is covered by
// that one: { key }. keep(c) says that a candidate is the filing's own (an earlier send made it) and is never a copy. Throws when the
// board cannot be read: the caller files nothing and says why (copyRefusal).
export function copiesOf(db, cands, { round = null, skip = [], keep = () => false, parentJob = 'review', since = auditStart(db, round) } = {}) {
  const pools = new Map(), seen = [];
  const poolOf = repo => { if (!pools.has(repo ?? '')) pools.set(repo ?? '', copyPool(db, { repo, since, skip, parentJob })); return pools.get(repo ?? ''); };
  return cands.map(cand => {
    if (keep(cand)) { seen.push({ cand, words: faultWords(withKey(cand.title, null)) }); return { cand, copy: null }; }
    const words = faultWords(withKey(cand.title, null));
    const twin = seen.find(s => !(cand.repo && s.cand.repo && s.cand.repo !== cand.repo) && sameFault(words, s.words));
    const copy = twin ? { key: twin.cand.key, id: null, title: twin.cand.title, open: true } : copyOf(cand, poolOf(cand.repo ?? null));
    if (!copy) seen.push({ cand, words });
    return { cand, copy };
  });
}

// The words a route says when the check could not run.
export const copyRefusal = e => `the copy check could not run (${String(e?.message ?? e).slice(0, 160)}): nothing is filed. Send the plan again when the board can be read`;
