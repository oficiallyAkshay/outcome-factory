// A proof look (owner, 2026-12-20): one short LLM run for each due Clock proof line, apart from the outcome review. On the line's
// clock the engine asks the agent (its `look`, a cheap model) for one reading of the line's source, with the method its last good
// reading used. The agent reads the source any way it finds, and gives the reading and an updated method; no reader code lives in a
// repository. Nothing holds a look: not the outcome's review, another run, nor an open owner question (an owner question holds work,
// never measurement). An answer the engine cannot read goes back to the same session with the reason; the owner is never asked.
// Stored per line (kv): its next look, the method note of its last good reading, and the record of its last look (the heal ticket's
// brief reads it, src/proof-watch.mjs).
import { nextClock } from './proof.mjs';
import { lockOf } from './proof-typed.mjs';

export const LOOK_TRIES = 3; // the first answer and two sends back
export const LOOK_RETRY_MS = 10 * 60_000; // a look that brought no reading tries again this soon, at the latest on its next slot
export const MAX_LOOKS = 3; // looks at work at once
const NEXT = 'prooflook:next:', METHOD = 'prooflook:method:', LAST = 'prooflook:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
const MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
export const FAULT = 'prooffault:';
// The keys of the records that name a line's repair tickets (src/proof-watch.mjs): its heal ticket, and a gap's fix ticket.
export const HEAL = 'proofheal:', FIXGAP = 'prooflatefix:';

// A fault of the Proof row (row) clears once the row reads; one of a review's readings (read), once a reading reads. Here and not in
// src/proof-watch.mjs (which imports this file) so the two do not import each other.
export function clearFaults(db, outcome, l, kind) {
  for (const a of db.alarms(outcome)) if (a.key.startsWith(`${FAULT}${outcome}:${l.key ?? `#${l.line}`}:${kind}:`)) db.clearAlarm(a.key);
}

// The lines a line's After row names that are not done yet (met by a review or by their proof), by line number. Until they are done,
// the line's work cannot ship, so its readings are not judged: it neither fails nor turns late (owner's board, 2026-12-19).
export function waitsOn(l, lines) {
  if (!Array.isArray(l.after)) return [];
  return l.after.map(k => lines.find(x => x.key === k)).filter(p => p && p.state !== 'met' && p.mark?.state !== 'met').map(p => p.line);
}

// The lock of a line's proof (src/proof-typed.mjs lockOf): { locked, waitsFor }, locked while a build ticket under the line is open.
// A heal ticket, which finds why no reading came, is a repair of the proof and never locks it: it closes only on a reading.
export function lockOn(db, outcome, l) {
  const repair = new Set(db.entries(outcome, 'made').filter(e => e.key.startsWith(HEAL) || e.key.startsWith(FIXGAP)).map(e => e.body?.id));
  return lockOf(db.children(outcome), l.line, repair);
}

// The record of a line's last proof look: { at, result, refusals, error? }, or null before the first.
export function lastLook(db, outcome, l) { try { return JSON.parse(db.kv(LAST + lid(outcome, l))); } catch { return null; } }
export const lookMethod = (db, outcome, l) => db.kv(METHOD + lid(outcome, l));

// The Clock proof lines due a look now, as [{ outcome, l }]: a watched open outcome's line with a Proof row that reads, a date, not
// met, not waiting for its After lines and not locked by an open build ticket, whose next look has come (a line never looked at, or
// just unlocked, is due at once).
export function dueLooks(db, now = db.now()) {
  const out = [];
  for (const [id, lines] of db.watched()) {
    if (db.ticket(id)?.intent !== 'open') continue;
    for (const l of lines) {
      if (!clocked(l) || waitsOn(l, lines).length || lockOn(db, id, l).locked) continue;
      if (Number(db.kv(NEXT + lid(id, l)) ?? -Infinity) <= now) out.push({ outcome: id, l });
    }
  }
  return out;
}
const clocked = l => l.proof?.trigger?.type === 'Clock' && !l.proof.reason && l.state !== 'met' && l.mark?.state !== 'met' && l.due != null;

// The earliest next proof look after now, for the controller's timer; null when none is pending.
export function lookDue(db, now = db.now()) {
  const at = [];
  for (const [id, lines] of db.watched()) {
    if (db.ticket(id)?.intent !== 'open') continue;
    for (const l of lines) if (clocked(l) && !lockOn(db, id, l).locked) { const t = Number(db.kv(NEXT + lid(id, l)) ?? -Infinity); if (t > now) at.push(t); }
  }
  return at.length ? Math.min(...at) : null;
}

const rowOf = p => [`${p.kind} ${p.comparison} ${p.number}${p.unit ? ` ${p.unit}` : ''}`, p.window ? `${p.window.count} ${p.window.unit}s` : null, p.source,
  `Clock ${p.trigger.schedule.at ? `${p.trigger.schedule.day ? `weekly ${p.trigger.schedule.day}` : 'daily'} ${p.trigger.schedule.at}` : `every ${p.trigger.schedule.every} ${p.trigger.schedule.unit}s`}`].filter(Boolean).join('; ');

export function lookPrompt(outcome, title, l, method) {
  return [`Take one proof reading for line ${l.line} of outcome ${outcome}${title ? ` ("${title}")` : ''}.`,
    `The line: "${l.text}"`,
    `Its Proof row: ${rowOf(l.proof)}`,
    `The source to read: ${l.proof.source}`,
    method ? `How the last good reading was taken (repeat it; if it fails, find another way): ${method}` : 'No reading was taken before: find a way to read the source (a URL, a command, a file).',
    // One reading is the newest value, never the worst of the window (live, 2026-12-20: a first look took the longest gap of 3 days,
    // one from before the fix that the count had already passed, and failed a line whose newest gaps all held).
    `One reading is the value at the source's newest data point (for a time between events: the newest such time), and "made" is the time of that data point. Never give the worst, the sum or the average over ${l.proof.window ? `the ${l.proof.window.count} ${l.proof.window.unit}s` : 'a period'}: ${l.proof.window ? 'that window is how long the readings must hold, and ' : ''}the engine counts the readings itself.`,
    'Read the source now. Change nothing. Reply with JSON only, no other text:',
    '{"readings":[{"value":<a number>,"made":"<the ISO time the proof was made>"}],"method":"<how you read it: the URL or command, so the next look can repeat it>"}',
    'If you cannot read the source: {"readings":[{"unread":true,"reason":"<why>"}],"method":"<what you tried>"}'].join('\n');
}

// The readings and method of a look's answer; throws with the reason when the engine cannot read it. What the engine can work out
// itself it fills: a reading with no `made` was made at the look, a number given as text is that number.
export function readLook(text, now) {
  const s = String(text ?? ''), json = s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1);
  let r;
  try { r = JSON.parse(json); } catch { throw new Error('the answer is not one JSON object {"readings":[...],"method":"..."}'); }
  if (!Array.isArray(r?.readings) || !r.readings.length) throw new Error('the answer has no "readings" list: give one reading, or {"unread":true,"reason":"<why>"}');
  const readings = r.readings.map((x, i) => {
    if (x?.unread === true) return { unread: true, reason: typeof x.reason === 'string' ? x.reason : null, made: now };
    const value = typeof x?.value === 'string' && x.value.trim() !== '' ? Number(x.value) : x?.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`reading ${i + 1} has no number "value"`);
    const made = x.made == null ? now : typeof x.made === 'number' ? x.made : Date.parse(x.made);
    if (!Number.isFinite(made)) throw new Error(`reading ${i + 1} has a "made" that is not a time`);
    return { value, made: Math.min(made, now) };
  });
  return { readings, method: typeof r.method === 'string' && r.method.trim() ? r.method.trim().slice(0, 2000) : null };
}

