// The press record of the owner's Check now and Check and count (POST /api/tickets/:id/lines/:line/check, src/proof-read.mjs checkNow).
// A press is stored the moment it comes and answered at once (202); the read then runs in the background. One record holds the proof,
// the time of the press, the time of the answer, the start and end of the read, whether scheduled reads were held or waiting at the
// press, the front process's times (when it got the request, when it sent the answer) and how it ended: a value, unread with its
// reason, or lost (the front process cut or refused the request). `proof presses --ended|--started` reads them (docs/reference/proof.md).
import { randomBytes } from 'node:crypto';
import { httpError } from './http-error.mjs';

export const PRESS = 'checkpress:';
export const FRONT_MS = 5000; // a press is answered inside this time, measured from the front process's times
export const READ_LIMIT = 5 * 60_000; // the most a background read may take
export const MAX_PRESS_READS = 4; // pressed reads that run at once; a fifth waits for a free place
export const ACCOUNT_WAIT_MS = 50 * 60_000; // a pressed agent read with no free account this long ends as unread
const KEEP_MS = 30 * 86_400_000;
const gates = new WeakMap(); // the store -> { active, line: the resolvers of the reads that wait for a free place }
const gate = db => gates.get(db) ?? gates.set(db, { active: 0, line: [] }).get(db);
const running = new WeakMap(); // the store -> the ids of the presses whose read runs in this process now
const ran = db => running.get(db) ?? running.set(db, new Set()).get(db);

const parse = t => { try { return JSON.parse(t); } catch { return null; } };
// Every press record, oldest first.
const sorted = list => list.filter(Boolean).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
export const pressesOf = db => sorted([...db.kvPrefixed(PRESS)].map(([, v]) => parse(v)));
// The same, from a bare read-only connection (openReader in src/db.mjs), for `proof presses`.
export const storedPresses = raw => sorted(raw.prepare('SELECT value FROM intake WHERE name LIKE ?').all(`${PRESS}%`).map(r => parse(r.value)));
const save = (db, r) => db.kvJson(`${PRESS}${r.id}`, r);
export const change = (db, id, fn) => { const r = db.kvJson(`${PRESS}${id}`); if (r) save(db, fn(r)); return r; };

// A press on a line whose earlier press has not ended joins it: { press, joined: true } and no second read. A press that counts never
// joins one that does not (409 busy: its reading would be shown only).
export function openPress(db, outcome, l, { count = false, held = false, frontAt = null } = {}) {
  const open = pressesOf(db).find(r => r.outcome === outcome && r.line === l.line && !r.end);
  if (open) {
    if (open.count !== count) throw httpError(409, `the proof of line ${l.line} is being read now`, { code: 'busy' });
    return { press: open, joined: true };
  }
  const now = db.now(), id = `${now}-${randomBytes(3).toString('hex')}`;
  const press = { id, outcome, line: l.line, ...(l.key ? { key: l.key } : {}), proof: l.text, count, at: now, held, answered: null, read: { start: null, end: null }, front: { got: Number.isFinite(frontAt) ? frontAt : null, sent: null }, end: null };
  save(db, press);
  for (const k of db.kvKeys(PRESS)) { const at = Number(k.slice(PRESS.length).split('-')[0]); if (at < now - KEEP_MS) db.kvDelete(k); }
  return { press, joined: false };
}

export const answered = (db, id, at = db.now()) => change(db, id, r => ({ ...r, answered: r.answered ?? at }));
// The front process sent the answer of the press at `at`.
export const frontSent = (db, id, at) => change(db, id, r => ({ ...r, front: { ...r.front, sent: Number.isFinite(at) ? at : r.front.sent } }));
// The end of a press: { kind: 'value', value } | { kind: 'unread', reason } | { kind: 'lost', reason }. A press ends once.
export function endPress(db, id, end, at = db.now()) {
  const r = db.kvJson(`${PRESS}${id}`);
  if (!r || r.end) return false;
  save(db, { ...r, end: { ...end, at }, read: { ...r.read, end: r.read.end ?? at } });
  return true;
}
// The front process cut or refused a check request: a press record that ended as lost, with the times it kept.
export function lostPress(db, { outcome, line, got, sent, why } = {}) {
  const now = db.now(), id = `${Number.isFinite(got) ? got : now}-${randomBytes(3).toString('hex')}`;
  const l = db.lines(String(outcome)).find(x => x.line === line);
  save(db, { id, outcome: String(outcome), line, ...(l?.key ? { key: l.key } : {}), proof: l?.text ?? null, count: false, at: Number.isFinite(got) ? got : now, held: false, answered: null, read: { start: null, end: null }, front: { got: Number.isFinite(got) ? got : null, sent: Number.isFinite(sent) ? sent : null },
    end: { kind: 'lost', reason: String(why ?? 'the front process cut the request').slice(0, 300), at: now } });
  return id;
}

