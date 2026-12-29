// The outcome watch. A review may answer a Done-when line with `wait`: the value is not there yet, and the line is looked at
// again later. The line stores its next look, its wake events and its date (only when its words give one: src/due.mjs); between looks
// the router holds the outcome (no slot, no agent). The look at the date that still finds a line at wait asks the owner once: watch 30
// more days, or stop watching. A line he stopped watching is marked `stopped`, so it cannot wait again.
import { DEFAULT_POLICY } from './policy.mjs';
import { ruling, raise, titleBody } from './questions.mjs';
import { heldUntil } from './due.mjs';
import { fileChild } from './child.mjs';
import { afterFault } from './after.mjs';
import { proofFaults, faultText, judgedTargetFault } from './proof-typed.mjs';
import { holdsNoWork } from './stage.mjs';
import { DAY, clock } from './time.mjs';

// waived and dropped: the owner's earlier answer settles the line with no check (ownerAnswerFaults); the line is stored met with `settled`.
export const SETTLED = ['waived', 'dropped'];
export const RESULTS = ['met', 'wait', 'not met', ...SETTLED];
export const WATCH_MORE = 'Watch 30 more days', WATCH_STOP = 'Stop watching', WATCH_KEEP = 'Keep watching';
// The role of a revert ticket: it merges without the owner's yes (src/steps.mjs ownerYes; owner, 2026-12-11).
export const REVERT = 'revert';
export const lookKey = (outcome, run = '') => `look:${outcome}:${run}`;

const wakeOk = w => !!w && typeof w === 'object' && !Array.isArray(w) && Array.isArray(w.events) && w.events.length > 0
  && w.events.every(e => typeof e === 'string' && e) && (w.ticket === undefined || (typeof w.ticket === 'string' && !!w.ticket));

// An optional field of a line entry that is empty (null, empty text or an empty list) reads as not given, and nothing is refused for it
// (live, 2026-12-23: two lines that waited on a date and a ticket gave "waits": [] and the owner was asked after the tries ran out).
const blank = v => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
export const withoutEmpty = l => {
  if (!l || typeof l !== 'object') return l;
  const out = { ...l };
  for (const k of ['waits', 'afterRow', 'addProof', 'wakeOn']) if (k in out && blank(out[k])) delete out[k];
  return out;
};