// One look of one line: the reading is stored as a sample, the method note kept when the reading read, and the look recorded.
// Before its first good look, the method is the one the line's last review reading named. Returns the record.
export async function lookLine(db, agent, outcome, l, { signal } = {}) {
  const now = db.now(), key = lid(outcome, l), refusals = [];
  let session = null, got = null, error = null;
  try {
    let said = await agent.look(lookPrompt(outcome, db.ticket(outcome)?.title, l, lookMethod(db, outcome, l) ?? l.method ?? null), { signal });
    for (let i = 1; ; i++) {
      session = said?.session ?? session;
      try { got = readLook(said?.text, db.now()); break; } catch (e) { refusals.push(e.message); }
      if (i >= LOOK_TRIES || !session) break;
      said = await agent.look(`The engine cannot read your answer: ${refusals.at(-1)}. Reply again with the JSON only.`, { signal, session });
    }
  } catch (e) { error = String(e?.message ?? e).slice(0, 300); }
  const read = got?.readings.some(x => x.unread !== true);
  const sched = l.proof.trigger.schedule, slot = nextClock(sched, now);
  db.tx(() => {
    // A line locked while its look ran takes no check-in.
    if (got && !lockOn(db, outcome, l).locked) { db.addCheckIns(outcome, l.line, got.readings.map(x => ({ ...x, source: l.proof.source }))); if (read) clearFaults(db, outcome, l, 'read'); }
    if (read && got.method) db.kv(METHOD + key, got.method);
    db.kv(NEXT + key, String(read ? slot : Math.min(slot, now + Math.min(LOOK_RETRY_MS, sched.every * MS[sched.unit]))));
  });
  const result = error ? `the look failed: ${error}` : !got ? 'no answer the engine could read' : read ? `read ${got.readings.filter(x => x.unread !== true).map(x => x.value).join(', ')}` : `the source could not be read: ${got.readings[0].reason ?? 'no reason given'}`;
  const record = { at: now, result, refusals, ...(error ? { error } : !got ? { error: refusals.at(-1) } : {}) };
  db.kv(LAST + key, JSON.stringify(record));
  return record;
}
