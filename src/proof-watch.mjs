// What the engine does with a proof line's state (src/proof.mjs lineState), so that failed, late and unreadable proof is loud:
//   failed: one fix ticket under the line, then the count starts again after the reading that failed;
//   late: a missing reading is a fault too (owner, 2026-12-18): one fix ticket for each gap, shared by the late lines of one source or
//   of one cause across outcomes (lateGaps),
//   and the owner is asked once for that gap, through the one question writer (src/questions.mjs), only after that ticket ended and
//   a look since still brought no reading (a gap only he can close reaches him from the fix ticket's own build);
//   unreadable (a Proof row, or the readings a review gives): the review is sent back once with the reason (src/steps.mjs), then one
//   alarm shows the fault, and the line's mark is left as it was.
// The mark is stored on the line (db.markLine): { state, count, needed, reason, since (when counting began), from (the reading the
// count restarted after, when one failed) }.
import { lineState, lateAt } from './proof.mjs';
import { raise, titleBody } from './questions.mjs';
import { fileChild } from './child.mjs';
import { faultOf } from './stage.mjs';
import { WATCH_KEEP, WATCH_STOP, lookKey } from './watch.mjs';

const lineId = l => l.key ?? `#${l.line}`;
const at = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
// When a line's clock for late starts: the reading its count restarted after, or when counting began if that is later (a line that
// stopped waiting for its After lines counts from then).
const clockFrom = (from, since) => (from == null ? since : since == null ? from : Math.max(from, since));
const madeOk = m => Number.isFinite(typeof m === 'string' ? Date.parse(m) : m);
const FAULT = 'prooffault:', LATE = 'prooflate:', GAPFIX = 'proofgapfix:', FIXGAP = 'prooflatefix:', FIXENDED = 'proofgapended:', CAUSE = 'proofcause:';
const CAUSE_MS = 3 * 3_600_000;
const ended = t => !t || ['closed', 'cancelled'].includes(t.intent) || ['done', 'stopped'].includes(t.stage);
// A fault of the Proof row (row) clears once the row reads; one of a review's readings (read), once a review gives readings that read.
const faultKey = (outcome, l, kind, text) => `${FAULT}${outcome}:${lineId(l)}:${kind}:${faultOf(text)}`;
export function clearFaults(db, outcome, l, kind) {
  for (const a of db.alarms(outcome)) if (a.key.startsWith(`${FAULT}${outcome}:${lineId(l)}:${kind}:`)) db.clearAlarm(a.key);
}

// The proof faults of a review's answer and of the outcome's lines, one { line, key, text } each: a Proof row that cannot be read, and
// readings that are not a list of { value: a number, made: a time } or { unread: true }, or that a line with no Proof row gives.
export function proofFaults(r, lines, outcome) {
  const out = [], add = (l, text, kind = 'read') => out.push({ line: l.line, key: faultKey(outcome, l, kind, text), text });
  for (const l of lines) if (l.proof?.reason) add(l, `line ${l.line}'s Proof row cannot be read: ${l.proof.reason}`, 'row');
  for (const a of r.lines ?? []) {
    const l = lines.find(x => x.line === a?.line);
    if (!l) continue;
    // A look that judged a proof line and read nothing stores no sample, and the line turns late with no fault shown (a round watch, line 1,
    // 2026-12-18: "result": "wait" with a value and no readings).
    if (l.proof && !l.proof.reason && (a.readings === undefined || (Array.isArray(a.readings) && !a.readings.length))) add(l, `line ${l.line} has a Proof row but gives no "readings": read ${l.proof.source} and give each reading, or {"unread":true,"reason":"<why>"}`);
    else if (a.readings === undefined) continue;
    else if (!Array.isArray(a.readings)) add(l, `line ${l.line} has "readings" that are not a list of {"value","made","source"}`);
    else if (!l.proof) add(l, `line ${l.line} has "readings", but it has no Proof row`);
    else {
      const bad = a.readings.findIndex(x => x?.unread !== true && !(typeof x?.value === 'number' && Number.isFinite(x.value) && madeOk(x.made)));
      if (bad >= 0) add(l, `line ${l.line}'s reading ${bad + 1} is not {"value":<a number>,"made":"<the time its proof was made>"} or {"unread":true}`);
    }
  }
  return out;
}

