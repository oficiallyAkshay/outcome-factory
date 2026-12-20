// What the engine does with a proof line's state (src/proof.mjs lineState), so that failed, late and unreadable proof is loud:
//   failed: one fix ticket under the line, then the count starts again after the reading that failed;
//   late: a missing reading is a fault too (owner, 2026-12-18): the line's heal ticket finds why, one for each line and source, opened
//   again for a later gap and when it ended with the gap still open (lateGaps); the owner is asked once for a gap, through the one
//   question writer (src/questions.mjs), only after it was opened again HEAL_REOPENS times and a look since still brought no reading;
//   unreadable (a Proof row, or the readings a review gives): the review is sent back once with the reason (src/steps.mjs), then one
//   alarm shows the fault, and the line's mark is left as it was.
// The mark is stored on the line (db.markLine): { state, count, needed, reason, since (when counting began), from (the reading the
// count restarted after, when one failed) }.
import { lineState, lateAt } from './proof.mjs';
import { raise, titleBody } from './questions.mjs';
import { fileChild } from './child.mjs';
import { faultOf, OWED_INTENT } from './stage.mjs';
import { lastLook, lookMethod } from './proof-look.mjs';
import { WATCH_KEEP, WATCH_STOP, lookKey } from './watch.mjs';

const lineId = l => l.key ?? `#${l.line}`;
const at = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
// When a line's clock for late starts: the reading its count restarted after, or when counting began if that is later (a line that
// stopped waiting for its After lines counts from then).
const clockFrom = (from, since) => (from == null ? since : since == null ? from : Math.max(from, since));
const madeOk = m => Number.isFinite(typeof m === 'string' ? Date.parse(m) : m);
const FAULT = 'prooffault:', LATE = 'prooflate:', GAPFIX = 'proofgapfix:', FIXGAP = 'prooflatefix:', FIXENDED = 'proofgapended:', CAUSE = 'proofcause:';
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

// Each gap of a late line goes to the line's heal ticket (owner, 2026-12-20): one for each line and source, opened again instead of
// filed again, that closes only when the engine stores a reading after it ends. A gap with no heal ticket files one, shared by the late
// lines of one source in this outcome; it joins another outcome's open heal ticket only on the same source, or when the last proof
// looks of both failed the same way (one failing step), never on time alone (live, 2026-12-20: a gap of one outcome joined another outcome's ticket only
// because both began within three hours). Its brief holds both sides: the source to check, and the engine's own record of the line
// (the last proof look, its result and refusals, the method note, the last review run, the open owner question). A heal ticket that
// ended while the gap is still open, and a look since brought no reading, opens again, at most HEAL_REOPENS times for one gap; then
// the owner is asked once (askLate).
const HEAL = 'proofheal:', HEAL_OPEN = 'proofhealopen:', HEAL_REOPENS = 2;
const healKey = (outcome, l) => `${HEAL}${outcome}:${lineId(l)}:${l.proof.source}`;
// A ticket that ended, unless the engine opened it again and the tracker has not taken that yet.
const healEnded = (db, id) => ended(db.ticket(id)) && db.kv(`${OWED_INTENT}${id}`) !== 'open';
// The line's heal ticket: its own record, else the last gap ticket of its source in this outcome (filed before heal tickets).
function healOf(db, outcome, l, made) {
  const own = db.keyed(healKey(outcome, l)).find(e => e.ticket === outcome)?.body.id;
  return own ?? made.filter(e => e.key.startsWith(`${FIXGAP}${outcome}:${l.proof.source}:`)).at(-1)?.body.id ?? null;
}
// What makes two outcomes' gaps one cause: their source, and the fault their last proof look failed on.
const causesOf = (db, outcome, l) => {
  const look = lastLook(db, outcome, l);
  return [`${CAUSE}src:${l.proof.source}`, ...(look?.error ? [`${CAUSE}look:${faultOf(look.error)}`] : [])];
};
const reopensOf = (db, g) => db.keyed(`${HEAL_OPEN}${g.key.slice(LATE.length)}:`).length;

