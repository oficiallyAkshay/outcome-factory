// The proof check: the only reader of a proof. When the scheduler (src/proof-schedule.mjs) names an outcome with
// due proofs, the engine starts one run of the job `proof-check` on that outcome, in its work stream and on one of its slots
// (src/controller.mjs startProofChecks). One session reads every due proof of the outcome and gives one check-in for each; plain code
// then counts the check-ins against each target and sets the state.
//   - due (code): the due proofs, each with its typed source, where it is read ("read on"), its target and the method its last good
//     check-in used. A proof whose line an open owner question names is left out: a question on another line stops nothing.
//     A command proof with a number target, read on the engine's own Mac, is run and read here by code (readByCode): its command
//     prints one number, and that number is its check-in. No model session reads it, so a live limit (free disk, memory, CPU) can be
//     read every few minutes at no model cost. One whose command fails or prints anything but one number goes to the read step.
//   - read (agent): the cheapest model that passes; a judged-text source asks for the stronger one (`stronger`, src/agent adapter).
//     It changes nothing, and starts only when a proof is left to read (`proofs.any`): when code read every due proof, none starts.
//   - count (code): an answer the engine cannot read goes back to the same session with the reason (the runner's send-back). Once the
//     send-backs are used up, each proof gets an unread check-in with that reason: the owner is never asked about an answer's shape.
//     Then each check-in is stored (a line locked while the run read takes none, unless its proof is read while locked), each line's mark is set (src/proof-watch.mjs
//     proveLines), and a line whose proof is met closes: its state is met (db.judgeLines, the same line state the outcome's stage,
//     the live stream, the API and the done report read), the tracker's tick, and the "proof met" event.
//   - why (agent) and explain (code): only when the count left a proof red, the same session finds out why and picks one of four for
//     each red proof; the engine acts on the pick (src/proof-why.mjs).
// A due check in which code reads a proof reads it at once with no slot (readCodeNow, at most 2 at a time); only a judged proof and the
// why step of a red one wait for a slot below.
// A paused work stream's proofs are still read, with no why step. A stream with 0 slots starts nothing: each due proof gets the check-in "skipped: stream paused". A check
// takes one slot of the engine machine and one of its work stream, and waits while either has none.
import { dueProofs, checkEnded, checkCounted, checkFailed, narrowCheck, holdEvent, askCheck, askedCounted } from './proof-schedule.mjs';
import { httpError } from './http-error.mjs';
import { proveLines, closeMet, lockOn } from './proof-watch.mjs';
import { syncCheckouts } from './repo-sync.mjs';
import { restartOf, sourceText, ENGINE_MACHINE } from './proof-typed.mjs';
import { readByCode, defaultContext, CODE_TIMEOUT } from './proof-code-read.mjs';
import { lookMethod, noteLook, staleMethod } from './proof-look.mjs';
import { tickMet } from './outcomes.mjs';
import { WHY_INDEX, redOf } from './proof-why.mjs';
import { liveDue, liveRead } from './live-check.mjs';
import { fingerprint, decideRead, noteRead } from './proof-print.mjs';
import { readLineWork } from './line-proof.mjs';
import { fileUnreadFix, clearUnread, stayReason, BOARD_CAUSE, MACHINE_CODES } from './proof-unread.mjs';
import { clock } from './time.mjs';
import { settlePresses, runPress } from './check-presses.mjs';
import { keepWaits, askWaits, saveModel } from './waiting.mjs';

export const PROOF_JOB = 'proof-check';
export const PROOF_INDEX = 'index/proof-check.md';
export const PROOF_SENDS = 2; // send-backs of an answer the engine cannot read, before each proof is stored unread
export const PROOF_RUNBOOK = { id: PROOF_JOB, description: 'Read every due proof of an outcome and give one check-in for each; the engine counts them and sets each line\'s state.',
  steps: [
    { id: 'due', label: 'Listing the due proofs', kind: 'code', run: 'proofs.due' },
    { id: 'read', label: 'Reading the proofs', kind: 'agent', index: PROOF_INDEX, when: 'proofs.any', purpose: 'check', maxTurns: 40, retries: 1 },
    { id: 'count', label: 'Counting the check-ins', kind: 'code', run: 'proofs.count', onFail: 'read', maxRedo: PROOF_SENDS },
    // Only when the count left a proof red: the same session finds out why, on the work stream's build model (src/proof-why.mjs).
    { id: 'why', label: 'Finding why a proof is red', kind: 'agent', index: WHY_INDEX, when: 'proofs.red', session: 'read', maxTurns: 80, retries: 1 },
    { id: 'explain', label: 'Acting on why', kind: 'code', run: 'proofs.explain', onFail: 'why', maxRedo: PROOF_SENDS }] };