// The state of each proof line of an outcome whose Proof row reads, by line number: lineState of its counted samples (those after the
// reading its count restarted after), the engine's decision a review's line result never moves.
export function lineStates(db, outcome, now = db.now()) {
  const out = new Map(), all = db.lines(outcome);
  for (const l of all) {
    if (!l.proof || l.proof.reason) continue;
    const waits = waitsOn(l, all);
    if (waits.length) { out.set(l.line, { state: 'needs proof', count: 0, needed: lineState(l.proof, [], now).needed, reason: `waits for line${waits.length > 1 ? 's' : ''} ${waits.join(', ')} to be done`, waits }); continue; }
    const from = l.mark?.from ?? null;
    out.set(l.line, lineState(l.proof, db.samples(outcome, l.line).filter(x => from == null || x.made > from), now, { since: clockFrom(from, l.mark?.since ?? now) }));
  }
  return out;
}

// Each proof line of an outcome, after its readings are kept (a look) and on the engine's tick: its mark, a fix ticket for a reading
// that failed, and the late question. Lines in `skip` (their answer could not be read) keep their mark. resumed: when the engine last
// came out of a pause.
export async function proveLines(db, outcome, adapters = {}, rules = {}, { skip = new Set(), resumed = 0 } = {}) {
  const now = db.now(), late = new Set(), looked = [], gaps = [];
  for (const l of db.lines(outcome)) {
    if (!l.proof || l.proof.reason || skip.has(l.line)) continue;
    looked.push(`${LATE}${outcome}:${lineId(l)}:`);
    clearFaults(db, outcome, l, 'row');
    // Marks as they stand now: a line met earlier in this pass is done.
    const waits = waitsOn(l, db.lines(outcome));
    if (waits.length) { markWaiting(db, outcome, l, waits, now); continue; }
    // The line's count begins when its last After line is done: readings made while it waited never count.
    const since = l.mark?.waits ? now : l.mark?.since ?? now;
    let from = l.mark?.from ?? null;
    const counted = () => db.samples(outcome, l.line).filter(x => from == null || x.made > from);
    // A met line is never looked at again (src/watch.mjs clockLooks), so it never turns late (live, 2026-12-19: a line
    // met before its Proof row was written was marked late and filed a fix ticket).
    const paused = l.state === 'met';
    let s = lineState(l.proof, counted(), now, { since: clockFrom(from, since), resumed, paused });
    if (s.state === 'failed') {
      const last = Math.max(...counted().filter(x => x.unread !== true && typeof x.value === 'number').map(x => x.made));
      const p = l.proof;
      const body = [`The proof of line ${l.line} ("${l.text}") failed: ${s.reason}.`,
        `Proof: ${p.kind} ${p.comparison} ${p.number}${p.unit ? ` ${p.unit}` : ''}; ${p.window ? `${p.window.count} ${p.window.unit}s; ` : ''}${p.source}.`,
        'Find why the reading missed its target and fix that. The count of the line starts again from the next reading.'].join('\n');
      const id = await fileChild(db, adapters, outcome, { title: `Fix: ${l.text}`.slice(0, 200), body, job: adapters.tracker?.defaultJob ?? 'build', line: l.line, key: `prooffix:${outcome}:${lineId(l)}:${last}` });
      db.addEntry({ ticket: outcome, kind: 'note', key: `prooffixed:${outcome}:${lineId(l)}:${last}`, body: { text: `Line ${l.line} failed (${s.reason}): ${id} fixes it, and the count starts again.` } });
      from = last;
      s = lineState(l.proof, counted(), now, { since: from, resumed, paused });
    }
    if (s.state === 'late') {
      const key = `${LATE}${outcome}:${lineId(l)}:${s.gap}`;
      late.add(key);
      gaps.push({ l, s, key });
    }
    const mark = { state: s.state, count: s.count, needed: s.needed, reason: s.reason, since, ...(from != null ? { from } : {}) };
    if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
  }
  await lateGaps(db, outcome, gaps, adapters, rules);
  // A late question whose gap a reading ended closes with no answer needed.
  const q = db.openQuestion(outcome);
  const e = q?.body?.missed && db.keyed(LATE + outcome + ':').find(x => x.round === q.round);
  if (e && looked.some(p => e.key.startsWith(p)) && !late.has(e.key)) {
    db.tx(() => {
      db.addEntry({ ticket: outcome, kind: 'note', round: q.round, key: `settled:${outcome}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: the proof has a reading again.` } });
      db.refreshStage(outcome);
    });
  }
}

