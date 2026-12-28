// One phone alert for each alarm only the owner can clear (class `owner`, src/alarm-classes.mjs). A pass reads every owner alarm row,
// a cleared one too, so an alarm that rose and cleared between two passes is still told. The board database keeps, for each cause, its
// first raise, when a phone accepted its alert and when it cleared (`push:cause:<cause>`): nothing is sent twice for a cause until it
// has been clear for 24 hours, and not again after a restart. A send no phone accepted is tried again every 5 minutes. The alert of
// a question (the Actions budget, the code host billing) is the message of its cause: the pass sends none and records that one.
import { DAY } from './time.mjs';
import { familyOf, todoOf, cleanCause } from './alarm-classes.mjs';
import { billingHold } from './router.mjs';
import { FIX_TITLE } from './alarm-fix.mjs';
import { readFacts as engineFacts } from './engine-facts.mjs';
import { syncPauses } from './pause-record.mjs';
import { ended } from './board-facts.mjs';

export const CAUSE = 'push:cause:', RAN = 'push:alarms-ran', ACCEPTED = 'push:accepted', ACCEPTED_QUESTIONS = 'push:accepted:questions';
export const CAPACITY_KEY = 'capacity', RETRY_MS = 5 * 60_000, ON_TIME_MS = 5 * 60_000, LATE_MS = 10 * 60_000;
const ASKS = new Set(['budget', 'billing']); // a cause whose own question already sends its alert

const num = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const read = (db, cause) => { try { return db.kvJson(CAUSE + cause); } catch { return null; } };
const owners = db => db.alarmRows().filter(r => r.class === 'owner');
const causeOfRow = r => r.cause ?? r.key;

// The alarms the engine itself keeps for an owner cause that has no writer of its own: every account spent, and a billing hold.
export function reconcile(db, now = db.now()) {
  const until = db.capacityUntil();
  syncPauses(db, { owner: engineFacts(db).paused === true, guard: db.guardReason(), capacity: until && until > now ? until : null });
  if (until && until > now) db.alarm({ key: CAPACITY_KEY, text: `Every account is spent: new runs wait until ${new Date(until).toISOString()}.` });
  else db.clearAlarm(CAPACITY_KEY);
  const repos = new Set(db.keyed('billing:').map(e => e.body?.repo ?? ''));
  for (const k of owners(db).filter(r => r.count > 0 && r.key.startsWith('billing:')).map(r => r.key.slice('billing:'.length))) repos.add(k);
  for (const repo of repos) {
    const key = `billing:${repo}`;
    if (billingHold(db, repo)) db.alarm({ key, text: `The code host billing holds new work${repo ? ` in ${repo}` : ''}.`, cause: repo || 'repository' });
    else db.clearAlarm(key);
  }
}

// The owner alarms grouped by cause: { cause, rows, first (of the newest episode), standing, cleared (when the last one cleared) }.
function groups(db) {
  const by = new Map();
  for (const r of owners(db)) by.set(causeOfRow(r), [...(by.get(causeOfRow(r)) ?? []), r]);
  return [...by].map(([cause, rows]) => {
    const standing = rows.some(r => r.count > 0);
    return { cause, rows, key: rows[0].key, first: Math.max(...rows.map(r => r.first)), standing, cleared: standing ? null : Math.max(...rows.map(r => r.last)) };
  });
}

/**
 * One pass. `send(alert)` answers { sent }; `state` keeps the wait of the settle time between passes. Returns the number of causes told.
 */
export async function ownerPass(db, { send, alertOf, now, settleMs, state }) {
  const t = now();
  reconcile(db, t);
  const due = [];
  for (const g of groups(db)) {
    let rec = read(db, g.cause), dirty = false;
    if (!rec || (rec.ep !== g.first && rec.cleared != null && g.first - rec.cleared >= DAY)) { rec = { first: g.first, ep: g.first, sent: null, n: 0, cleared: null, retry: null }; dirty = true; }
    if (rec.ep !== g.first) { rec.ep = g.first; dirty = true; }
    if (rec.cleared !== g.cleared) { rec.cleared = g.cleared; dirty = true; }
    if (rec.sent == null) {
      if (ASKS.has(familyOf(g.key))) {
        const q = num(db.kv(ACCEPTED_QUESTIONS));
        if (q != null && q >= rec.first) { rec.sent = q; rec.n = 1; dirty = true; }
      } else if ((rec.retry ?? 0) <= t) due.push({ g, rec });
    }
    if (dirty) db.kvJson(CAUSE + g.cause, rec);
  }
  if (!(t - Number(db.kv(RAN) ?? 0) < 60_000)) db.kv(RAN, String(t));
  if (!due.length) { state.pending = null; return 0; }
  state.pending ??= t;
  if (t - state.pending < settleMs) return 0;
  state.pending = null;
  const out = await send(alertOf('alarm', due.length));
  for (const { g, rec } of due) {
    if (out?.sent > 0) { rec.sent = t; rec.n = (rec.n ?? 0) + 1; rec.retry = null; }
    else rec.retry = t + RETRY_MS;
    db.kvJson(CAUSE + g.cause, rec);
  }
  return out?.sent > 0 ? due.length : 0;
}

// What GET /api/stats lists for an owner alarm besides the `engine:` ones.
export const ownerAlarms = db => db.alarms().filter(a => a.class === 'owner' && !a.key.startsWith('engine:')).map(a => ({ key: a.key, text: a.text, todo: todoOf(a.key) }));

// The check `alarms check messages`: one number, the goal 0 (docs/reference/alarms.md).
export function messagesCount(db, { now = db.now() } = {}) {
  let n = 0;
  const all = groups(db);
  for (const g of all) {
    const rec = read(db, g.cause), first = rec?.first ?? g.first;
    if (now - first > DAY || now - first <= ON_TIME_MS) continue;
    if (rec?.sent == null || rec.sent - first > ON_TIME_MS || (rec.n ?? 0) > 1) n++;
  }
  n += all.filter(g => g.standing && !todoOf(g.rows.find(r => r.count > 0)?.key)).length;
  const causes = new Set(all.flatMap(g => [g.cause, cleanCause(g.cause)]));
  n += db.tickets().filter(t => { const m = FIX_TITLE.exec(t.title ?? ''); return m && !ended(t) && (causes.has(m[1]) || causes.has(cleanCause(m[1]))); }).length;
  const ran = num(db.kv(RAN));
  if (!ran || now - ran > LATE_MS) n++;
  const acc = num(db.kv(ACCEPTED));
  if (!acc || now - acc > DAY) n++;
  return n;
}
