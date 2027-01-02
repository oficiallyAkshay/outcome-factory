// Each press on "Chat about this question" is recorded twice: its start (the ticket and the place: the Needs page, the graph or the
// Mac app) and its end (the field takes text and Send can be pressed, or the closed note showed, or it failed). The records sit in the
// engine's key-value store. `questions check chat-opens` reads them (docs/reference/questions.md); nothing else changes them.
// A planted press (planted: true) is one the engine drove itself on a planted question (src/chat-plant.mjs).
import { randomBytes } from 'node:crypto';
import { kindOf } from './chat-kinds.mjs';
import { PLANTED_OPEN, isPlanted, plantedOf } from './chat-planted.mjs';

const PREFIX = 'chat-press:';
export const PLACES = ['needs', 'graph', 'mac', 'outcome'];
// The press of any kind that has a contract (src/chat-kinds.mjs): { kind, id, place, version?, at } and its end, kept beside the question records.
const ANY = 'chats-press:';
// `left`: the owner closed the chat or left before the field worked, inside 10 seconds. It is stored and adds nothing (src/chats-opens.mjs).
export const OUTCOMES = ['ready', 'closed', 'failed', 'left'];
export const FAST_MS = 2000; // a good press ends within this time
export const HELD_MS = 5000; // a planted press holds the earlier messages back this long: its field may wait for them
export const WAIT_MS = 10_000; // a start with no end after this time is a failed press
const KEEP_MS = 30 * 86_400_000;
export { PLANTED_OPEN, isPlanted };
// The test objects of the live runs, and the sessions a run or a review started: a press on them is stored as a test press, which no count reads.
export const TEST_OBJECTS = ['press-test', 'planted-pages'];
export const TEST_SESSIONS = ['run', 'review'];
const isTest = (b, target) => b?.test === true || TEST_SESSIONS.includes(b?.session) || TEST_OBJECTS.includes(target);

export class PressError extends Error { constructor(status, message) { super(message); this.status = status; } }

// The start of a press: { kind?, id? | ticket, place, version?, planted?, held? }. A kind other than question has its contract and its object.
// A press on a question is stored in the question record (read by `questions check chat-opens`) and in the record of every kind.
// Returns { id, at }.
export function pressStart(db, b, now = db.now()) {
  const kind = typeof b?.kind === 'string' && b.kind ? b.kind : 'question';
  const target = typeof (b?.id ?? b?.ticket) === 'string' ? (b.id ?? b.ticket).trim() : '';
  if (!target) throw new PressError(400, kind === 'question' ? 'a ticket is required' : 'an id is required');
  if (!PLACES.includes(b?.place)) throw new PressError(400, `place is one of ${PLACES.join(', ')}`);
  const version = b?.version === undefined ? null : String(b.version).slice(0, 40);
  // A start sent again (a window whose first try the front refused past its 1 s) carries the same key and gets the press it made, never a second one.
  const key = typeof b?.key === 'string' && /^[\w.-]{1,40}$/.test(b.key) ? b.key : null;
  const again = key && db.kvJson(`${ANY}key:${key}`);
  if (again) return again;
  const id = `${now}-${randomBytes(3).toString('hex')}`;
  const made = r => { if (key) db.kvJson(`${ANY}key:${key}`, r); return r; };
  const test = isTest(b, target), planted = isPlanted(target);
  // The page a planted press opened: its source, commit and branch, and whether the served copy was set aside for being behind main.
  const page = b?.page && typeof b.page === 'object' ? { source: String(b.page.source ?? '').slice(0, 20) || null, commit: b.page.commit ? String(b.page.commit).slice(0, 40) : null, branch: b.page.branch ? String(b.page.branch).slice(0, 100) : null, behind: b.page.behind === true } : null;
  // The record of every kind: the object, the place, the panel version, whether the object was open at the press, and whether it is a planted or a test press.
  const any = open => db.kvJson(`${ANY}${id}:start`, { kind, id: target, place: b.place, version, held: b.held === true, open, planted, test, at: now, ...(page ? { page } : {}) });
  if (kind !== 'question') {
    const c = kindOf(kind);
    if (!c) throw new PressError(400, `no chat for the kind ${kind}`);
    const state = planted ? (target === plantedOf(kind).open || target === plantedOf(kind).closed ? { closed: target === plantedOf(kind).closed } : null) : c.closed(db, target);
    if (!state) throw new PressError(404, `no such ${c.noun}`);
    any(!state.closed);
    return made({ id, at: now });
  }
  if (!planted && !db.ticket(target)) throw new PressError(404, 'no ticket');
  const open = planted ? target === PLANTED_OPEN : !!db.openQuestion(target);
  // A test press is never in the question record: the question check reads that record and counts none of them.
  if (!test) db.kvJson(`${PREFIX}${id}:start`, { ticket: target, place: b.place, planted, held: b.held === true, open, at: now, ...(page ? { page } : {}) });
  any(open);
  for (const k of db.kvKeys(PREFIX)) { const at = Number(k.slice(PREFIX.length).split('-')[0]); if (at < now - KEEP_MS) db.kvDelete(k); }
  for (const k of db.kvKeys(ANY)) { const at = k.startsWith(`${ANY}key:`) ? db.kvJson(k)?.at : Number(k.slice(ANY.length).split('-')[0]); if (at < now - KEEP_MS) db.kvDelete(k); }
  return made({ id, at: now });
}