// The faults of a review's answer shape, one plain sentence each; empty when it holds. A line answers with `result` (met, wait or
// not met); a wait also gives the minutes to its next look, the value now and the method.
// A line not met may give "waits": the other lines of the outcome it waits on (count: how many it has), or "owner". A review judges
// work only: its entries for lines with a proof are left out before this check (src/steps.mjs applyReview), and it gives no readings.
// An "addProof" is a typed proof the one writer takes (src/proof-typed.mjs proofFaults; machines: the engine's filing.machines).
// An "afterRow" (the keys of the lines it depends on) must name other lines of the outcome (`lines`: its stored lines) and close no ring;
// one on a line that already has an After row is left out, never sent back.
export function shapeFaults(r, count = Infinity, lines = [], { machines } = {}) {
  const out = [];
  for (const [i, given] of (r.lines ?? []).entries()) {
    const l = withoutEmpty(given);
    const at = `line entry ${i + 1}${Number.isInteger(l?.line) ? ` (line ${l.line})` : ''}`;
    const other = n => Number.isInteger(n) && n >= 1 && n <= count && n !== l?.line;
    if (l?.waits !== undefined && l.waits !== 'owner' && !(Array.isArray(l.waits) && l.waits.length && l.waits.every(other)))
      out.push(`${at} has "waits" ${JSON.stringify(l.waits)}: give the numbers of the other lines it waits on, or "owner"`);
    if (l?.addProof !== undefined) { const f = proofFaults(l.addProof, { machines: machines?.length ? machines : undefined, select: true }); if (f.length) out.push(`${at} has an "addProof" that is refused: ${faultText(f)}`); else if (judgedTargetFault(l.addProof)) out.push(`${at} has an "addProof" that is refused: ${judgedTargetFault(l.addProof)}`); }
    if (l?.afterRow !== undefined && !lines.find(x => x.line === l?.line)?.after) { const why = typeof l.afterRow === 'string' || Array.isArray(l.afterRow) ? afterFault(lines, l.line, l.afterRow) : 'it is not text'; if (why) out.push(`${at} has an "afterRow" that cannot be written: ${why}`); }
    if (l?.result === undefined) { out.push(`${at} has no "result": give met, wait or not met`); continue; }
    if (!RESULTS.includes(l.result)) { out.push(`${at} has "result" ${JSON.stringify(l.result)}: give met, wait or not met`); continue; }
    if (SETTLED.includes(l.result) && !(typeof l.answer?.ticket === 'string' && l.answer.ticket && Number.isInteger(l.answer.round)))
      out.push(`${at} is ${l.result} with no "answer": give {"ticket":"<id>","round":<n>}, the owner's answer that ${l.result === 'waived' ? 'waived its check' : 'dropped it'}`);
    if (l.result !== 'wait') continue;
    if (!(typeof l.next === 'number' && l.next > 0)) out.push(`${at} waits with no "next": the minutes until the next look`);
    if (l.value == null || l.value === '') out.push(`${at} waits with no "value": what you measured now`);
    if (typeof l.method !== 'string' || !l.method.trim()) out.push(`${at} waits with no "method": how you measured, so the next look counts the same way`);
    if (l.wakeOn !== undefined && !wakeOk(l.wakeOn)) out.push(`${at} has a "wakeOn" that is not {"events":["<event type>"],"ticket":"<id>"} (ticket optional)`);
  }
  // A line with a proof waits for its proof check: a wait on it alone is a wait.
  if (r.verdict === 'wait' && !(r.lines ?? []).some(l => l?.result === 'wait') && !lines.some(l => l.proof && l.state !== 'met')) out.push('the verdict is wait, but no line has "result": "wait"');
  return out;
}

const version = s => (typeof s === 'string' && /^v?\d+(\.\d+)*$/.test(s.trim()) ? s.trim().replace(/^v/, '').split('.').map(Number) : null);