export const PAUSED = 'stream paused';
const PENDING = 'proofsched:pending:';
const pending = (db, outcome) => dueProofs(db).find(d => d.outcome === outcome) ?? null;

// The run that reads an outcome's pending check, kept on the check so an ended run is seen, with when it started (the next check's
// `started`, src/proof-schedule.mjs nextCheckOf): the same run keeps its time.
export function checkStarted(db, outcome, run, { quiet = false } = {}) {
  const d = pending(db, outcome);
  if (d) db.kvJson(PENDING + outcome, { at: d.at, lines: d.lines, run, started: d.run === run && d.started ? d.started : db.now(), ...(d.live ? { live: d.live } : {}), ...(d.extra ? { extra: d.extra } : {}), ...(d.wake ? { wake: d.wake } : {}), ...(d.named ? { named: d.named } : {}), ...(quiet ? { quiet } : {}), ...(d.manual ? { manual: true } : {}), ...(d.asked ? { asked: d.asked } : {}), ...(d.carry ? { carry: d.carry } : {}) });
}

// A paused work stream: each due proof gets the check-in "skipped: stream paused", and the check ends. Nothing starts.
export function skipCheck(db, d, why = PAUSED) {
  const lines = db.lines(d.outcome);
  db.tx(() => {
    for (const l of d.lines.map(n => lines.find(x => x.line === n)).filter(Boolean)) {
      db.addCheckIns(d.outcome, l.line, [{ skipped: why }]);
      holdEvent(db, d.outcome, l);
    }
    checkEnded(db, d.outcome);
  });
  keepWaits(db, d.outcome);
}

// The lines an open owner question on the outcome is about (its `watch` list): their proofs wait for his answer.
const asked = (db, outcome) => new Set(db.openQuestion(outcome)?.body?.watch ?? []);


// The due step: { outcome, proofs: [{ line, key?, text, source, readOn, target, method, items? }], held: [line], stronger }.
export function proofsDue(db, ticket) {
  const d = pending(db, ticket.id), all = db.lines(ticket.id), hold = asked(db, ticket.id);
  if (d?.live) return { outcome: ticket.id, live: true, proofs: liveDue(ticket, d.live), held: [], stronger: true }; // a build's last live check (src/live-check.mjs)
  const lines = (d?.lines ?? []).map(n => all.find(l => l.line === n)).filter(l => l?.proof);
  // `wake`: the first read after a merge under the line (src/proof-schedule.mjs wakeDue); code reads its "nothing yet" as pending.
  const proofs = lines.filter(l => !hold.has(l.line)).map(l => ({ line: l.line, ...(l.key ? { key: l.key } : {}), text: l.text, source: l.proof.source, readOn: l.proof.readOn, target: l.proof.target,
    ...(l.proof.items ? { items: l.proof.items } : {}), ...(d?.wake?.includes(l.line) ? { wake: true } : {}),
    method: lookMethod(db, ticket.id, l) ?? (staleMethod(l.method) ? null : l.method) ?? null }));
  return { outcome: ticket.id, proofs, held: lines.filter(l => hold.has(l.line)).map(l => l.line), stronger: proofs.some(p => p.source?.type === 'judged-text') };
}