// The end of a press: { outcome: ready | closed | failed }. A second end for one press is refused.
export function pressEnd(db, id, b, now = db.now()) {
  const own = db.kv(`${PREFIX}${id}:start`), any = db.kv(`${ANY}${id}:start`);
  if (!own && !any) throw new PressError(404, 'no such press');
  if (!OUTCOMES.includes(b?.outcome)) throw new PressError(400, `outcome is one of ${OUTCOMES.join(', ')}`);
  if (db.kv(`${PREFIX}${id}:end`) || db.kv(`${ANY}${id}:end`)) throw new PressError(409, 'the press already has its end');
  // `field`: what the panel saw at a real press, { enabled, focused }. `picture`: the file kept of the page after a planted press failed.
  const field = b.field && typeof b.field === 'object' ? { enabled: b.field.enabled === true, focused: b.field.focused === true } : null;
  const end = JSON.stringify({ outcome: b.outcome, at: now, ...(typeof b.reason === 'string' && b.reason ? { reason: b.reason.slice(0, 200) } : {}), ...(field ? { field } : {}), ...(typeof b.picture === 'string' && b.picture ? { picture: b.picture.slice(0, 300) } : {}) });
  if (own) db.kv(`${PREFIX}${id}:end`, end);
  if (any) db.kv(`${ANY}${id}:end`, end);
  return { id, at: now };
}