// Whether a state holds the fix shipped in `fixedIn`: two versions compare by number (1.10 holds 1.9), any other name only by being the same.
export function containsFix(state, fixedIn) {
  if (state == null || fixedIn == null) return false;
  const a = version(state), b = version(fixedIn);
  if (!a || !b) return String(state) === String(fixedIn);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

export const pullOf = (db, id) => { const r = db.runsOf(id).findLast(x => db.pr(x.id)); return r ? db.pr(r.id) : null; };
// The repository of the fix pull request a revert ticket reverts (its filing record, the 'made' entry revert:<fix> on its parent), or null.
export function revertRepo(db, t) {
  if (!t.roles?.includes(REVERT) || !t.parent) return null;
  const fix = db.entries(t.parent, 'made').find(e => e.key?.startsWith('revert:') && e.body?.id === t.id)?.key.slice('revert:'.length).replace(/:\d+$/, '');
  return (fix && db.ticket(fix)?.repo) || null;
}

// A fix after which a look still sees its finding is reverted: one revert ticket under the fix outcome, a build that reverts the fix's
// pull request. It has the revert role, so it merges without the owner's yes, and the repository of that pull
// request, its fix ticket's: never one asked of the owner. Returns { fingerprint, fix, id } for each.
export async function revertFixes(db, watcher, reverts, adapters) {
  const made = [];
  for (const { fingerprint: fp, fix, fixedIn: merged, state } of reverts) {
    const t = db.ticket(fix), n = pullOf(db, fix);
    if (!t?.parent || !n) continue;
    const body = [`Revert pull request ${n}${merged && merged !== `pull request ${n}` ? ` (merge commit ${merged})` : ''}, the fix of ${fix}: the watch of ${watcher} still sees ${fp}${state ? ` on ${state}` : ''}, a state that holds the fix.`,
      'Make the revert with git revert of that merge, and nothing else. It merges without the owner\'s yes.', `Finding: ${fp}`].join('\n');
    const id = await fileChild(db, adapters, t.parent, { title: `Revert: ${t.title ?? fix}`.slice(0, 200), body, job: adapters.tracker?.defaultJob ?? 'build', roles: [REVERT], key: `revert:${fix}:${n}`, closed: 'a revert undoes the fix where the fix sits, also once its holder closed', line: t.line ?? null, ...(t.repo ? { repo: t.repo } : {}) });
    db.addEntry({ ticket: watcher, kind: 'note', key: `reverted:${fix}`, body: { text: `${fp} is seen on a state that holds the fix ${fix}: ${id} reverts pull request ${n}, and ${fp} is asked again.` } });
    // The fix ticket keeps why it was reverted, as a held fix keeps why it holds.
    try { await adapters.tracker?.comment?.(fix, `Reverted: ${fp} is still seen${state ? ` on ${state}` : ''}, a state that holds this fix. ${id} reverts pull request ${n}.`, `reverted:${fix}`); } catch { /* the note on the watcher is the record */ }
    made.push({ fingerprint: fp, fix, id, state });
  }
  return made;
}

export const roundKey = (db, fix) => { const n = db.keyed(`faultback:${fix}:`).length; return n ? `${fix}~${n}` : fix; };
// The rows judgeLines writes. A wait's next look is clamped to the floor and the ceiling and never set past the line's date; a line
// the owner stopped watching (`stopped`) cannot wait: it is not met.
// A line with a proof is never judged by a review: the proof check reads it (src/proof-read.mjs), and its row is
// the engine's. `states` holds each proof line's state (src/proof-watch.mjs lineStates): met is met, anything else waits, with no next
// look and no wake (a proof wakes its proof check, never the review). A line no longer watched keeps its stored state (an open one
// waits). The review's result, value and method for it are dropped.
// A wait's next look counts from `from`, when the look started, so the slot stays fixed whatever the look's run time; a slot
// already past is due at once.
// A proof line's look clock (live, 2026-12-22: a series whose review files its next round once a week took a proof on its line; the
// line then set no look, no review ran and the round that came due was never filed). The proof check reads the number; the review
// still has standing work on the outcome's own clock. Its entry for the line may give `look`, the minutes to its next look: kept
// between the floor and the ceiling like a wait's. A line that has a clock keeps it at the ceiling when a look gives none, so a
// look that forgets it never ends the looks; `look: 0` ends it. A line with no clock and no `look` sets none, as before.
export function lookClock(look, had, policy = DEFAULT_POLICY) {
  if (look === 0) return null;
  if (typeof look === 'number' && look > 0) return Math.min(Math.max(look * 60_000, policy.watchFloor), policy.watchCeiling);
  return had != null ? policy.watchCeiling : null;
}
export function judgedRows(r, lines, now, policy = DEFAULT_POLICY, states = new Map(), from = now) {
  return r.lines.map(l => {
    const stored = lines.find(x => x.line === l.line);
    if (stored?.proof) {
      const state = states.get(l.line)?.state === 'met' ? 'met' : stored.stopped ? (stored.state === 'open' ? 'wait' : stored.state) : 'wait';
      // Its look clock (lookClock): the review's own next look, kept beside the proof check and never in place of it.
      const minutes = state === 'wait' && !stored.stopped ? lookClock(l.look, stored.next, policy) : null;
      return { line: l.line, state, value: stored.value ?? null, evidence: stored.evidence ?? null, method: stored.method ?? null, waits: stored.waits ?? null, at: stored.at ?? null, next: minutes == null ? null : Math.min(from + minutes, stored.due ?? Infinity), wake: null };
    }
    if (SETTLED.includes(l.result)) {
      const { ticket, round } = l.answer;
      return { line: l.line, state: 'met', value: l.result, evidence: `${l.result === 'waived' ? 'Waived' : 'Dropped'} by the owner's answer on ${ticket}, round ${round}${l.evidence ? `: ${l.evidence}` : ''}`, method: null, waits: null, settled: { kind: l.result, ticket, round } };
    }
    // A line that runs until a date is never met before it: a met answer is a wait.
    const held = l.result === 'met' && stored && heldUntil(stored.text, now) !== null;
    const state = held ? 'wait' : l.result;
    const row = { line: l.line, state, value: l.value, evidence: l.evidence, method: typeof l.method === 'string' ? l.method : null, waits: l.waits ?? null };
    if (state !== 'wait') return row;
    if (!stored || stored.stopped) return { ...row, state: 'not met' };
    if (held) return { ...row, next: Math.min(from + policy.watchCeiling, stored.due ?? Infinity), wake: null };
    const minutes = Math.min(Math.max(l.next * 60_000, policy.watchFloor), policy.watchCeiling);
    return { ...row, next: Math.min(from + minutes, stored.due ?? Infinity), wake: l.wakeOn ? JSON.stringify(l.wakeOn) : null };
  });
}

// Once for a database: a proof line a review watched on a clock before it took its proof (it still holds the review's method, and
// its outcome has look notes) lost that clock when the proof was written, and nothing starts its review again. Each gets one look
// now; that look keeps the clock (`look`) or ends it (`look: 0`). Returns the lines it set, [{ outcome, line }].
const CLOCKS_BACK = 'watch:proof-look-clocks';
export function restoreLookClocks(db, now = db.now()) {
  if (db.kv(CLOCKS_BACK) !== null) return [];
  const set = [];
  db.tx(() => {
    for (const [id, lines] of db.watched()) {
      if (db.ticket(id)?.intent !== 'open' || !db.keyed(lookKey(id)).length) continue;
      for (const l of lines) if (l.proof && l.state === 'wait' && l.next == null && l.method != null && !l.stopped) { db.lookAt(id, l.line, now); set.push({ outcome: id, line: l.line }); }
    }
    db.kv(CLOCKS_BACK, String(now));
  });
  return set;
}

// A line at wait with no proof, no wake and no next look (its proof was removed, say): no proof check reads it and nothing wakes it, so
// only a review can judge it, and it is due now: with no date either, nothing else would ever bring it back (live, 2026-12-27: such
// lines sat for 30 days and held every ticket behind their outcome).
const unread = l => !l.proof && !l.wake;

// A watched outcome's looks: its last good look, its next look and the gate (the floor since the last look and the day's cap).
function looksOf(db, id, wait, now, policy) {
  const looks = db.keyed(lookKey(id)).map(e => e.at);
  const last = Math.max(0, ...looks, ...wait.map(l => l.at ?? 0));
  const today = looks.filter(at => at > now - DAY);
  const gate = Math.max(last + policy.watchFloor, today.length >= policy.watchLooks ? today[today.length - policy.watchLooks] + DAY : 0);
  return { last, gate, next: Math.min(...wait.map(l => l.next ?? (unread(l) ? now : Infinity))) };
}

// Why an outcome's next review waits, as { text, until } (the router's hold `watch`), or null when it is due. It waits while no line is open
// or not met, a line is at wait and no date has come, until the earliest next look or a wake event; both also need the floor since
// the last look and a free look under the day's cap. The look at the date needs neither. A line with a proof sets no look: its proof
// check reads it (src/proof-read.mjs), and the review runs once the check met it. A look may start `watchEarly` before its next look, and the
// next counts from its start: each gap is at most the interval while a start is less late than that (live, 2026-12-18: 0 to 17 s).
export function watchHold(db, id, lines, now = null, policy = DEFAULT_POLICY) {
  const wait = lines.filter(l => l.state === 'wait');
  if (!wait.length || lines.some(l => l.state === 'open' || l.state === 'not met')) return null;
  now ??= db.now();
  const date = Math.min(...wait.map(l => l.due ?? Infinity));
  if (now >= date) return null;
  const { last, gate, next } = looksOf(db, id, wait, now, policy);
  const seen = l => { const w = l.wake ? JSON.parse(l.wake) : null; return !!w && [id, w.ticket].filter(Boolean).some(t => db.eventSeen(t, last + 1, w.events)); };
  const woke = wait.some(seen), early = next - policy.watchEarly;
  if (now >= gate && (now >= early || woke)) return null;
  const until = Math.min(date, woke ? gate : Math.max(gate, early));
  return { text: Number.isFinite(until) ? `Watching until ${clock(until, { day: true, now })}` : 'Watching its proofs', until };
}

// The earliest time a held watch falls due, for the controller's timer; null when nothing is watched.
export function watchDue(db, now = db.now()) {
  const at = [];
  for (const [id, lines] of db.watched()) {
    if (!['new', 'ready'].includes(db.ticket(id)?.stage)) continue;
    const h = watchHold(db, id, lines, now);
    if (h && Number.isFinite(h.until)) at.push(h.until);
  }
  return at.length ? Math.min(...at) : null;
}

// The owner's answer to the last-look question, written once, before the next review reads the lines: "Watch 30 more days" moves
// the date of the lines it named; "Stop watching" sets them not met, with no date, so they cannot wait again.
export function applyWatchAnswer(db, id, policy = DEFAULT_POLICY, tracker = null) {
  const q = db.entries(id, 'question').filter(e => e.body?.watch).at(-1);
  const key = q && `watched:${id}:${q.round}`;
  const r = q && ruling(db, id, q, [WATCH_MORE]);
  if (!r || db.entrySeq(key)) return null;
  const lines = q.body.watch;
  db.tx(() => {
    if (r.go) db.watchLines(id, lines, { due: db.now() + policy.watchDays * DAY });
    else if (r.choice === WATCH_STOP) { db.watchLines(id, lines, { stop: true }); }
    db.addEntry({ ticket: id, kind: 'note', key, body: { text: `The owner answered ${r.choice ?? 'in words'} for line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}.` } });
  });
  return r.choice;
}

// ---- The missed-look alarm (owner, 2026-12-11: part of the watch itself, not of one watcher; on the timer, never on an event) ----
// A look is late when no good look came one look interval after it fell due: no look started (the engine was down, or nothing
// started it), or its looks keep failing. The interval is the time from the last good look to the next look it set. The alarm is
// one question on the watcher, once per gap (keyed by the last good look), that never holds its looks, and the next good look closes it.
// An open question that holds its ticket's work: any but a missed-look alarm.
export const holdsWork = (db, id) => { const q = db.openQuestion(id); return !!q && !holdsNoWork(q.body); };
const missedKey = (id, last) => `missed:${id}:${last}`;
const at = (ms, now) => clock(ms, { day: true, now });

// A watcher's work stream, as missedLooks last read it: 'off' while the stream is off or has 0 slots, or while the engine holds the
// outcome back itself (an open child ticket, an open blocker, a hold), then the time it came back on.
const streamKey = id => `lookStream:${id}`;

// When the look of a watched outcome counts as missed, as { last, next, late } (ms); null when it is not watched, its date has come
// (the look at the date asks its own question), or its work stream is off (nothing there can look). A pause counts nothing late: a look
// that fell due before the engine resumed (at `resumed`) or its stream came back on falls due then, and catches up from the dated readings.
export function lookLate(db, id, lines, now = db.now(), policy = DEFAULT_POLICY, resumed = 0) {
  const stream = db.kv(streamKey(id));
  if (stream === 'off') return null;
  resumed = Math.max(resumed, Number(stream) || 0);
  const wait = lines.filter(l => l.state === 'wait');
  if (!wait.length || lines.some(l => l.state === 'open' || l.state === 'not met')) return null;
  if (now >= Math.min(...wait.map(l => l.due ?? Infinity))) return null;
  const { last, gate, next } = looksOf(db, id, wait, now, policy);
  if (!last || !Number.isFinite(next)) return null;
  return { last, next, late: Math.max(next, gate, last < resumed ? resumed : 0) + Math.max(next - last, policy.watchFloor) };
}

// Run on each tick of the engine, the first one at its start: note which watchers' work streams are off (`paused`, the controller's
// pausedLanes: off or 0 slots, owner 2026-12-20), close each alarm whose gap a good look ended or whose stream went off, then raise one
// for each watcher whose look is late and has no alarm yet for this gap. A watcher with another question open is asked nothing more.
// `held(ticket)` says the engine holds the ticket back itself (the controller's heldBack): its look cannot start, so it is not late;
// when the hold ends, the look falls due then, as after a pause.
export async function missedLooks(db, adapters = {}, rules = {}, policy = DEFAULT_POLICY, resumed = 0, paused = () => false, held = () => false) {
  const now = db.now(), watched = db.watched();
  for (const [id] of watched) {
    const off = paused(db.ticket(id) ?? { id }) || held(db.ticket(id) ?? { id }), was = db.kv(streamKey(id));
    if (off && was !== 'off') db.kv(streamKey(id), 'off');
    else if (!off && was === 'off') db.kv(streamKey(id), now);
  }
  for (const k of db.kvKeys(streamKey(''))) if (!watched.has(k.slice(streamKey('').length))) db.kvDelete(k);
  for (const e of db.keyed('missed:')) {
    const q = db.openQuestion(e.ticket);
    if (!q?.body?.missed || q.round !== e.round) continue;
    if (lookLate(db, e.ticket, db.lines(e.ticket), now, policy, resumed)?.last === q.body.missed) continue;
    const why = db.kv(streamKey(e.ticket)) === 'off' ? (held(db.ticket(e.ticket) ?? { id: e.ticket }) && !paused(db.ticket(e.ticket) ?? { id: e.ticket }) ? 'the engine holds its look back (an open child ticket, an open blocker or a hold), so a missed look is not late' : 'its work stream is off, so a missed look is not late') : 'the watcher looked again';
    db.tx(() => {
      db.addEntry({ ticket: e.ticket, kind: 'note', round: q.round, key: `settled:${e.ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${why}.` } });
      db.refreshStage(e.ticket);
    });
  }
  let raised = 0;
  for (const [id, lines] of watched) {
    const t = db.ticket(id), d = t?.intent === 'open' && lookLate(db, id, lines, now, policy, resumed);
    if (!d || now <= d.late || db.entrySeq(missedKey(id, d.last)) || db.openQuestion(id)) continue;
    const failing = db.runsOf(id).some(r => r.started >= d.next);
    const waiting = lines.filter(l => l.state === 'wait').map(l => l.line);
    const round = await raise(db, id, { need: { kind: 'ticket' }, ...titleBody(`Watcher ${id} has had no good look since ${at(d.last, db.now())}. Keep watching, or stop watching?`, 'A watcher has had no good look for more than one look interval. Keep watching, or stop watching?',
      `Watcher ${id} ("${t.title ?? id}") last looked at ${at(d.last, db.now())}. Its next look was due at ${at(d.next, db.now())}, and ${failing ? 'its looks since then have failed' : 'no look has started since then'}. This question closes by itself at the next good look.`),
      choices: [{ label: WATCH_KEEP, description: 'The engine keeps looking on its timer. Nothing changes.' },
        { label: WATCH_STOP, description: `Line${waiting.length > 1 ? 's' : ''} ${waiting.join(', ')} read not met. The next review files work, or asks you.` }],
      suggestion: WATCH_KEEP, evidence: [`last good look: ${at(d.last, db.now())}`, `next look due: ${at(d.next, db.now())}`, failing ? 'looks started since then and failed' : 'no look started since then'],
      watch: waiting, missed: d.last, quoted: true, class: 'owner' }, adapters, rules);
    db.addEntry({ ticket: id, kind: 'note', round, key: missedKey(id, d.last), body: { text: `Watcher ${id} missed its look: no good look since ${at(d.last, db.now())}.` } });
    raised++;
  }
  return raised;
}

