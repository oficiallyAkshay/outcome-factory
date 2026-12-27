// Each press on "Chat about this question" is recorded twice: its start (the ticket and the place: the Needs page, the graph or the
// Mac app) and its end (the field takes text and Send can be pressed, or the closed note showed, or it failed). The records sit in the
// engine's key-value store. `questions check chat-opens` reads them (docs/reference/questions.md); nothing else changes them.
// A planted press (planted: true) is one the engine drove itself on a planted question (src/chat-plant.mjs).
import { randomBytes } from 'node:crypto';

const PREFIX = 'chat-press:';
export const PLACES = ['needs', 'graph', 'mac'];
export const OUTCOMES = ['ready', 'closed', 'failed'];
export const FAST_MS = 2000; // a good press ends within this time
export const WAIT_MS = 10_000; // a start with no end after this time is a failed press
const KEEP_MS = 30 * 86_400_000;
export const PLANTED_PREFIX = 'planted-chat-';
export const PLANTED_OPEN = `${PLANTED_PREFIX}open`;
export const PLANTED_CLOSED = `${PLANTED_PREFIX}closed`;
export const isPlanted = ticket => String(ticket ?? '').startsWith(PLANTED_PREFIX);

export class PressError extends Error { constructor(status, message) { super(message); this.status = status; } }

// The start of a press: { ticket, place, planted?, held? }. Returns { id, at }.
export function pressStart(db, b, now = db.now()) {
  const ticket = typeof b?.ticket === 'string' ? b.ticket.trim() : '';
  if (!ticket) throw new PressError(400, 'a ticket is required');
  if (!PLACES.includes(b?.place)) throw new PressError(400, `place is one of ${PLACES.join(', ')}`);
  const planted = isPlanted(ticket);
  if (!planted && !db.ticket(ticket)) throw new PressError(404, 'no ticket');
  const id = `${now}-${randomBytes(3).toString('hex')}`;
  const open = planted ? ticket === PLANTED_OPEN : !!db.openQuestion(ticket);
  db.kv(`${PREFIX}${id}:start`, JSON.stringify({ ticket, place: b.place, planted, held: b.held === true, open, at: now }));
  for (const k of db.kvKeys(PREFIX)) { const at = Number(k.slice(PREFIX.length).split('-')[0]); if (at < now - KEEP_MS) db.kvDelete(k); }
  return { id, at: now };
}

// The end of a press: { outcome: ready | closed | failed }. A second end for one press is refused.
export function pressEnd(db, id, b, now = db.now()) {
  if (!db.kv(`${PREFIX}${id}:start`)) throw new PressError(404, 'no such press');
  if (!OUTCOMES.includes(b?.outcome)) throw new PressError(400, `outcome is one of ${OUTCOMES.join(', ')}`);
  if (db.kv(`${PREFIX}${id}:end`)) throw new PressError(409, 'the press already has its end');
  db.kv(`${PREFIX}${id}:end`, JSON.stringify({ outcome: b.outcome, at: now, ...(typeof b.reason === 'string' && b.reason ? { reason: b.reason.slice(0, 200) } : {}) }));
  return { id, at: now };
}

// Every press, oldest first: { id, ticket, place, planted, held, open, at, end: { outcome, at } | null }.
export function readPresses(db) {
  const out = [];
  for (const [k, v] of db.kvPrefixed(PREFIX)) {
    if (!k.endsWith(':start')) continue;
    const id = k.slice(PREFIX.length, -':start'.length);
    const end = db.kv(`${PREFIX}${id}:end`);
    out.push({ id, ...JSON.parse(v), end: end ? JSON.parse(end) : null });
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

// One press: 'good' (ready within FAST_MS), 'slow' (ready, later: adds nothing), 'bad' (no field, the closed note on an open question,
// or no end after WAIT_MS), 'wait' (no end yet, still inside WAIT_MS) or 'skip' (the closed note on a question that is closed).
export function judgePress(p, now) {
  if (!p.end) return now - p.at > WAIT_MS ? ['bad', 'no end within 10 seconds'] : ['wait', ''];
  if (p.end.outcome === 'failed') return ['bad', p.end.reason ? `the press failed: ${p.end.reason}` : 'the press failed'];
  if (p.end.outcome === 'closed') return p.open ? ['bad', 'the closed note showed on an open question'] : ['skip', ''];
  return p.end.at - p.at <= FAST_MS ? ['good', ''] : ['slow', ''];
}

const CASES = [['planted press from the Needs page', p => p.planted && p.place === 'needs'], ['planted press from the graph', p => p.planted && p.place === 'graph'],
  ['planted press with the earlier messages held back 5 seconds', p => p.planted && p.held], ['real press from the Mac app', p => !p.planted && p.place === 'mac']];

// { count, why }: the newest presses in a row that ended within 2 seconds with a working field. A bad press resets it to 0, a slow press
// adds nothing. 0 until the good presses hold every case of CASES. `why` has one line for each missing case and each bad press.
export function chatOpens(db, now = db.now()) {
  const presses = readPresses(db);
  let count = 0;
  const why = [], good = [];
  for (const p of presses) {
    const [verdict, reason] = judgePress(p, now);
    if (verdict === 'bad') { count = 0; why.push(`${new Date(p.at).toISOString()} ${p.ticket} ${p.place}${p.planted ? ' planted' : ''}: ${reason}`); }
    else if (verdict === 'good') { count++; good.push(p); }
  }
  const missing = CASES.filter(([, f]) => !good.some(f)).map(([name]) => `missing: no ${name}`);
  return { count: missing.length ? 0 : count, why: [...missing, ...why] };
}