// Every press of every kind, oldest first: { id, kind, objectId, place, version, held, at, end: { outcome, at } | null }.
export function readAnyPresses(db) {
  const out = [];
  for (const [k, v] of db.kvPrefixed(ANY)) {
    if (!k.endsWith(':start')) continue;
    const id = k.slice(ANY.length, -':start'.length), end = db.kv(`${ANY}${id}:end`), p = JSON.parse(v);
    out.push({ id, kind: p.kind, objectId: p.id, place: p.place, version: p.version, held: p.held, open: p.open ?? null, planted: p.planted === true, test: p.test === true, ...(p.page ? { page: p.page } : {}), at: p.at, end: end ? JSON.parse(end) : null });
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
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
  if (!p.end) return now - p.at > WAIT_MS ? ['bad', 'no end within 10 seconds', 'a start with no end record after 10 seconds'] : ['wait', '', 'a start with no end record yet'];
  if (p.end.outcome === 'failed') return ['bad', p.end.reason ? `the press failed: ${p.end.reason}` : 'the press failed', 'a press with no working field'];
  if (p.end.outcome === 'left') return ['skip', '', 'a press left before the field worked']; // left early: the owner closed or left before the field worked
  if (p.end.outcome === 'closed') return p.open ? ['bad', 'the closed note showed on an open question', 'the closed note on an open question'] : ['skip', '', 'the closed note on a closed question'];
  const limit = FAST_MS + (p.planted && p.held ? HELD_MS : 0);
  return p.end.at - p.at <= limit ? ['good', ''] : ['slow', `ended in ${p.end.at - p.at} ms, over the limit of ${limit} ms`, 'a working field slower than its limit'];
}

const CASES = [['planted press from the Needs page', p => p.planted && p.place === 'needs'], ['planted press from the graph', p => p.planted && p.place === 'graph'],
  ['planted press with the earlier messages held back 5 seconds', p => p.planted && p.held]];
// A real press from the Mac app is no case: the planted presses run on their own, and no owner's press is needed for the number to move.

// { count, why }: the newest presses in a row that ended within 2 seconds with a working field. A bad planted press resets it to 0 (a real press from the app never does), a slow press
// adds nothing (a planted press that holds the messages back has 5 more seconds). 0 until the good presses hold every case of CASES. `why` has one line for each missing case and each bad press.
export function chatOpens(db, now = db.now()) {
  const presses = readPresses(db);
  let count = 0;
  const why = [], good = [];
  let last = null, slow = null, newest = null;
  const pageOf = p => (p.page ? ` [page ${p.page.source} ${p.page.commit ? p.page.commit.slice(0, 12) : 'no commit'}${p.page.branch ? ` on ${p.page.branch}` : ''}]` : '');
  const record = p => `press ${p.id} at ${new Date(p.at).toISOString()} on ${p.ticket} from ${p.place}${p.planted ? ' (planted)' : ''}${pageOf(p)}`;
  for (const p of presses) {
    const [verdict, reason, rule] = judgePress(p, now);
    // A real press (an owner's press from the app) is no part of the count: the planted presses run on their own and the number is theirs alone.
    // A real press that went bad is one line of its own and resets nothing, else one stray press from the app holds the count at 0.
    if (!p.planted) { if (verdict === 'bad') why.push(`${new Date(p.at).toISOString()} ${p.ticket} ${p.place}: a real press that adds nothing to the count: ${reason}${pageOf(p)}`); continue; }
    // The newest press that did not count, whatever the cause: a reset, a slow press, a press with no end yet, or one left early.
    newest = verdict === 'good' ? null : { rule, record: `${record(p)}${reason ? `: ${reason}` : ''}` };
    if (verdict === 'slow') slow = { p, reason }; else if (verdict === 'good') slow = null;
    if (verdict === 'bad') { count = 0; last = { rule, record: `${record(p)}: ${reason}` }; why.push(`${new Date(p.at).toISOString()} ${p.ticket} ${p.place}${p.planted ? ' planted' : ''}: ${reason}${pageOf(p)}`); }
    else if (verdict === 'good') { count++; good.push(p); }
  }
  // A planted press that failed for want of a browser: one line of its own, with the newest cause.
  // A cause counts only until a later planted press got past it: a browser missing in December is no cause of a press that ran in January.
  const failedBy = re => { const all = presses.filter(p => p.planted), hit = all.filter(p => p.end?.outcome === 'failed' && re.test(p.end.reason ?? '')).pop(); return hit && !all.some(p => p.at > hit.at && !re.test(p.end?.reason ?? '')) ? hit : undefined; };
  const browser = failedBy(/puppeteer-core is not installed|no Chrome found/);
  if (browser) why.unshift(`missing: the press browser: ${browser.end.reason}`);
  // No planted press at all, or the app did not answer: one line of its own, so the cause is named and not left to guess.
  const planted = presses.filter(p => p.planted);
  if (!planted.length) why.unshift('missing: no planted press has run yet: the hourly chatPlant job starts 90 seconds after the engine starts, so check the engine log for "planted chat press"');
  const silent = failedBy(/ERR_CONNECTION|ECONNREFUSED|net::ERR|Navigation timeout|chatPlant\.url is not set/);
  if (silent) why.unshift(`missing: the app did not answer the press: ${silent.end.reason}`);
  // The rule that last set the count back to 0, with the press behind it; and the slow press after it that keeps the count from rising.
  if (last) why.unshift(`last reset: ${last.rule}: ${last.record}`);
  if (slow) why.unshift(`the newest press that did not count was slow, so the count cannot rise: ${record(slow.p)}: ${slow.reason}`);
  // The newest planted press measured a release because the served page is a development copy behind main: one line, so the cause is named.
  const lastPlanted = planted.at(-1);
  if (lastPlanted?.page?.behind) why.unshift('the served page is a development copy that is behind main of the app repository: the planted press opens the newest page release that holds main');
  // The rule behind the newest press that did not count, by name, so the next miss needs no guessing.
  if (newest) why.unshift(`newest press that did not count: ${newest.rule}: ${newest.record}`);
  const missing = CASES.filter(([, f]) => !good.some(f)).map(([name]) => `missing: no ${name}`);
  return { count: missing.length ? 0 : count, why: [...missing, ...why], last, newest };
}