// The tracker's own deadline on each watched outcome (Linear: the ticket's SLA, which Linear marks breached on the board by itself), set
// after each look to the time the next look counts as missed: a missed look shows on the board in time also while the engine is down or
// its Mac sleeps (live, 2026-12-15: the engine's Mac slept 13 hours, and the engine's alarm came 10.7 hours late).
// The end of the watch clears it. A ticket of another source, or a tracker with no `deadline`, is left out.
const deadlineKey = id => `lookDeadline:${id}`;
export async function sendDeadlines(db, tracker, policy = DEFAULT_POLICY) {
  if (!tracker?.deadline) return 0;
  const want = new Map(), now = db.now();
  for (const [id, lines] of db.watched()) {
    const t = db.ticket(id), d = t?.intent === 'open' && t.source === tracker.name && lookLate(db, id, lines, now, policy);
    if (d) want.set(id, d.late);
  }
  for (const k of db.kvKeys(deadlineKey(''))) if (!want.has(k.slice(deadlineKey('').length))) want.set(k.slice(deadlineKey('').length), null);
  let sent = 0;
  for (const [id, late] of want) {
    if (db.kv(deadlineKey(id)) === (late === null ? null : String(late))) continue;
    await tracker.deadline(id, late);
    if (late === null) db.kvDelete(deadlineKey(id)); else db.kv(deadlineKey(id), late);
    sent++;
  }
  return sent;
}

