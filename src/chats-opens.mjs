// `chats check opens` (docs/reference/chats.md): do the presses on "Chat about this ..." open a working chat, on proofs and on questions?
// It reads the presses of every kind (src/chat-presses.mjs, the `chats-press:` records) and counts, for each kind, the newest good presses
// in a row. The number is twice the smaller of the two runs, so it is 0 until both kinds have a run. Only presses on the new panel count:
// a press carries the panel's version, and a change of version sets both runs back to 0. The question check (`questions check chat-opens`)
// reads its own records and is unchanged.
import { readAnyPresses, FAST_MS, WAIT_MS } from './chat-presses.mjs';

const KINDS = ['proof', 'question'];
const iso = t => new Date(t).toISOString();

// One press: 'good' (a working field within FAST_MS), 'slow' (a working field, later: adds nothing), 'bad' (no field, a field that was not
// enabled with the focus, the closed note on an open object, or no end after WAIT_MS), 'wait' (no end yet, still inside WAIT_MS) or 'skip'
// (the closed note on a closed object, or left early: adds nothing and resets nothing).
export function judgeOpen(p, now) {
  if (!p.end) return now - p.at > WAIT_MS ? ['bad', 'no end within 10 seconds'] : ['wait', ''];
  const o = p.end.outcome;
  if (o === 'left') return ['skip', ''];
  if (o === 'failed') return ['bad', p.end.reason ? `the press failed: ${p.end.reason}` : 'the press failed'];
  if (o === 'closed') return p.open === false ? ['skip', ''] : ['bad', 'the closed note showed on an open object'];
  if (p.open === false) return ['bad', 'a field showed on a closed object'];
  // A real press: the panel says whether the field is enabled and has the focus, and no typed text is needed. A planted press always types.
  if (!p.planted && p.end.field && !(p.end.field.enabled && p.end.field.focused)) return ['bad', 'the field was not enabled with the focus'];
  return p.end.at - p.at <= FAST_MS ? ['good', ''] : ['slow', ''];
}

// { count, runs: { proof, question }, why, misses }. `misses` is each press that set a run back: { press, kind, object, place, reason }.
export function chatsOpens(db, now = db.now()) {
  // A test press (a test object of the live runs, or a session a run or a review started) is stored and read by no count.
  let presses = readAnyPresses(db).filter(p => !p.test && KINDS.includes(p.kind));
  // The new panel is the version of the newest press that names one; a press of another version is of an older panel and counts for nothing.
  const version = presses.map(p => p.version).filter(v => v !== null && v !== undefined).pop();
  if (version !== undefined) presses = presses.filter(p => p.version == null || p.version === version);
  const runs = { proof: 0, question: 0 }, why = [], misses = [];
  for (const p of presses) {
    const [verdict, reason] = judgeOpen(p, now);
    if (verdict === 'bad') {
      runs[p.kind] = 0;
      why.push(`${iso(p.at)} ${p.kind} ${p.objectId} ${p.place}${p.planted ? ' planted' : ''} (press ${p.id}): ${reason}`);
      misses.push({ press: p.id, kind: p.kind, object: p.objectId, place: p.place, planted: p.planted, reason, picture: p.end?.picture ?? null });
    } else if (verdict === 'good') runs[p.kind]++;
  }
  for (const kind of KINDS) if (!presses.some(p => p.kind === kind && p.planted)) why.unshift(`missing: no planted press on a ${kind} has run yet`);
  return { count: 2 * Math.min(runs.proof, runs.question), runs, why, misses };
}

// --- the misses: each goes once to the ticket door, with its record and the order to write the failing test first. A miss that an open
// ticket covers (the same kind, place and cause) joins that ticket. deps: { file(plan) => ticket id, released(id) => bool, outcome, line, repo }.
const TICKET = 'chats-opens:ticket:';
const slug = s => String(s).toLowerCase().replace(/\d+/g, '').replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
export async function fileMisses(db, deps, misses) {
  const filed = [];
  for (const m of misses) {
    const key = `opens-${m.kind}-${m.place}-${slug(m.reason)}`.slice(0, 80);
    const open = db.kv(`${TICKET}${key}`);
    if (open && !deps.released(open)) continue;
    const body = [`A press on the chat of a ${m.kind} did not open a working chat.`, '', `Object: ${m.object}. Place: ${m.place}.${m.planted ? ' A planted press.' : ''} Press: ${m.press}.`, `Cause: ${m.reason}`,
      ...(m.picture ? ['', `A picture of the page is kept at ${m.picture}.`] : []),
      '', 'Write the failing test first: a test that makes this press and fails with this cause. See it fail, then fix the cause.'].join('\n');
    const plan = { key, into: deps.outcome, tickets: [{ key: 'fix', title: `Fix a chat press that did not open: ${m.kind} ${m.place}`, repo: deps.repo, line: deps.line ?? 1, body, done: [`A press on the chat of a ${m.kind} from ${m.place} opens a working chat, with a test that fails without the change.`] }] };
    const ticket = await deps.file(plan);
    if (ticket) { db.kv(`${TICKET}${key}`, ticket); filed.push(ticket); }
  }
  return filed;
}

// The engine's job, after each planted press: off until chat.opensOutcome names the outcome whose line the misses are filed under.
export async function opensJob(b, { file, now = b.db.now() }) {
  const chat = b.cfg.chat ?? {};
  if (!chat.opensOutcome) return null;
  const repos = b.cfg.adapters?.repos ?? {};
  const repo = chat.opensRepo ?? chat.answersRepo ?? Object.keys(repos).find(k => /\/outcome-factory$/.test(repos[k].github)) ?? Object.keys(repos)[0];
  return fileMisses(b.db, { file, released: id => b.db.ticket(id)?.stage === 'done', outcome: chat.opensOutcome, line: chat.opensLine ?? 1, repo }, chatsOpens(b.db, now).misses);
}