const endOf = got => (got?.unread === true ? { kind: 'unread', reason: got.reason ?? 'the source could not be read' } : { kind: 'value', value: got?.value ?? null });
// The background read of a press: `read` returns the reading ({ value } or { unread, reason }). It ends the press with it, or with the
// reason of the failure or the timeout, never in silence.
export async function runPress(db, id, read, { limit = READ_LIMIT } = {}) {
  const set = ran(db);
  if (set.has(id)) return;
  set.add(id);
  // At most MAX_PRESS_READS pressed reads run at once, outside the limit of the scheduled reads. The next waits, and its record says so.
  const g = gate(db);
  if (g.active < MAX_PRESS_READS) g.active += 1;
  else {
    change(db, id, r => ({ ...r, waits: 'a free place' }));
    await new Promise(ok => g.line.push(ok)); // the place is handed over: `active` stays as it was
  }
  change(db, id, r => { const { waits, ...rest } = r; return { ...rest, read: { ...rest.read, start: db.now() } }; });
  let timer;
  try {
    const got = await Promise.race([read(), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`the read took longer than ${Math.round(limit / 1000)} seconds and was stopped`)), limit); timer.unref?.(); })]);
    endPress(db, id, endOf(got));
  } catch (e) {
    // A store that is closed (the engine is stopping) keeps the press open: the next start reads it again.
    try { endPress(db, id, { kind: 'unread', reason: `the read failed: ${String(e?.message ?? e).slice(0, 300)}` }); } catch {}
  } finally {
    clearTimeout(timer); set.delete(id);
    const next = g.line.shift();
    if (next) next(); else g.active -= 1;
  }
}

// A press that waits for the agent's run says what it waits for (`waits`: "an account", or why nothing starts, in `why`). Cleared when the run starts.
export function markWaits(db, outcome, waits, why = null) {
  for (const r of pressesOf(db)) if (r.outcome === outcome && !r.end && r.queued === true && (r.waits !== waits || (r.why ?? null) !== why)) change(db, r.id, x => ({ ...x, waits, ...(why ? { why } : {}) }));
}
export function clearWaits(db, outcome) {
  for (const r of pressesOf(db)) if (r.outcome === outcome && !r.end && r.waits) change(db, r.id, x => { const { waits, why, ...rest } = x; return rest; });
}
// An open pressed agent read that ends as unread with its reason. It adds nothing to the count of `--ended` and resets nothing (pressCounts).
export function endUnread(db, outcome, reason, { before = Infinity } = {}) {
  let n = 0;
  for (const r of pressesOf(db)) if (r.outcome === outcome && !r.end && r.queued === true && r.at < before && endPress(db, r.id, { kind: 'unread', reason, uncounted: true })) n += 1;
  return n;
}

// A press whose read an agent run makes (a queued check) ends with the newest check-in stored since the press. Called when a check ends.
export function settlePresses(db, outcome) {
  const lines = db.lines(outcome);
  for (const r of pressesOf(db)) {
    if (r.outcome !== outcome || r.end || ran(db).has(r.id) || r.queued !== true) continue;
    const l = lines.find(x => x.line === r.line);
    const c = l && db.checkIns(outcome, r.line, r.count ? undefined : { manual: true }).filter(x => x.got >= r.at).at(-1);
    if (c) endPress(db, r.id, endOf(c));
  }
}
// A press that waits for the agent's run (`queued`).
export const markQueued = (db, id) => change(db, id, r => ({ ...r, queued: true }));

// After an engine start (every tick, in fact): each press whose read is a code read and has not ended, with no read running here, is read again.
export function resumePresses(db, start) {
  for (const r of pressesOf(db)) if (!r.end && r.queued !== true && !ran(db).has(r.id)) start(r);
}

// The two numbers of `proof presses`, from the newest press back to the first miss. A miss is a press that ended lost, or whose answer left the
// front process after FRONT_MS (the engine's own times when no front time was kept). A miss ends the run: the number is 0 again.
//   started: presses answered in time, in a row.   ended: those of them that also ended in a reading (a value, or unread with a reason).
// A press that has not ended is not counted by `ended` and does not reset it.
const slow = r => { const a = r.front.got, b = r.front.sent; return (Number.isFinite(a) && Number.isFinite(b) ? b - a : r.answered == null ? 0 : r.answered - r.at) >= FRONT_MS; };
export const missed = r => r.end?.kind === 'lost' || slow(r);
export function pressCounts(list) {
  let started = 0, ended = 0;
  for (const r of [...list].reverse()) {
    if (missed(r)) break;
    started += 1;
    if (r.end && !r.end.uncounted) ended += 1; // an unread end the owner's pause or a missing account caused counts for nothing
  }
  return { started, ended };
}