// Each gap of a late line: the fix ticket that finds why no reading came, and the owner's question once that ticket ended and the gap
// is still open. Late lines share one ticket when they share a source (a line that turns late while that ticket is open joins it) or a
// cause: the same kind of gap (a Clock line with no reading, an Event line whose source could not be read) begun within CAUSE_MS of
// each other, in this outcome or another (2026-12-18: one look that answered with no number made every audit outcome late at once,
// and about two dozen tickets were filed, one each). Each line's note names the ticket it waits on; the ticket of another outcome is
// told of each line that joins it.
async function lateGaps(db, outcome, gaps, adapters, rules) {
  const made = db.entries(outcome, 'made'), linked = g => made.find(e => e.key === GAPFIX + g.key.slice(LATE.length))?.body.id;
  const groups = [];
  for (const g of gaps) {
    const fix = linked(g);
    if (!fix) {
      const into = groups.find(gr => gr.some(x => x.l.proof.source === g.l.proof.source || sameCause(x, g)));
      if (into) into.push(g); else groups.push([g]);
    } else if (ended(db.ticket(fix)) && !db.entrySeq(g.key) && !db.openQuestion(outcome) && lookedSince(db, outcome, g, fix)) await askLate(db, outcome, g.l, g.s, g.key, adapters, rules, fix);
  }
  for (const group of groups) {
    const gap = Math.min(...group.map(g => g.s.gap)), kind = gapKind(group[0].l), sources = [...new Set(group.map(g => g.l.proof.source))];
    const bySource = made.find(e => sources.some(src => e.key.startsWith(`${FIXGAP}${outcome}:${src}:`)) && /:\d+$/.test(e.key) && !ended(db.ticket(e.body.id)))?.body.id;
    const byCause = !bySource && db.keyed(`${CAUSE}${kind}:`).find(e => Math.abs(Number(e.key.split(':')[2]) - gap) <= CAUSE_MS && !ended(db.ticket(e.body.id)));
    const lines = `${group.length === 1 ? `line ${group[0].l.line} is` : `lines ${group.map(g => g.l.line).join(', ')} are`} late`;
    const body = [`No reading came from ${sources.join(', ')}, so ${lines}:`,
      ...group.map(g => `- Line ${g.l.line} ("${g.l.text}"): ${g.s.reason}.`),
      'Find why no reading came and fix that. Late lines of other outcomes with the same kind of gap at about the same time join this ticket.',
      'The owner is asked only if this ticket ends and the reading still does not come.'].join('\n');
    const id = bySource ?? byCause?.body.id ?? await fileChild(db, adapters, outcome, { title: `Fix: no reading from ${sources.join(', ')}`.slice(0, 200), body,
      job: adapters.tracker?.defaultJob ?? 'build', line: group[0].l.line, key: `${FIXGAP}${outcome}:${sources[0]}:${gap}` });
    if (byCause) {
      const t = db.ticket(byCause.ticket);
      const text = [`The same gap made ${outcome} ${lines} too, so its fix waits on this ticket (filed under ${byCause.ticket}${t?.title ? ` "${t.title}"` : ''}):`,
        ...group.map(g => `- ${outcome} line ${g.l.line} ("${g.l.text}"), from ${g.l.proof.source}: ${g.s.reason}.`)].join('\n');
      try { await adapters.tracker?.comment?.(id, text, `${CAUSE}joined:${id}:${outcome}:${gap}`); } catch { /* the notes below still name the ticket */ }
    }
    db.tx(() => {
      if (!byCause) db.addEntry({ ticket: outcome, kind: 'made', key: `${CAUSE}${kind}:${gap}:${outcome}`, body: { id } });
      for (const src of sources) db.addEntry({ ticket: outcome, kind: 'made', key: `${FIXGAP}${outcome}:${src}:${gap}`, body: { id } });
      for (const g of group) {
        db.addEntry({ ticket: outcome, kind: 'made', key: GAPFIX + g.key.slice(LATE.length), body: { id } });
        db.addEntry({ ticket: outcome, kind: 'note', key: `prooflatenote:${g.key.slice(LATE.length)}`, body: { text: `Line ${g.l.line} is late (${g.s.reason}): it waits on ${id}, which finds why${byCause ? ` for this and other outcomes (filed under ${byCause.ticket})` : ''}.` } });
      }
    });
  }
}
// The kind of a late line's gap, and whether two gaps share a cause: the same kind, begun within CAUSE_MS of each other.
const gapKind = l => (l.proof.trigger?.type === 'Clock' ? 'clock' : 'event');
const sameCause = (a, b) => gapKind(a.l) === gapKind(b.l) && Math.abs(a.s.gap - b.s.gap) <= CAUSE_MS;