// The earliest time a watcher's look counts as missed, for the controller's timer; null when none is pending.
export function missedDue(db, now = db.now(), policy = DEFAULT_POLICY, resumed = 0) {
  const due = [];
  for (const [id, lines] of db.watched()) {
    const d = db.ticket(id)?.intent === 'open' && lookLate(db, id, lines, now, policy, resumed);
    if (d && !db.entrySeq(missedKey(id, d.last)) && !db.openQuestion(id)) due.push(d.late + 1);
  }
  return due.length ? Math.min(...due) : null;
}

// The owner's answers on an outcome and on every ticket under it, each { ticket, round, asked, said }, oldest ticket first. An answer
// the engine decided for him (src/questions.mjs decide, which writes a decision entry) is no answer of his and is left out.
export function ownerAnswers(db, outcome) {
  const tree = [outcome];
  for (let i = 0; i < tree.length; i++) tree.push(...db.children(tree[i]).map(c => c.id).filter(c => !tree.includes(c)));
  return tree.flatMap(id => {
    const decided = new Set(db.entries(id, 'decision').map(d => d.round)), questions = db.entries(id, 'question');
    return db.entries(id, 'answer').filter(a => !decided.has(a.round)).map(a => ({ ticket: id, round: a.round,
      asked: String(questions.findLast(q => q.round === a.round)?.body?.text ?? '').slice(0, 300), said: [a.body?.choice, a.body?.text].filter(Boolean).join(': ').slice(0, 600) }));
  });
}

// The faults of a review's waived and dropped lines, one plain sentence each: each names an answer, { ticket, round }, of the owner
// on this outcome or on a ticket under it (ownerAnswers). An answer that does not exist, or that the engine gave, is refused.
export function ownerAnswerFaults(db, outcome, lines = []) {
  const settled = lines.filter(l => SETTLED.includes(l?.result));
  const his = settled.length ? ownerAnswers(db, outcome) : [];
  return settled.filter(l => !his.some(a => a.ticket === l.answer.ticket && a.round === l.answer.round))
    .map(l => `line ${l.line} is ${l.result} on an answer on ${l.answer.ticket}, round ${l.answer.round}, that is no answer of the owner on this outcome or a ticket under it`);
}