// The check-ins of the session's answer, one for each due proof, by line; throws with the reason when the engine cannot read it.
// A value given as text is that number, a yes or no is 1 or 0, and a check-in with no `made` was made when it was read.
export function readCheckIns(answer, proofs, now) {
  const list = answer?.checkIns;
  if (!Array.isArray(list)) throw new Error('the answer has no "checkIns" list: give one check-in for each due proof');
  const out = new Map();
  for (const [i, x] of list.entries()) {
    const p = proofs.find(q => q.line === x?.line);
    if (!p) throw new Error(`check-in ${i + 1} names line ${JSON.stringify(x?.line)}, which is not a due proof: give "line", one of ${proofs.map(q => q.line).join(', ')}`);
    if (out.has(p.line)) throw new Error(`line ${p.line} has two check-ins: give one for each proof`);
    const method = typeof x.method === 'string' && x.method.trim() ? x.method.trim().slice(0, 2000) : null;
    if (x.unread === true) { out.set(p.line, { unread: true, reason: typeof x.reason === 'string' ? x.reason.slice(0, 500) : null, made: now, method, ...(x.notYet === true ? { notYet: true, ...(x.watches != null ? { watches: x.watches } : {}) } : {}), ...(x.noEvent === true ? { noEvent: true } : {}) }); continue; }
    const raw = typeof x.value === 'boolean' ? Number(x.value) : typeof x.value === 'string' && x.value.trim() !== '' ? Number(x.value) : x.value;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error(`the check-in of line ${p.line} has no number "value": give the value, or {"unread":true,"reason":"<why>"}`);
    const made = x.made == null ? now : typeof x.made === 'number' ? x.made : Date.parse(x.made);
    if (!Number.isFinite(made)) throw new Error(`the check-in of line ${p.line} has a "made" that is not a time`);
    // What the reader saw, in its own words: kept with the check-in and on the line it meets, so a yes can be checked later.
    const saw = typeof x.saw === 'string' && x.saw.trim() ? x.saw.trim().replace(/\s+/g, ' ').slice(0, 500) : null;
    out.set(p.line, { value: raw, made: Math.min(made, now), method, ...(saw ? { saw } : {}), ...(x.notYet === true && raw !== 1 ? { notYet: true, ...(x.watches != null ? { watches: x.watches } : {}) } : {}), ...(x.noEvent === true && raw !== 1 ? { noEvent: true } : {}) });
  }
  const missed = proofs.filter(p => !out.has(p.line)).map(p => p.line);
  if (missed.length) throw new Error(`no check-in for line${missed.length > 1 ? 's' : ''} ${missed.join(', ')}: give one for each due proof`);
  return out;
}

// Whether code reads a due proof: every typed source, on whatever machine can read it. Only a judged-text proof
// is left to the agent read step. A source code cannot read at that moment gets an unread check-in with the reason, never an agent read.
export const byCode = p => p.source?.type !== undefined && p.source.type !== 'judged-text';
const context = (run, extra = {}) => defaultContext({ machine: ENGINE_MACHINE, ...(run ? { shell: run } : {}), ...extra });
// The check-in of one proof by code, with the checkout sync a command source needs first (src/repo-sync.mjs).
export async function codeRead(p, { run, sync, ctx }) {
  const fault = {}, stale = p.source.type === 'command' ? await sync(p.source.command, { fault }) : null;
  return stale ? { unread: true, ...(fault.code ? { code: fault.code } : {}), reason: stale } : readByCode(p, context(run, ctx));
}

// The due step: proofsDue, then each typed proof is read here by code (byCode). Each is moved from `proofs` (what the read step gets)
// to `coded` with its check-in: a value, or an unread one with the reason. Only judged-text stays for the read step.
export async function readDue(db, ticket, { run, sync = syncCheckouts, ctx, codeOnly = false, repoInfo } = {}) {
  // The board reader of a line's own proof (src/line-proof.mjs) reads this store; a reader the caller gives wins.
  ctx = { boardQuery: q => readLineWork(db, q), ...ctx };
  const due = proofsDue(db, ticket), coded = [], rest = [], skipped = [], prints = {}, d0 = pending(db, ticket.id), manual = d0?.manual === true;
  // A read after a merge under the line or for a named time is always made: an unchanged fingerprint must not skip it.
  const owed = n => !!(d0?.wake?.includes(n) || d0?.named?.includes(n));
  const lines = db.lines(ticket.id);
  for (const p of due.proofs) {
    if (!byCode(p)) {
      if (codeOnly) { rest.push(p); continue; } // the check at once (readCodeNow) leaves a judged proof to the agent
      // A judged proof is read by an agent only when the fingerprint of its evidence changed (src/proof-print.mjs); a skipped read stores nothing.
      const l = lines.find(x => x.line === p.line), print = await fingerprint(p.source, { ...context(run, ctx), onEngine: p.readOn === ENGINE_MACHINE });
      if (print) prints[p.line] = print;
      const d = !manual && l && !owed(p.line) ? decideRead(db, ticket.id, l, print) : { read: true };
      if (!d.read) {
        // A proof read at most once a day says so on its line, with the next read (it is the line's last look, not a check-in).
        if (d.next) noteLook(db, ticket.id, l, { at: db.now(), result: `not read now: ${d.why}; the next read is ${clock(d.next, { day: true, now: db.now() })}`, refusals: [], next: d.next });
        skipped.push(p.line); continue;
      }
      rest.push(p); continue;
    }
    const c = await codeRead(p, { run, sync, ctx }), stays = c.code === BOARD_CAUSE ? stayReason(db, ticket.id, lines.find(x => x.line === p.line), p) : null;
    // A line whose record says why it stays without a selector says so on the line and waits for the conversion.
    if (stays) c.reason = `the line stays without a selector (${stays}); it waits for the conversion`;
    coded.push({ ...p, checkIn: { ...c, made: db.now() } });
  }
  // The agent that reads the rest is also asked what the lines wait on, when that is due (src/waiting.mjs askWaits); a manual check and a live one are not.
  const waits = manual || due.live ? null : askWaits(db, ticket, { repoInfo });
  return { ...due, proofs: rest, coded, skipped, prints, stronger: rest.some(p => p.source?.type === 'judged-text'), ...(waits ? { waits } : {}) };
}