// Whether a look of the outcome ran after the gap's fix ticket ended: its fix reaches the source only at the next look, so the owner is
// asked only when that look still brought no reading (2026-12-19: the round watches' fix merged at 06:39 UTC, their next look was at
// 09:30, and each fix ticket's end would have asked him at once).
function lookedSince(db, outcome, g, fix) {
  const key = FIXENDED + g.key.slice(LATE.length);
  db.addEntry({ ticket: outcome, kind: 'note', key, body: { text: `${fix} ended: the owner is asked if the next look of line ${g.l.line} brings no reading.` } });
  const at = db.keyed(key)[0].at;
  return db.keyed(lookKey(outcome)).some(e => e.at > at);
}

async function askLate(db, outcome, l, s, key, adapters, rules, fix) {
  const t = db.ticket(outcome);
  const round = await raise(db, outcome, { ...titleBody(`Line ${l.line} of ${outcome} is late: ${s.reason}. Keep watching, or stop watching?`, 'A proof line is late. Keep watching, or stop watching?',
    `Line ${l.line} of ${outcome} ("${t?.title ?? outcome}") reads "${l.text}". Its proof comes from ${l.proof.source}, and ${s.reason}. ${fix} looked for why no reading came and ended, and still no reading came. This question closes by itself when a reading comes.`),
    choices: [{ label: WATCH_KEEP, description: 'The engine keeps looking on the line\'s schedule. Nothing changes.' },
      { label: WATCH_STOP, description: `Line ${l.line} reads not met. The next review files work, or asks you.` }],
    suggestion: WATCH_KEEP, evidence: [s.reason, `gap since ${at(s.gap)}`, `${fix} ended with no reading after it`], watch: [l.line], missed: Math.max(1, s.gap), quoted: true, class: 'other' }, adapters, rules);
  db.addEntry({ ticket: outcome, kind: 'note', round, key, body: { text: `Line ${l.line} is late: ${s.reason}.` } });
}

// The lines a line's After row names that are not done yet (met by a review or by their proof), by line number. Until they are done,
// the line's work cannot ship, so its readings are not judged: it neither fails nor turns late (owner's board, 2026-12-19).
export function waitsOn(l, lines) {
  if (!Array.isArray(l.after)) return [];
  return l.after.map(k => lines.find(x => x.key === k)).filter(p => p && p.state !== 'met' && p.mark?.state !== 'met').map(p => p.line);
}
function markWaiting(db, outcome, l, waits, now) {
  const made = db.samples(outcome, l.line).map(x => x.made).filter(Number.isFinite);
  const from = made.length ? Math.max(...made, l.mark?.from ?? -Infinity) : l.mark?.from ?? null;
  const mark = { state: 'needs proof', count: 0, needed: lineState(l.proof, [], now).needed,
    reason: `waits for line${waits.length > 1 ? 's' : ''} ${waits.join(', ')} to be done`, since: l.mark?.since ?? now, waits, ...(from != null ? { from } : {}) };
  if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
}

const proven = (db, id, lines) => db.ticket(id)?.intent === 'open' && lines.some(l => l.proof && !l.proof.reason);

// On each tick: the proof lines of every watched outcome, so a line turns late with no look to notice it.
export async function proofLooks(db, adapters = {}, rules = {}, resumed = 0) {
  for (const [id, lines] of db.watched()) if (proven(db, id, lines)) await proveLines(db, id, adapters, rules, { resumed });
}

// The earliest time a Clock proof line of a watched outcome turns late, for the controller's timer; null when none will.
export function proofDue(db, now = db.now(), resumed = 0) {
  const due = [];
  for (const [id, lines] of db.watched()) {
    if (!proven(db, id, lines)) continue;
    for (const l of lines) {
      if (!l.proof || l.proof.reason || !l.mark || l.mark.waits || l.mark.state === 'late' || l.mark.state === 'met' || l.state === 'met') continue;
      const from = l.mark.from ?? null;
      const t = lateAt(l.proof, db.samples(id, l.line).filter(x => from == null || x.made > from), { since: clockFrom(from, l.mark.since), resumed });
      if (t != null && t > now) due.push(t);
    }
  }
  return due.length ? Math.min(...due) : null;
}
