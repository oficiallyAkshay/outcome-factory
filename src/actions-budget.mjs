// A used-up Actions budget: GitHub starts no check in a private repository, and each such check fails in seconds with no step run
// and an annotation that names the budget (live, 2026-12-23). That is no failed test, so a run whose checks fail this way waits at
// its check with no fault, no new build step and no question of its own. One alarm for the whole account names the budget and how
// many pull requests wait; one question asks the owner once. While it stands, the oldest waiting pull request has its checks run
// again every 15 minutes, started by any waiting run that is looked at or else by the engine's own pass (budgetPass): the ticket that
// carries the question is never looked at. When they start, the others run again, the oldest first, and the alarm clears.
import { raise } from './questions.mjs';
import { BUDGET_WORDS } from './error-kind.mjs';
import { event } from './until.mjs';
import { CLOSED_STAGE } from './stage.mjs';

export const BUDGET_KEY = 'budget:actions';
export const BUDGET_OVER = 'budget.over';
export const BUDGET_LOOK_MS = 15 * 60_000, BUDGET_SETTLE_MS = 60_000;
const ANSWER = 'Budget fixed';

const read = db => { try { return { waiting: [], probe: null, last: null, round: null, asked: null, ...db.kvJson(BUDGET_KEY) }; } catch { return { waiting: [], probe: null, last: null, round: null }; } };
const write = (db, s) => db.kvJson(BUDGET_KEY, s);
// A change of the record after an await: read it again and change only the fields that changed, never store a record read before the await.
const patch = (db, fn) => { const s = read(db); fn(s); write(db, s); return s; };
const text = n => `${BUDGET_WORDS} ${n} pull request${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for their checks.`;

// The checks of this run's pull request failed with a budget refusal. Returns what the wait says: { soon } (ms to look again).
export async function budgetHold(db, { ticket, pr, rerun, adapters, rules }) {
  const now = db.now();
  let s = patch(db, s => {
    if (!s.waiting.some(w => w.ticket === ticket.id)) s.waiting.push({ ticket: ticket.id, pr, since: now });
    s.last ??= now;
    // The probe came back refused again: the next one is 15 minutes after this look.
    if (s.probe && s.probe.ticket === ticket.id && now - s.probe.at >= BUDGET_SETTLE_MS) { s.probe = null; s.last = now; }
  });
  db.alarm({ key: BUDGET_KEY, ticket: s.waiting[0].ticket, text: text(s.waiting.length) });
  if (s.round === null) {
    patch(db, c => { c.asked = ticket.id; });
    const round = await raise(db, ticket.id, { need: { kind: 'budget' }, quoted: true, text: 'Is the Actions budget of the code host fixed?', body: `GitHub starts no check in the private repositories: the Actions budget of the account is used up. ${s.waiting.length} pull request${s.waiting.length === 1 ? '' : 's'} wait for their checks, with no fault. The engine tries one check again every 15 minutes and starts the others when it runs. Answer once the budget is fixed, or leave it: the engine finds out by itself.`, choices: [{ label: ANSWER, description: 'The waiting pull requests run their checks again now.' }], class: 'money', suggestion: 'Raise the budget or fix the payment, then answer Budget fixed', evidence: BUDGET_WORDS }, adapters, rules);
    s = patch(db, c => { c.round = round; });
  }
  let soon = BUDGET_LOOK_MS;
  if (!s.probe && now - s.last >= BUDGET_LOOK_MS) {
    try { await rerun(ticket.id, pr); patch(db, c => { c.probe = { ticket: ticket.id, at: now }; }); soon = BUDGET_SETTLE_MS; } catch { /* the next look tries again */ }
  } else if (s.probe?.ticket === ticket.id) soon = BUDGET_SETTLE_MS;
  // The run looks again at its time, or when the probe says the checks start again: no other event wakes it, and it holds no slot.
  return { soon, until: event([BUDGET_OVER], { recheck: false, at: now + soon }) };
}

const ownAsk = q => /actions budget/i.test([q?.body?.text, q?.body?.body, q?.body?.evidence].flat().join('\n'));
const closeWith = q => (q.body?.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label)).find(l => /try again|retry|fixed/i.test(String(l)));

