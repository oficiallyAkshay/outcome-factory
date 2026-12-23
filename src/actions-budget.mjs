// A used-up Actions budget: GitHub starts no check in a private repository, and each such check fails in seconds with no step run
// and an annotation that names the budget (live, 2026-12-23). That is no failed test, so a run whose checks fail this way waits at
// its check with no fault, no new build step and no question of its own. One alarm for the whole account names the budget and how
// many pull requests wait; one question asks the owner once. While it stands, the oldest waiting pull request has its checks run
// again every 15 minutes. When they start, the others run again, the oldest first, and the alarm clears.
import { raise } from './questions.mjs';
import { BUDGET_WORDS } from './error-kind.mjs';

export const BUDGET_KEY = 'budget:actions';
export const BUDGET_LOOK_MS = 15 * 60_000, BUDGET_SETTLE_MS = 60_000;
const ANSWER = 'Budget fixed';

const read = db => { try { return { waiting: [], probe: null, last: null, round: null, asked: null, ...JSON.parse(db.kv(BUDGET_KEY) ?? 'null') }; } catch { return { waiting: [], probe: null, last: null, round: null }; } };
const write = (db, s) => db.kv(BUDGET_KEY, JSON.stringify(s));
const text = n => `${BUDGET_WORDS} ${n} pull request${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for their checks.`;

// The checks of this run's pull request failed with a budget refusal. Returns what the wait says: { soon } (ms to look again).
export async function budgetHold(db, { ticket, pr, rerun, adapters, rules }) {
  const s = read(db), now = db.now();
  if (!s.waiting.some(w => w.ticket === ticket.id)) s.waiting.push({ ticket: ticket.id, pr, since: now });
  s.last ??= now;
  // The probe came back refused again: the next one is 15 minutes after this look.
  if (s.probe && s.probe.ticket === ticket.id && now - s.probe.at >= BUDGET_SETTLE_MS) { s.probe = null; s.last = now; }
  db.alarm({ key: BUDGET_KEY, ticket: s.waiting[0].ticket, text: text(s.waiting.length) });
  if (s.round === null) {
    s.asked = ticket.id;
    s.round = await raise(db, ticket.id, { quoted: true, text: 'Is the Actions budget of the code host fixed?', body: `GitHub starts no check in the private repositories: the Actions budget of the account is used up. ${s.waiting.length} pull request${s.waiting.length === 1 ? '' : 's'} wait for their checks, with no fault. The engine tries one check again every 15 minutes and starts the others when it runs. Answer once the budget is fixed, or leave it: the engine finds out by itself.`, choices: [{ label: ANSWER, description: 'The waiting pull requests run their checks again now.' }], class: 'money', suggestion: 'Raise the budget or fix the payment, then answer Budget fixed', evidence: BUDGET_WORDS }, adapters, rules);
  }
  let soon = BUDGET_LOOK_MS;
  const due = !s.probe && now - s.last >= BUDGET_LOOK_MS && s.waiting[0].ticket === ticket.id;
  if (due) {
    try { await rerun(ticket.id, pr); s.probe = { ticket: ticket.id, at: now }; soon = BUDGET_SETTLE_MS; } catch { /* the next look tries again */ }
  } else if (s.probe?.ticket === ticket.id) soon = BUDGET_SETTLE_MS;
  write(db, s);
  return { soon };
}

// A look at a run's checks that is no budget refusal. When it is the probe's, and its checks have had time to start, the budget is
// back: the alarm clears and every other waiting pull request runs its checks again, the oldest first.
export async function budgetOver(db, { ticket, rerun }) {
  const s = read(db);
  if (!s.waiting.some(w => w.ticket === ticket.id)) return false;
  if (s.probe?.ticket !== ticket.id) { s.waiting = s.waiting.filter(w => w.ticket !== ticket.id); write(db, s); return false; }
  if (db.now() - s.probe.at < BUDGET_SETTLE_MS) return false;
  const others = s.waiting.filter(w => w.ticket !== ticket.id).sort((a, b) => a.since - b.since), kept = [];
  for (const w of others) { try { await rerun(w.ticket, w.pr); } catch { kept.push(w); } }
  db.clearAlarm(BUDGET_KEY);
  if (s.round !== null && s.asked && !db.entries(s.asked, 'answer').some(x => x.round === s.round)) {
    db.addEntry({ ticket: s.asked, kind: 'answer', round: s.round, body: { choice: ANSWER } });
  }
  write(db, { waiting: kept, probe: null, last: kept.length ? db.now() : null, round: null });
  return true;
}
