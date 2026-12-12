// The outcome watch. A review may answer a Done-when line with `wait`: the value is not there yet, and the line is looked at
// again later. The line stores its next look, its wake events and its date; between looks the router holds the outcome (no slot,
// no agent). The look at the date that still finds a line at wait asks the owner once: watch 30 more days, or stop watching.
import { DEFAULT_POLICY } from './policy.mjs';
import { ruling } from './questions.mjs';
import { dueOf as dateOf } from './due.mjs';

const DAY = 86_400_000;
export const RESULTS = ['met', 'wait', 'not met'];
export const WATCH_MORE = 'Watch 30 more days', WATCH_STOP = 'Stop watching';
export const lookKey = (outcome, run = '') => `look:${outcome}:${run}`;

// A line's date (ms): see due.mjs; the days past storing default to the policy's watchDays.
export const dueOf = (text, stored, days = DEFAULT_POLICY.watchDays) => dateOf(text, stored, days);

const wakeOk = w => !!w && typeof w === 'object' && !Array.isArray(w) && Array.isArray(w.events) && w.events.length > 0
  && w.events.every(e => typeof e === 'string' && e) && (w.ticket === undefined || (typeof w.ticket === 'string' && !!w.ticket));

// The faults of a review's answer shape, one plain sentence each; empty when it holds. A line answers with `result` (met, wait or
// not met; an older `met` true or false still counts); a wait also gives the minutes to its next look, the value now and the method.
// A line not met may give "waits": the other lines of the outcome it waits on (count: how many it has), or "owner".
export function shapeFaults(r, count = Infinity) {
  const out = [];
  for (const [i, l] of (r.lines ?? []).entries()) {
    const at = `line entry ${i + 1}${Number.isInteger(l?.line) ? ` (line ${l.line})` : ''}`;
    const other = n => Number.isInteger(n) && n >= 1 && n <= count && n !== l?.line;
    if (l?.waits !== undefined && l.waits !== 'owner' && !(Array.isArray(l.waits) && l.waits.length && l.waits.every(other)))
      out.push(`${at} has "waits" ${JSON.stringify(l.waits)}: give the numbers of the other lines it waits on, or "owner"`);
    if (l?.result === undefined) { if (typeof l?.met !== 'boolean') out.push(`${at} has no "result": give met, wait or not met`); continue; }
    if (!RESULTS.includes(l.result)) { out.push(`${at} has "result" ${JSON.stringify(l.result)}: give met, wait or not met`); continue; }
    if (l.result !== 'wait') continue;
    if (!(typeof l.next === 'number' && l.next > 0)) out.push(`${at} waits with no "next": the minutes until the next look`);
    if (l.value == null || l.value === '') out.push(`${at} waits with no "value": what you measured now`);
    if (typeof l.method !== 'string' || !l.method.trim()) out.push(`${at} waits with no "method": how you measured, so the next look counts the same way`);
    if (l.wakeOn !== undefined && !wakeOk(l.wakeOn)) out.push(`${at} has a "wakeOn" that is not {"events":["<event type>"],"ticket":"<id>"} (ticket optional)`);
  }
  if (r.verdict === 'wait' && !(r.lines ?? []).some(l => l?.result === 'wait')) out.push('the verdict is wait, but no line has "result": "wait"');
  if (r.seen !== undefined && !Array.isArray(r.seen)) out.push('"seen" is not a list of findings');
  for (const [i, f] of (Array.isArray(r.seen) ? r.seen : []).entries()) {
    if (typeof f?.fingerprint !== 'string' || !f.fingerprint.trim()) out.push(`finding ${i + 1} has no "fingerprint": the same short id on each look that sees it`);
    if (!Number.isFinite(f?.measure)) out.push(`finding ${i + 1} has a "measure" that is not a number: give how large it is now, as a number`);
  }
  return out;
}

// The findings of a look (`seen`: { fingerprint, measure, title, detail, state }, where state is the version or state it was seen on).
// Each is kept per outcome by its fingerprint, the stable id a look gives the same finding each time (the model is the hidden marker
// of Ensemble's usage triage). Its state: new (not asked yet), asked, fixing (its fix ticket is open), fixed, skipped or dropped.
export const FINDING_STATES = ['new', 'asked', 'fixing', 'fixed', 'skipped', 'dropped'];
const version = s => (typeof s === 'string' && /^v?\d+(\.\d+)*$/.test(s.trim()) ? s.trim().replace(/^v/, '').split('.').map(Number) : null);

// Whether a state holds the fix shipped in `fixedIn`: two versions compare by number (1.10 holds 1.9), any other name only by being the same.
export function containsFix(state, fixedIn) {
  if (state == null || fixedIn == null) return false;
  const a = version(state), b = version(fixedIn);
  if (!a || !b) return String(state) === String(fixedIn);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

// Keep a look's findings and return the fingerprints due a question: a new one, a fixed one seen on a state that holds the fix,
// a skipped one at twice its measure at the skip. One asked, fixing or dropped is never due, however many looks see it.
export function recordFindings(db, outcome, seen, { contains = containsFix } = {}) {
  return db.tx(() => {
    const old = new Map(db.findings(outcome).map(f => [f.fingerprint, f])), due = [];
    for (const f of seen) {
      const was = old.get(f.fingerprint);
      const back = was && ((was.state === 'fixed' && contains(f.state, was.fixedIn)) || (was.state === 'skipped' && f.measure >= 2 * was.skipMeasure));
      const state = !was || back ? 'new' : was.state;
      const kept = back || !was ? {} : { skipMeasure: was.skipMeasure, fix: was.fix, fixedIn: was.fixedIn };
      db.putFinding(outcome, { fingerprint: f.fingerprint, title: f.title ?? was?.title, detail: f.detail ?? was?.detail, measure: f.measure, seen: f.state ?? null, state, ...kept, looks: (was?.looks ?? 0) + 1 });
      if (state === 'new') due.push(f.fingerprint);
    }
    return due;
  });
}

// The question for these fingerprints went to the owner.
export function askedFindings(db, outcome, fingerprints) {
  db.tx(() => { for (const fp of fingerprints) setFinding(db, outcome, fp, { state: 'asked' }); });
}

// A finding's next state: a skip keeps the measure of the moment, fixing names its fix ticket, fixed names the version or state
// that holds the fix.
export function setFinding(db, outcome, fingerprint, { state, fix = null, fixedIn = null }) {
  if (!FINDING_STATES.includes(state)) throw new Error(`a finding's state is one of ${FINDING_STATES.slice(0, -1).join(', ')} or dropped, not ${JSON.stringify(state)}`);
  if (state === 'fixing' && !fix) throw new Error('a finding at fixing names its fix ticket');
  db.tx(() => {
    const f = db.findings(outcome).find(x => x.fingerprint === fingerprint);
    if (!f) throw new Error(`${outcome} has no finding ${fingerprint}`);
    db.putFinding(outcome, { ...f, state, skipMeasure: state === 'skipped' ? f.measure : f.skipMeasure, fix: fix ?? f.fix, fixedIn: state === 'fixed' ? fixedIn : f.fixedIn });
  });
}

// The rows judgeLines writes. A wait's next look is clamped to the floor and the ceiling and never set past the line's date; a line
// with no date (the owner stopped watching it) cannot wait: it is not met.
export function judgedRows(r, lines, now, policy = DEFAULT_POLICY) {
  return r.lines.map(l => {
    const state = l.result ?? (l.met ? 'met' : 'not met');
    const row = { line: l.line, state, value: l.value, evidence: l.evidence, method: typeof l.method === 'string' ? l.method : null, waits: l.waits ?? null };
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