const sent = (db, ticket, run) => db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:`)).length;

// The count step. Returns { checked, met, red }: red lists the proofs the count left red, for the why step (src/proof-why.mjs).
export async function countProofs(db, run, ticket, outputs, adapters = {}, rules = {}) {
  const due = outputs.due ?? proofsDue(db, ticket), now = db.now(), id = ticket.id, coded = due.coded ?? [];
  // A check the owner asked for (checkNow) stores manual check-ins: shown, never counted, no line closes and nothing is filed. Each is
  // made when it was read, never at the time of the evidence it read, so the fresh reading is its line's newest check-in.
  const { quiet, extra = [], wake = [], named = [], manual = false, live = null, asked: askedBy = null, carry = [] } = pending(db, id) ?? {};
  let got, refused = null;
  try { got = due.proofs.length ? readCheckIns(outputs.read, due.proofs, now) : new Map(); }
  catch (e) {
    if (sent(db, id, run) < PROOF_SENDS) throw Object.assign(e, { reask: `The engine cannot read your answer: ${e.message}. Change nothing. Send the whole RESULT line again, with "checkIns" holding one check-in for each due proof.` });
    refused = e.message;
    got = new Map(due.proofs.map(p => [p.line, { unread: true, reason: `the engine could not read the answer: ${e.message}`, made: now }]));
  }
  if (live) { liveRead(db, id, live, got); return { checked: [...got.keys()], met: [], red: [] }; }
  for (const p of coded) got.set(p.line, p.checkIn);
  // A manual check of a line an open question came to watch after the ask reads nothing: its card says why.
  if (manual) for (const n of due.held ?? []) got.set(n, { unread: true, reason: HELD, made: now });
  const lines = db.lines(id), met = [], older = new Set(), began = db.run(run)?.started;
  db.tx(() => {
    for (const [n, c] of got) {
      const l = lines.find(x => x.line === n);
      if (!l?.proof) continue;
      const read = c.unread !== true, { method, ...checkIn } = c;
      // The source (a judged proof's question) changed while the run read: the check-in answered the old one. It is kept with the
      // source it read, before the count restarted, so it never counts; its method is not kept for the new source.
      const p = [...due.proofs, ...coded].find(q => q.line === n), asked = p?.source ? sourceText({ source: p.source, readOn: p.readOn ?? l.proof.readOn }) : sourceText(l.proof);
      const old = asked !== sourceText(l.proof) && restartOf(l) != null;
      if (old) older.add(n);
      // A line locked while the run read (src/proof-typed.mjs locksReads: a judged-text proof on a clock faster than a day, and a build
      // ticket filed under its line) takes no check-in. Every other proof takes its check-in whatever tickets are open.
      if (lockOn(db, id, l).locked && l.state !== 'met') { if (manual) db.addCheckIns(id, n, [{ unread: true, reason: LOCKED, manual }]); }
      else db.addCheckIns(id, n, [{ ...checkIn, began, source: asked, ...(old ? { made: Math.min(checkIn.made, restartOf(l)) } : {}), ...(manual ? { manual, made: now } : {}), ...(askedBy === 'owner' ? { by: 'owner' } : {}) }]);
      if (!manual) noteLook(db, id, l, { at: now, run, result: read ? `read ${c.value}` : `the source could not be read: ${c.reason ?? 'no reason given'}`, refusals: refused ? [refused] : [], ...(refused ? { error: refused } : {}) }, read && !old ? method : null);
    }
  });
  // What each judged read gave is kept: its evidence fingerprint, or its failure for the back-off (src/proof-print.mjs). A manual check changes neither.
  if (!manual) for (const p of due.proofs) { const l = lines.find(x => x.line === p.line), c = got.get(p.line); if (l && c) noteRead(db, id, l, { print: due.prints?.[p.line] ?? null, ok: c.unread !== true }); }
  await proveLines(db, id);
  if (!manual) {
    // A typed proof code could not read twice for one cause files one fix naming the cause and the machine; a command that read
    // clears the causes of the machine and its checkouts for every line held by them (src/proof-unread.mjs).
    let machineRead = false; // one walk of the proof lines for the whole read, not one for each line and each code
    for (const p of coded) {
      const l = lines.find(x => x.line === p.line);
      // An unread source files no fix while a build ticket is open: the source may not exist yet. Nor does a wake read that found the
      // data not landed yet (notLanded): right after a pull request merged, its field was absent, and that read alone must file nothing.
      if (!l?.proof || l.state === 'met' || older.has(p.line) || lockOn(db, id, l).open || p.checkIn.notLanded) continue;
      if (p.checkIn.unread !== true) { if (p.source.type === 'command') machineRead = true; continue; }
      await fileUnreadFix(db, adapters, id, l, run, p.readOn ?? l.proof.readOn, rules.filing?.alarms);
    }
    if (machineRead) clearUnread(db, MACHINE_CODES);
  }
  if (!manual) {
    met.push(...closeMet(db, id, run, { lines: [...got.keys()], saw: n => got.get(n)?.saw }));
    if (met.length) await tickMet(db, db.ticket(id), adapters);
    checkCounted(db, id);
  }
  checkEnded(db, id);
  settlePresses(db, id);
  // What the outcome's lines wait on is written on every check: the agent's answer when this run asked for it, then code's rows (src/waiting.mjs).
  if (run && due.waits) saveModel(db, ticket, outputs.read, due.waits, { repoInfo: rules.repoInfo });
  keepWaits(db, id, { repoInfo: rules.repoInfo });
  // An extra reading files nothing, but a wake read does: it is the read the merge asked for, so a real red after a merge reaches why.
  // So does a read for a named time (src/proof-schedule.mjs namedDue): a not-yet wake or an until date that passed.
  return { checked: [...got.keys()], met, ...(rules.repos?.length ? { repos: rules.repos } : {}), red: quiet || manual ? [] : [...carry, ...redOf(db, id, new Map([...got].filter(([n]) => !older.has(n) && (!extra.includes(n) || wake.includes(n) || named.includes(n)))))] };
}

// A manual check whose run ended with no reading for a line (the run failed or was cancelled): each such line gets one unread manual
// check-in with the reason, so its card shows why, and the check ends. Only a check-in stored since the check was taken is a reading.
export function manualEnded(db, d) {
  const lines = db.lines(d.outcome), run = d.run ? db.run(d.run) : null;
  const error = d.run ? db.runSteps(d.run).filter(s => s.state === 'failed').at(-1)?.output?.error : null;
  const reason = `the manual check run ${run?.state ?? 'ended'}${error ? `: ${String(error).slice(0, 400)}` : ' before it read the proof'}`;
  db.tx(() => {
    for (const l of d.lines.map(n => lines.find(x => x.line === n)).filter(x => x?.proof))
      if (!db.checkIns(d.outcome, l.line, { manual: true }).some(c => c.got >= d.at)) db.addCheckIns(d.outcome, l.line, [{ unread: true, reason, manual: true }]);
    checkEnded(db, d.outcome);
  });
  settlePresses(db, d.outcome);
}

// A counted check made by code (checkNow with count): the reading is stored as a scheduled one is, with who asked, and the line is judged
// at once: a good reading can meet the target, a bad one resets a held count. It moves no schedule and files nothing.
async function counted(db, outcome, l, got, adapters) {
  db.addCheckIns(outcome, l.line, [{ ...got, made: db.now(), by: 'owner' }]);
  await proveLines(db, outcome);
  const met = closeMet(db, outcome, null, { lines: [l.line] });
  if (met.length) await tickMet(db, db.ticket(outcome), adapters);
}

const LOCKED = 'the line was locked while it was being read';
const HELD = 'an open question watches this line: its proof waits for the answer';
const askedToCount = (db, outcome, line) => askedCounted(db, outcome).includes(line);
const reading = new WeakMap(); // the store → the lines (outcome and line) whose code read runs now

// The owner's check of one proof now (POST /api/tickets/:id/lines/:line/check, owner 2026-12-22). Only an unmet, unlocked proof of an
// open outcome is checked (409 else). A line the outcome's pending check holds is read by that check, and counts as usual: { read:
// 'queued' }, and nothing is read or queued here. Code reads any other line when it can (byCode): its manual check-in is stored at
// once, { read: 'code' }; a second code read of the same line while one runs is refused (409 busy). Else the line is queued
// (src/proof-schedule.mjs askCheck) and the next tick starts the proof check run for it, in a paused or full work stream too: { read:
// 'queued' }. While the engine starts nothing (`paused`: the owner's pause, the capacity wait or the guard, with its reason) that
// read is refused (409). A line an open owner question watches waits for his answer (409 held). A manual check-in never counts for
// or against the target (src/db.mjs checkIns), moves no schedule and files nothing.
export function checkPlan(db, outcome, l, { paused = false, count = false } = {}) {
  const t = db.ticket(outcome), no = (code, text) => { throw httpError(409, text, { code }); };
  if (!t || t.intent !== 'open' || t.stage === 'done') no('closed', 'the outcome is closed');
  if (!l.proof) no('no_proof', `line ${l.line} has no proof`);
  if (l.state === 'met' || (l.mark?.state === 'met' && !l.mark.lock)) no('met', `the proof of line ${l.line} is met`);
  const lock = lockOn(db, outcome, l);
  if (lock.locked) no('locked', `the proof of line ${l.line} waits for ${lock.waitsFor} build ticket${lock.waitsFor > 1 ? 's' : ''} under it`);
  if (asked(db, outcome).has(l.line)) no('held', `an open question watches line ${l.line}: its proof waits for the answer`);
  // A line the scheduled check holds and code reads is read now by the press and stored as the scheduled read (readCodeNow): the scheduled
  // check does not read it again. One an agent reads, or one whose check has an agent run, is read by that check.
  const hold = pending(db, outcome);
  if (hold?.lines?.includes(l.line)) return byCode({ source: l.proof.source }) && !hold.run && !hold.live ? { read: 'code', scheduled: true } : { read: 'queued', scheduled: true };
  if (count && askedToCount(db, outcome, l.line)) no('busy', `the proof of line ${l.line} is already asked to be read and counted`);
  if (byCode({ source: l.proof.source })) return { read: 'code' };
  return paused ? { read: 'queued', paused } : { read: 'queued' };
}

// `onRead(got)` is told the reading a code read stored. The route (src/api.mjs) saves the press, answers 202 and calls this in the
// background (src/check-presses.mjs runPress).
export async function checkNow(db, outcome, l, { run, paused = false, sync = syncCheckouts, ctx, count = false, adapters = {}, rules = {}, onRead } = {}) {
  const plan = checkPlan(db, outcome, l, { paused, count }), no = (code, text) => { throw httpError(409, text, { code }); };
  if (plan.scheduled && plan.read === 'code') {
    // The press reads the due proof at once and stores it as the scheduled read, counted as that read is.
    const seen = db.checkIns(outcome, l.line).length;
    const d = dueProofs(db).find(x => x.outcome === outcome);
    if (!d || !(await readCodeNow(db, d, { sync, adapters, rules, ctx })) ) no('busy', `the scheduled read of line ${l.line} runs now`);
    const got = db.checkIns(outcome, l.line).slice(seen).at(-1);
    if (!got) no('busy', `the scheduled read of line ${l.line} stored no reading`);
    onRead?.(got);
    return { read: 'code' };
  }
  if (plan.scheduled) return { read: 'queued' };
  if (plan.paused) no('engine_paused', `the engine is paused: ${plan.paused}`);
  const p = { source: l.proof.source, readOn: l.proof.readOn, target: l.proof.target, items: l.proof.items };
  const busy = reading.get(db) ?? reading.set(db, new Set()).get(db), key = `${outcome}\n${l.line}`;
  if (plan.read === 'code') {
    if (busy.has(key)) no('busy', `the proof of line ${l.line} is being read now`);
    busy.add(key);
    try {
      const got = await codeRead({ ...p, source: l.proof.source }, { run, sync, ctx });
      if (!count) db.addCheckIns(outcome, l.line, [{ ...got, made: db.now(), manual: true }]);
      else await counted(db, outcome, l, got, adapters);
      onRead?.(got);
      return { read: 'code' };
    } finally { busy.delete(key); }
  }
  askCheck(db, outcome, l.line, { count });
  db.wake();
  return { read: 'queued' };
}

// The background read of a press (src/check-presses.mjs): the same read as checkNow, ending the press with its reading or its reason.
export function readPress(db, press, { limit, ...opts } = {}) {
  const l = db.lines(press.outcome).find(x => x.line === press.line);
  return runPress(db, press.id, async () => {
    if (!l) throw new Error(`${press.outcome} has no line ${press.line} now`);
    let got;
    await checkNow(db, press.outcome, l, { ...opts, count: press.count, onRead: g => { got = g; } });
    return got;
  }, limit ? { limit } : {});
}

// The context the readers of a proof get from the engine's adapters (the repositories it knows, and any test reader).
export const readContext = adapters => ({ slug: n => adapters.repoInfo?.[n]?.github, checkouts: Object.values(adapters.repoInfo ?? {}).map(r => r?.path).filter(Boolean), ...adapters.proofRead });

// Whether a due check has a proof that code reads (a line an open owner question watches is left out): such a check is read at once.
export function hasCode(db, d) {
  if (d.live) return false;
  const hold = asked(db, d.outcome), lines = db.lines(d.outcome);
  return d.lines.some(n => { const l = lines.find(x => x.line === n); return l?.proof && !hold.has(l.line) && byCode({ source: l.proof.source }); });
}

// A due check read with no slot: code reads every proof it can at once, by the reader checkNow uses, and counts the reading as a
// scheduled check does. A proof only an agent reads stays pending for a run that waits for a slot, and so does the why step of a
// proof that is red (`carry`): the value read is stored and shown before it. Returns true when it read.
const readingDue = new WeakMap(); // the store -> the outcomes whose due check code reads now (the tick, or a press)
export async function readCodeNow(db, d, { sync = syncCheckouts, adapters = {}, rules = {}, quiet = false, ctx } = {}) {
  const ticket = db.ticket(d.outcome), busy = readingDue.get(db) ?? readingDue.set(db, new Set()).get(db);
  if (!ticket || ticket.intent !== 'open' || !hasCode(db, d) || busy.has(d.outcome)) return false;
  busy.add(d.outcome);
  try { return await readCoded(db, d, ticket, { sync, adapters, rules, quiet, ctx }); } finally { busy.delete(d.outcome); }
}
async function readCoded(db, d, ticket, { sync, adapters, rules, quiet, ctx }) {
  const lines = db.lines(d.outcome), all = proofsDue(db, ticket).proofs.map(p => p.line);
  const coded = all.filter(n => byCode({ source: lines.find(l => l.line === n).proof.source })), rest = all.filter(n => !coded.includes(n));
  narrowCheck(db, d, coded, { ...(quiet ? { quiet } : {}) });
  try {
    const due = await readDue(db, ticket, { sync, ctx: ctx ?? readContext(adapters), codeOnly: true, repoInfo: rules.repoInfo });
    const got = await countProofs(db, null, ticket, { due: { ...due, proofs: [] } }, adapters, rules);
    // The rest stays pending for a run; so does a check whose waits the agent is asked for (no proof is left to read then).
    if (rest.length || got.red.length || due.waits) narrowCheck(db, d, rest, { ...(got.red.length ? { carry: got.red } : {}) });
  } catch (e) {
    checkFailed(db, d);
    throw e;
  }
  return true;
}
