// The outcome watch. A review may answer a Done-when line with `wait`: the value is not there yet, and the line is looked at
// again later. The line stores its next look, its wake events and its date; between looks the router holds the outcome (no slot,
// no agent). The look at the date that still finds a line at wait asks the owner once: watch 30 more days, or stop watching.
import { DEFAULT_POLICY } from './policy.mjs';
import { ruling } from './questions.mjs';

const DAY = 86_400_000;
export const RESULTS = ['met', 'wait', 'not met'];
export const WATCH_MORE = 'Watch 30 more days', WATCH_STOP = 'Stop watching';
export const lookKey = (outcome, run = '') => `look:${outcome}:${run}`;

// A line's date (ms): an ISO date in its text (the end of that day, UTC), or "within N days" or "within N weeks" from when it was
// stored, else the day it was stored plus watchDays.
export function dueOf(text, stored, days = DEFAULT_POLICY.watchDays) {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text ?? '');
  const end = iso && Date.parse(`${iso[1]}T23:59:59.999Z`);
  if (Number.isFinite(end)) return end;
  const m = /\bwithin\s+(\d+)\s+(day|week)s?\b/i.exec(text ?? '');
  if (m) return stored + Number(m[1]) * (m[2].toLowerCase() === 'week' ? 7 : 1) * DAY;
  return stored + days * DAY;
}

const wakeOk = w => !!w && typeof w === 'object' && !Array.isArray(w) && Array.isArray(w.events) && w.events.length > 0
  && w.events.every(e => typeof e === 'string' && e) && (w.ticket === undefined || (typeof w.ticket === 'string' && !!w.ticket));

// The faults of a review's answer shape, one plain sentence each; empty when it holds. A line answers with `result` (met, wait or
// not met; an older `met` true or false still counts); a wait also gives the minutes to its next look, the value now and the method.
export function shapeFaults(r) {
  const out = [];
  for (const [i, l] of (r.lines ?? []).entries()) {
    const at = `line entry ${i + 1}${Number.isInteger(l?.line) ? ` (line ${l.line})` : ''}`;
    if (l?.result === undefined) { if (typeof l?.met !== 'boolean') out.push(`${at} has no "result": give met, wait or not met`); continue; }
    if (!RESULTS.includes(l.result)) { out.push(`${at} has "result" ${JSON.stringify(l.result)}: give met, wait or not met`); continue; }
    if (l.result !== 'wait') continue;
    if (!(typeof l.next === 'number' && l.next > 0)) out.push(`${at} waits with no "next": the minutes until the next look`);
    if (l.value == null || l.value === '') out.push(`${at} waits with no "value": what you measured now`);
    if (typeof l.method !== 'string' || !l.method.trim()) out.push(`${at} waits with no "method": how you measured, so the next look counts the same way`);
    if (l.wakeOn !== undefined && !wakeOk(l.wakeOn)) out.push(`${at} has a "wakeOn" that is not {"events":["<event type>"],"ticket":"<id>"} (ticket optional)`);
  }
  if (r.verdict === 'wait' && !(r.lines ?? []).some(l => l?.result === 'wait')) out.push('the verdict is wait, but no line has "result": "wait"');
  return out;
}

// The rows judgeLines writes. A wait's next look is clamped to the floor and the ceiling and never set past the line's date; a line
// with no date (the owner stopped watching it) cannot wait: it is not met.
export function judgedRows(r, lines, now, policy = DEFAULT_POLICY) {
  return r.lines.map(l => {
    const state = l.result ?? (l.met ? 'met' : 'not met');
    const row = { line: l.line, state, value: l.value, evidence: l.evidence, method: typeof l.method === 'string' ? l.method : null };
    if (state !== 'wait') return row;
    const due = lines.find(x => x.line === l.line)?.due;
    if (due == null) return { ...row, state: 'not met' };
    const minutes = Math.min(Math.max(l.next * 60_000, policy.watchFloor), policy.watchCeiling);
    return { ...row, next: Math.min(now + minutes, due), wake: l.wakeOn ? JSON.stringify(l.wakeOn) : null };
  });
}

// Why an outcome's next review waits, as { text, until } (the router's hold `watch`), or null when it is due. It waits while no line is open
// or not met, a line is at wait and no date has come, until the earliest next look or a wake event; both also need the floor since
// the last look and a free look under the day's cap. The look at the date needs neither.
export function watchHold(db, id, lines, now = null, policy = DEFAULT_POLICY) {
  const wait = lines.filter(l => l.state === 'wait');
  if (!wait.length || lines.some(l => l.state === 'open' || l.state === 'not met')) return null;
  now ??= db.now();
  const date = Math.min(...wait.map(l => l.due ?? Infinity));
  if (now >= date) return null;
  const looks = db.keyed(lookKey(id)).map(e => e.at);
  const last = Math.max(0, ...looks, ...wait.map(l => l.at ?? 0));
  const today = looks.filter(at => at > now - DAY);
  const gate = Math.max(last + policy.watchFloor, today.length >= policy.watchLooks ? today[today.length - policy.watchLooks] + DAY : 0);
  const next = Math.min(...wait.map(l => l.next ?? Infinity));
  const woke = wait.some(l => { const w = l.wake ? JSON.parse(l.wake) : null; return !!w && [id, w.ticket].filter(Boolean).some(t => db.eventSeen(t, last + 1, w.events)); });
  if (now >= gate && (now >= next || woke)) return null;
  const until = Math.min(date, woke ? gate : Math.max(gate, next));
  return { text: `Watching until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC`, until };
}

// The earliest time a held watch falls due, for the controller's timer; null when nothing is watched.
export function watchDue(db, now = db.now()) {
  const at = [];
  for (const [id, lines] of db.watched()) {
    if (!['new', 'ready'].includes(db.ticket(id)?.stage)) continue;
    const h = watchHold(db, id, lines, now);
    if (h) at.push(h.until);
  }
  return at.length ? Math.min(...at) : null;
}

// The owner's answer to the last-look question, written once, before the next review reads the lines: "Watch 30 more days" moves
// the date of the lines it named; "Stop watching" sets them not met, with no date, so they cannot wait again.
export function applyWatchAnswer(db, id, policy = DEFAULT_POLICY) {
  const q = db.entries(id, 'question').filter(e => e.body?.watch).at(-1);
  const key = q && `watched:${id}:${q.round}`;
  const r = q && ruling(db, id, q, [WATCH_MORE]);
  if (!r || db.entrySeq(key)) return null;
  const lines = q.body.watch;
  db.tx(() => {
    if (r.go) db.watchLines(id, lines, { due: db.now() + policy.watchDays * DAY });
    else if (r.choice === WATCH_STOP) db.watchLines(id, lines, { stop: true });
    db.addEntry({ ticket: id, kind: 'note', key, body: { text: `The owner answered ${r.choice ?? 'in words'} for line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}.` } });
  });
  return r.choice;
}