async function lateGaps(db, outcome, gaps, adapters, rules) {
  const made = db.entries(outcome, 'made'), linked = g => made.find(e => e.key === GAPFIX + g.key.slice(LATE.length))?.body.id;
  const groups = [];
  for (const g of gaps) {
    const fix = linked(g);
    if (fix) {
      if (!healEnded(db, fix) || db.entrySeq(g.key) || db.openQuestion(outcome)) continue;
      const n = reopensOf(db, g);
      if (!lookedSince(db, outcome, g, fix, n)) continue;
      if (n < HEAL_REOPENS && await reopenHeal(db, outcome, fix, [g], adapters, 'it ended, and a look since still brought no reading')) continue;
      await askLate(db, outcome, g.l, g.s, g.key, adapters, rules, fix);
      continue;
    }
    // A gap of a line whose heal ticket exists goes to it, opened again when it ended. One the owner cancelled stays cancelled.
    const heal = healOf(db, outcome, g.l, made);
    const open = heal && !healEnded(db, heal);
    if (open || (heal && await reopenHeal(db, outcome, heal, [g], adapters, 'the line is late again'))) {
      if (open) await say(adapters, heal, `${outcome} line ${g.l.line} is late again: ${g.s.reason}.`, `${HEAL_OPEN}join:${g.key.slice(LATE.length)}`);
      linkGaps(db, outcome, heal, [g], null);
      continue;
    }
    const into = groups.find(gr => gr[0].l.proof.source === g.l.proof.source);
    if (into) into.push(g); else groups.push([g]);
  }
  for (const group of groups) {
    const gap = Math.min(...group.map(g => g.s.gap)), source = group[0].l.proof.source;
    const causes = [...new Set(group.flatMap(g => causesOf(db, outcome, g.l)))];
    const joined = db.keyed(CAUSE).find(e => e.ticket !== outcome && causes.some(c => e.key.startsWith(`${c}:`)) && !healEnded(db, e.body.id));
    const lines = `${group.length === 1 ? `line ${group[0].l.line} is` : `lines ${group.map(g => g.l.line).join(', ')} are`} late`;
    const id = joined?.body.id ?? await fileChild(db, adapters, outcome, { title: `Fix: no reading from ${source}`.slice(0, 200), body: healBrief(db, outcome, group, source, lines),
      job: adapters.tracker?.defaultJob ?? 'build', line: group[0].l.line, key: `${FIXGAP}${outcome}:${source}:${gap}` });
    if (joined) {
      const t = db.ticket(joined.ticket);
      await say(adapters, id, [`${outcome} ${lines} too, from the same ${joined.key.startsWith(`${CAUSE}src:`) ? 'source' : 'failing proof look'}, so its fix waits on this ticket (filed under ${joined.ticket}${t?.title ? ` "${t.title}"` : ''}):`,
        ...group.map(g => `- ${outcome} line ${g.l.line} ("${g.l.text}"), from ${g.l.proof.source}: ${g.s.reason}.`), ...group.flatMap(g => engineRecord(db, outcome, g.l))].join('\n'), `${CAUSE}joined:${id}:${outcome}:${gap}`);
    }
    db.tx(() => {
      if (!joined) for (const c of causes) db.addEntry({ ticket: outcome, kind: 'made', key: `${c}:${outcome}:${gap}`, body: { id } });
      db.addEntry({ ticket: outcome, kind: 'made', key: `${FIXGAP}${outcome}:${source}:${gap}`, body: { id } });
      linkGaps(db, outcome, id, group, joined?.ticket ?? null);
    });
  }
}

// Each gap of `group` waits on heal ticket `id`, which is each line's heal ticket from now on.
function linkGaps(db, outcome, id, group, under) {
  db.tx(() => {
    for (const g of group) {
      if (!db.keyed(healKey(outcome, g.l)).some(e => e.ticket === outcome && e.body.id === id)) db.addEntry({ ticket: outcome, kind: 'made', key: healKey(outcome, g.l), body: { id } });
      db.addEntry({ ticket: outcome, kind: 'made', key: GAPFIX + g.key.slice(LATE.length), body: { id } });
      db.addEntry({ ticket: outcome, kind: 'note', key: `prooflatenote:${g.key.slice(LATE.length)}`, body: { text: `Line ${g.l.line} is late (${g.s.reason}): it waits on ${id}, which finds why${under ? ` for this and other outcomes (filed under ${under})` : ''}.` } });
    }
  });
}

// The heal ticket opens again with the new state of both sides. False when it could not (it is not done: the owner cancelled it).
async function reopenHeal(db, outcome, id, group, adapters, why) {
  const t = db.ticket(id);
  if (t?.stage !== 'done' || !db.reopenDone(id, adapters.tracker?.name)) return false;
  for (const g of group) db.addEntry({ ticket: outcome, kind: 'note', key: `${HEAL_OPEN}${g.key.slice(LATE.length)}:${reopensOf(db, g) + 1}`, body: { text: `${id} opens again: ${why}. Line ${g.l.line} is late (${g.s.reason}).` } });
  await say(adapters, id, [`This ticket opens again: ${why}. It closes only when the engine stores a reading after it ends.`,
    ...group.map(g => `- ${outcome} line ${g.l.line} ("${g.l.text}"), from ${g.l.proof.source}: ${g.s.reason}.`), ...group.flatMap(g => engineRecord(db, outcome, g.l))].join('\n'), `${HEAL_OPEN}${id}:${group[0].key}:${reopensOf(db, group[0])}`);
  return true;
}
const say = async (adapters, id, text, key) => { try { await adapters.tracker?.comment?.(id, text, key); } catch { /* the notes on the outcome still name the ticket */ } };