// The engine's own pass, every tick: a ticket that asked its own question about the budget joins the hold (its question closes with a
// note and its run looks again), a waiting pull request that is gone leaves it, and the probe starts or is read with no run looked at.
export async function budgetPass(db, { rerun, view }) {
  const s = read(db), now = db.now();
  let changed = false;
  for (const id of db.openQuestionIds()) {
    const q = db.openQuestion(id), pick = q && id !== s.asked && ownAsk(q) && closeWith(q);
    const run = pick && [...db.runsOf(id)].reverse().find(r => db.pr(r.id) !== null);
    if (!run) continue;
    db.tx(() => {
      db.addEntry({ ticket: id, kind: 'note', round: q.round, key: `settled:${id}:${q.round}`, body: { text: `Question ${q.round} is closed: the Actions budget is one hold for the whole account now, and this pull request runs its checks again when the budget is back.` } });
      db.addEntry({ ticket: id, kind: 'answer', round: q.round, key: `a:${id}:${q.round}`, body: { choice: pick, text: '', note: 'closed by the Actions budget hold' } });
      db.refreshStage(id);
    });
    if (!s.waiting.some(w => w.ticket === id)) s.waiting.push({ ticket: id, pr: db.pr(run.id), since: now });
    changed = true;
  }
  const open = s.waiting.filter(w => !CLOSED_STAGE.includes(db.ticket(w.ticket)?.stage ?? 'done'));
  if (open.length !== s.waiting.length) { s.waiting = open; changed = true; }
  if (!s.waiting.length) { if (changed) write(db, s); return; }
  if (s.last == null) { s.last = now; changed = true; }
  if (changed) write(db, s); // stored before the first await below: what follows changes only its own fields
  changed = false;
  db.alarm({ key: BUDGET_KEY, ticket: s.asked ?? s.waiting[0].ticket, text: text(s.waiting.length) });
  const first = [...s.waiting].sort((a, b) => a.since - b.since)[0];
  if (!s.probe && now - s.last >= BUDGET_LOOK_MS) {
    try { await rerun(first.ticket, first.pr); patch(db, c => { c.probe = { ticket: first.ticket, at: now }; }); } catch { /* the next pass tries again */ }
  } else if (s.probe && now - s.probe.at >= BUDGET_SETTLE_MS && db.ticket(s.probe.ticket)) {
    const p = s.waiting.find(w => w.ticket === s.probe.ticket), v = p && await view(p.ticket, p.pr).catch(() => null);
    if (v === 'refused') patch(db, c => { if (c.probe?.ticket === s.probe.ticket) { c.probe = null; c.last = now; } });
    else if (v === 'started') { await budgetOver(db, { ticket: { id: s.probe.ticket }, rerun }); return; }
  }
}

// A look at a run's checks that is no budget refusal. When it is the probe's, and its checks have had time to start, the budget is
// back: the alarm clears and every other waiting pull request runs its checks again, the oldest first.
export async function budgetOver(db, { ticket, rerun }) {
  const s = read(db);
  if (!s.waiting.some(w => w.ticket === ticket.id)) return false;
  if (s.probe?.ticket !== ticket.id) { s.waiting = s.waiting.filter(w => w.ticket !== ticket.id); write(db, s); return false; }
  if (db.now() - s.probe.at < BUDGET_SETTLE_MS) return false;
  const others = s.waiting.filter(w => w.ticket !== ticket.id).sort((a, b) => a.since - b.since), kept = [], seen = s.waiting.map(w => w.ticket);
  for (const w of others) { try { await rerun(w.ticket, w.pr); } catch { kept.push(w); } }
  for (const w of s.waiting) db.addEvent({ key: `engine:${BUDGET_OVER}:${w.ticket}:${db.now()}`, source: 'engine', type: BUDGET_OVER, ticket: w.ticket, payload: {} }, { handled: true });
  db.clearAlarm(BUDGET_KEY);
  if (s.round !== null && s.asked && !db.entries(s.asked, 'answer').some(x => x.round === s.round)) {
    db.addEntry({ ticket: s.asked, kind: 'answer', round: s.round, body: { choice: ANSWER, note: 'closed by the Actions budget hold' } }); // an engine write: the note keeps it from counting as his answer (src/inputs.mjs fromOwner)
  }
  // A pull request that joined the hold during the reruns stays in it.
  const keep = new Set(kept.map(w => w.ticket));
  patch(db, c => { c.waiting = c.waiting.filter(w => keep.has(w.ticket) || !seen.includes(w.ticket)); c.probe = null; c.last = c.waiting.length ? db.now() : null; c.round = null; });
  return true;
}