function healBrief(db, outcome, group, source, lines) {
  return [`No reading came from ${source}, so ${lines}:`,
    ...group.map(g => `- Line ${g.l.line} ("${g.l.text}"): ${g.s.reason}.`),
    '', 'Find why no reading came and fix that. Check both sides:',
    `- The source: read ${source} the way the line's method note says, and see whether it gives a reading.`,
    '- The engine: its own record of each line, below. A look that failed, refused answers, or a run held by an open question can stop the reading while the source is healthy.',
    ...group.flatMap(g => engineRecord(db, outcome, g.l)),
    '', 'This ticket closes only when the engine stores a reading after it ends: if it ends and the next look still brings no reading, it opens again.',
    'Late lines of other outcomes join it only when they read the same source, or their proof looks fail the same way.'].join('\n');
}

// The engine's side of a late line, one bullet each: its last proof look, its method note, the outcome's last review run, and the
// open owner question.
function engineRecord(db, outcome, l) {
  const look = lastLook(db, outcome, l), method = lookMethod(db, outcome, l), q = db.openQuestion(outcome), run = db.runsOf(outcome).at(-1);
  const broke = run && db.runSteps(run.id).filter(x => x.output?.failure?.error || x.state === 'failed').at(-1);
  return [`- Line ${l.line}, last proof look: ${look ? `${at(look.at)}, ${look.result}${look.refusals?.length ? `; its answer was refused ${look.refusals.length} time(s): ${look.refusals.join('; ')}` : ''}` : 'none yet'}.`,
    `- Line ${l.line}, method note: ${method ?? 'none yet'}.`,
    `- The last review of ${outcome}: ${run ? `${run.id} is ${run.state}${broke ? `; step ${broke.id}: ${String(broke.output?.failure?.error ?? broke.state).slice(0, 300)}` : ''}` : 'none'}.`,
    `- Open owner question on ${outcome}: ${q ? `"${String(q.body?.text ?? '').slice(0, 200)}" (round ${q.round})` : 'none'}.`];
}

// Whether a look of the outcome ran after the gap's fix ticket ended (the n-th time, after n reopens): its fix reaches the source only
// at the next look, so it is opened again or the owner asked only when that look still brought no reading (2026-12-19: the round
// watches' fix merged at 06:39 UTC, their next look was at 09:30, and each fix ticket's end would have asked him at once). A look is a
// review's or the line's own proof look.
function lookedSince(db, outcome, g, fix, n = 0) {
  const key = FIXENDED + g.key.slice(LATE.length) + (n ? `:${n}` : '');
  db.addEntry({ ticket: outcome, kind: 'note', key, body: { text: `${fix} ended: if the next look of line ${g.l.line} brings no reading, it opens again${n >= HEAL_REOPENS ? ' or the owner is asked' : ''}.` } });
  const at = db.keyed(key)[0].at;
  return db.keyed(lookKey(outcome)).some(e => e.at > at) || (lastLook(db, outcome, g.l)?.at ?? -Infinity) > at;
}

async function askLate(db, outcome, l, s, key, adapters, rules, fix) {
  const t = db.ticket(outcome);
  const round = await raise(db, outcome, { ...titleBody(`Line ${l.line} of ${outcome} is late: ${s.reason}. Keep watching, or stop watching?`, 'A proof line is late. Keep watching, or stop watching?',
    `Line ${l.line} of ${outcome} ("${t?.title ?? outcome}") reads "${l.text}". Its proof comes from ${l.proof.source}, and ${s.reason}. ${fix} looked for why no reading came and ended, and still no reading came. This question closes by itself when a reading comes.`),
    choices: [{ label: WATCH_KEEP, description: 'The engine keeps looking on the line\'s schedule. Nothing changes.' },
      { label: WATCH_STOP, description: `Line ${l.line} reads not met. The next review files work, or asks you.` }],
    suggestion: WATCH_KEEP, evidence: [s.reason, `gap since ${at(s.gap)}`, `${fix} ended with no reading after it`], watch: [l.line], missed: Math.max(1, s.gap), quoted: true, class: 'owner' }, adapters, rules);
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
