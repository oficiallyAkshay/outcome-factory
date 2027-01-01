// The why step of the proof check: it runs only when the count leaves a proof red (its
// check-in of this run a miss after the target held, a miss whose trigger cannot come again, a Clock proof that missed
// NEVER_MET check-ins in a row with no fix open, or unread), in the same session as the read step, on the work stream's build model. The session finds out why
// and picks exactly one of four for each red proof; this file acts on the pick. The session investigates and files; it never writes
// a fix itself: a fix goes through a build ticket, with a pull request and CI.
//   - not-yet: the value still moves toward the target. Nothing is filed. The pick names its wake, `wait` { for, minutes }: the proof is
//     due once when that time comes, whatever its trigger (src/proof-schedule.mjs namedDue), and until then the same value starts no
//     new session. An answer with no wait goes back once; then the wake is UNREADABLE_WAIT.
//   - work: work is missing or broke. One build ticket is filed under the line (src/fixes.mjs, kind `proof`). It locks the proof
//     (src/proof-look.mjs lockOn) until it is done; then the proof is checked again at once (src/proof-look.mjs recheckOn).
//   - unread: the source is down or out of reach. The check-in is unread with the reason, and the next trigger tries again. A ticket
//     is filed only when the same reason repeats for as many reads as any unread proof (src/proof-unread.mjs runDue).
//   - wrong: a bad source or target. The session gives the corrected typed proof, saved through the edit route's one writer
//     (src/proof-write.mjs writeProofs, by `proof-check`). A tighter target saves; a looser one is one question to the owner, and his
//     "Loosen it" saves it (settleLoosens).
// At most one open ticket filed by a proof exists under a line at a time: a pick of work or a repeated unread while one is open files
// nothing more, and neither does a work pick whose title repeats an open build ticket under the line.
// One miss files one fix: a work pick is compared with every open build ticket of the whole outcome (src/fixes.mjs coveredBy). One
// that already covers the cause (the session names it in `covered`, or its title is a near-copy) takes the line, and nothing new is
// filed: two lines that miss for one cause wait for one ticket.
// A line with an open build ticket under it wakes no agent for a bad reading alone: the work is on its way. It is red
// once for each build ticket that lands and still leaves a miss (`missed after fix`), and once when a proof that had held breaks. The
// session gets each open ticket under the line (id, title, stage, text) and the fixes done, and a work pick there names every open ticket it
// read (`read`) and what none of them covers (`gap`); the engine then files that gap once, also while an earlier fix of the line is open.
// A red proof after a merge names the merge: each red entry carries `merged`, the last build ticket under the line whose pull request
// merged before the red read (lastMerged), and a `proof` fix filed for it says so. A ticket closes when its work merges, so
// the read after the merge is the first that can see what the change did: the session and the fix both start from that ticket.
import { writeFix, fixEnded, coveredBy, linkLine, openIn } from './fixes.mjs';
import { writeProofs, proofsFaults } from './proof-write.mjs';
import { proveLines } from './proof-watch.mjs';
import { meets, valueOf, restartOf, sourceText, withEngine, redWhileOpen, fixesDone, lockOf } from './proof-typed.mjs';
import { raise } from './questions.mjs';
import { recheckOn, ticketsUnder, ownFixes } from './proof-look.mjs';
import { fileUnreadFix, UNREAD_FIX_AFTER, takeReview, noteFix } from './proof-unread.mjs';
import { stalled } from './proof-panel.mjs';
import { spent, triggerOf, nextClock, MAX_GAP, NOTYET } from './proof-schedule.mjs';

export const WHY_INDEX = 'index/proof-why.md';
export const PICKS = ['not-yet', 'work', 'unread', 'wrong'];
export const LOOSEN = 'Loosen it', KEEP = 'Keep it';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
const LOOSE = 'proofwhy:loosen:', FIXED = 'proofwhy:fixed:';
// A Clock proof that misses this many check-ins in a row with no fix open is red, whether or not it met its target before: it would else
// wait for ever.
export const NEVER_MET = 3;
// A not-yet verdict sleeps a week at most; one with no wait the engine can read wakes in an hour.
export const WAIT_MAX = 7 * 24 * 60, UNREADABLE_WAIT = 60;
const BROKE = 'proofwhy:broke:', KEEPS_MISSING = new Set(['never met', 'still missed']);
// The states whose same value the last not-yet verdict already read: they start no new session until its wake.
const SLEEPS = new Set([...KEEPS_MISSING, 'missed']);
// The characters of ticket text that go to the why step, over all its open tickets, so its output stays under the policy's outputCap (src/policy.mjs).
export const TEXT_BUDGET = 24000, TEXT_EACH = 2000;

// The open ticket a proof filed under line `l` of `outcome`, or null.
export function openProofTicket(db, outcome, l) {
  const at = `${lid(outcome, l)}:`;
  for (const e of db.entries(outcome, 'made')) {
    if (!e.key.startsWith(`proofwhy:${at}`)) continue;
    const id = e.body?.id;
    if (id && db.ticket(id) && !fixEnded(db, id)) return id;
  }
  return null;
}

// The red proofs a count left, for the why step: each with its state, the reason, its source and proof, and its last check-ins.
// got: the check-ins of this run, by line. A proof is red when this run's check-in could not be read, or
// when it misses the target after the one before it met (a window that held broke), or when it misses and its trigger cannot come
// again (a "proof met" that already happened: nothing would check it again), or when it is a Clock proof that missed NEVER_MET
// check-ins in a row (`never met`, or `still missed` when it met once before), or an Event proof that never met and whose value has not moved for 14 days (unless a ticket a proof filed under the line is still open). A met line and a locked one are
// never red.
export function redOf(db, outcome, got) {
  const out = [];
  for (const l of db.lines(outcome)) {
    const c = got.get(l.line);
    if (!c || !l.proof || l.state === 'met' || l.mark?.state === 'met') continue; // a met line, also one waiting at the close gate
    if (l.mark?.lock || l.mark?.state === 'locked') { const r = redWhileOpen(l.proof) && afterFix(db, outcome, l, c); if (r) out.push(r); continue; }
    const from = restartOf(l), ins = db.checkIns(outcome, l.line);
    const values = ins.filter(x => (from == null || x.made > from) && x.unread !== true && x.value != null), hit = x => meets(l.proof.target, valueOf(l.proof.target, x.value));
    const clock = triggerOf(l)?.clock, every = clock ? nextClock({ ...clock, at: null }, 0) : 0;
    // A clock proof is compared over its own interval, so the extra readings between (MAX_GAP) neither hide a break nor make one.
    const before = every > MAX_GAP ? values.filter(x => x.made <= values.at(-1)?.made - every * 0.9).at(-1) : values.at(-2);
    const broke = c.unread !== true && values.length > 1 && !hit(values.at(-1)) && !!before && hit(before);
    const missed = c.unread !== true && c.value != null && !hit(c) && (spent(db, outcome, l) || fixedAndRed(db, outcome, l));
    // The misses since the last reading that met. Extra readings do not bring this forward: they must span the intervals the proof names.
    const run = values.slice(values.findLastIndex(hit) + 1);
    const still = c.unread !== true && c.value != null && !!clock && run.length >= NEVER_MET && run.at(-1).made - run[0].made >= (NEVER_MET - 1) * every * 0.9
      && !openProofTicket(db, outcome, l);
    // A reading that met ends the last not-yet verdict: the same miss later is a new one.
    if (c.unread !== true && c.value != null && hit(c)) db.kvDelete(NOTYET + lid(outcome, l));
    // An event proof gets no clock's word: it is stuck when it never met and has read one same value for STALLED_DAYS. "Proof met" comes once, so `missed` names that one.
    const stuck = c.unread !== true && c.value != null && !!triggerOf(l)?.event && triggerOf(l).event !== 'proof-met' && values.length >= NEVER_MET
      && !values.some(hit) && !!stalled(values, 'target', db.now()) && !openProofTicket(db, outcome, l);
    // A typed source code could not read is stored unread with its reason and starts no agent: only a judged-text answer goes to why.
    // Except a line whose earlier fix ended while the source still fails (src/proof-unread.mjs): it goes once, with the earlier fixes.
    const earlier = c.unread === true && l.proof.source?.type !== 'judged-text' ? takeReview(db, outcome, l) : null;
    const codeUnread = c.unread === true && l.proof.source?.type !== 'judged-text' && !earlier;
    const state = codeUnread ? null : c.unread === true ? 'unread' : broke ? 'broke' : missed ? 'missed' : still && values.some(hit) ? 'still missed' : still || stuck ? 'never met' : null;
    const open = openUnder(db, outcome, l);
    if (open.length && state !== 'unread') {
      const r = afterFix(db, outcome, l, c);
      if (r) { out.push(r); continue; }
      if (state !== 'broke' || !freshBreak(db, outcome, l, before)) continue;
    }
    if (!state) continue;
    // A proof that keeps missing with the value its last not-yet verdict read has nothing new for a paid session, until
    // what that verdict waits for is due: from then on the same value is new evidence.
    if (SLEEPS.has(state) && asleep(db.kvJson(NOTYET + lid(outcome, l)), c, db.now())) continue;
    out.push({ line: l.line, ...(l.key ? { key: l.key } : {}), text: l.text, state,
      ...(earlier && { earlier: earlier.fixes, cause: earlier.cause }),
      reason: state === 'unread' ? `${c.reason ?? 'the source could not be read'}${earlier ? `; ${earlier.fixes.map(x => x.id).join(', ')} finished and the source still cannot be read for the same cause: say whether the proof is wrong (pick wrong, with the corrected proof) or work is missing (pick work, one ticket that names each earlier fix and what it missed)` : ''}` : state === 'broke' ? `the check-in gave ${values.at(-1).value} after an earlier one met the target`
        : state === 'missed' ? (spent(db, outcome, l) ? `the check-in gave ${c.value}, which misses the target, and its trigger ("proof met" of ${l.proof.trigger.line}) cannot come again`
          : `the check-in gave ${c.value}, which misses the target, and every fix ticket under the line is done, so nothing will wake this event proof again`)
        : `the last ${NEVER_MET} check-ins gave ${values.slice(-NEVER_MET).map(x => x.value).join(', ')}, and ${state === 'still missed' ? 'none met the target, though an earlier one did' : 'no check-in has met the target'}`,
      source: sourceText(l.proof), proof: l.proof, open, fixesDone: fixesDone(ticketsUnder(db, outcome, l.line), l.line).map(t => t.id), ...mergedOf(db, outcome, l, c),
      checkIns: ins.slice(-6).map(x => ({ ...(x.unread ? { unread: true, reason: x.reason ?? null } : { value: x.value }), made: new Date(x.made).toISOString() })) });
  }
  // The open build tickets of the whole outcome go with each red proof: a fix one of them covers is never filed again under this line.
  const all = out.length ? openIn(db, outcome).map(({ id, title, lines }) => ({ id, title, lines })) : [];
  // The ticket text of every red line shares one budget.
  const n = out.reduce((a, r) => a + r.open.length, 0), each = n ? Math.min(TEXT_EACH, Math.floor(TEXT_BUDGET / n)) : 0;
  return out.map(r => ({ ...r, open: r.open.map(t => ({ ...t, text: t.text.slice(0, each) })), outcomeOpen: all }));
}

const asleep = (kept, c, now) => !!kept?.until && JSON.stringify(kept.value) === JSON.stringify(c.value) && (c.made ?? now) < kept.until;

// A proof that had held and now misses goes to the why step once for each reading that held: the next wake finds the same one.
function freshBreak(db, outcome, l, before) {
  const k = BROKE + lid(outcome, l), at = String(before.made);
  if (db.kv(k) === at) return false;
  db.kv(k, at);
  return true;
}

// An event proof whose check-in misses while every build ticket under its line is done: no fix is open, and the event that
// woke the proof has come, so the line would wait for an event that may never come. It goes to the why step once.
export function fixedAndRed(db, outcome, l) {
  if (!triggerOf(l)?.event || triggerOf(l).event === 'proof-met') return false;
  const under = ticketsUnder(db, outcome, l.line);
  return fixesDone(under, l.line).length > 0 && !lockOf(under, l.line).locked;
}

// The last build ticket under line `l` whose pull request merged at or before `before`: { ticket, number, repo, at }, or null. Only a
// stored GitHub merge counts (its event holds the number and repository), so the fix never names a number the engine did not read.
export function lastMerged(db, outcome, l, before = db.now()) {
  const done = fixesDone(ticketsUnder(db, outcome, l.line), l.line).map(t => t.id);
  if (!done.length) return null;
  let last = null;
  for (const e of db.eventsOf(done)) {
    const n = Number(e.payload?.number);
    if (e.type !== 'pr.merged' || !done.includes(e.ticket) || !Number.isInteger(n) || n <= 0 || e.at > before) continue;
    if (!last || e.at >= last.at) last = { ticket: e.ticket, number: n, repo: typeof e.payload?.repo === 'string' ? e.payload.repo : null, at: e.at };
  }
  return last;
}
const mergedOf = (db, outcome, l, c) => { const m = lastMerged(db, outcome, l, c?.made ?? db.now()); return m ? { merged: { ...m, at: new Date(m.at).toISOString() } } : {}; };

// The open build tickets under line `l`, as { id, title, stage, text }: the work a new fix must not repeat.
const openUnder = (db, outcome, l) => ticketsUnder(db, outcome, l.line).filter(t => lockOf([t], l.line).locked).map(t => ({ id: t.id, title: t.title ?? '', stage: t.stage ?? null, text: String(t.body ?? '') }));

// A line with open tickets whose proof is read through them (redWhileOpen) whose check-in `c` misses its target after a fix under the line merged that no why
// has seen yet: its red entry, or null. Each merged fix makes the line red once; the open tickets under the line go with it.
function afterFix(db, outcome, l, c) {
  if (c.unread === true || c.value == null || meets(l.proof.target, valueOf(l.proof.target, c.value))) return null;
  const k = FIXED + lid(outcome, l), seen = (db.kvJson(k) ?? []), done = fixesDone(ticketsUnder(db, outcome, l.line), l.line).map(t => t.id);
  const fresh = done.filter(id => !seen.includes(id));
  if (!fresh.length) return null;
  db.kvJson(k, done);
  const open = openUnder(db, outcome, l);
  return { line: l.line, ...(l.key ? { key: l.key } : {}), text: l.text, state: 'missed after fix',
    reason: `the check-in gave ${c.value}, which misses the target, after ${fresh.join(', ')} merged under the line; ${open.length} build ticket${open.length === 1 ? '' : 's'} under it ${open.length === 1 ? 'is' : 'are'} still open`,
    source: sourceText(l.proof), proof: l.proof, fixed: fresh, open, fixesDone: done, ...mergedOf(db, outcome, l, c),
    checkIns: db.checkIns(outcome, l.line).slice(-6).map(x => ({ ...(x.unread ? { unread: true, reason: x.reason ?? null } : { value: x.value }), made: new Date(x.made).toISOString() })) };
}

// The picks of the session's answer, one for each red proof, by line; throws with the reason when the engine cannot read it.
// needWait false: a not-yet pick with no wait takes the fallback wake instead of an error.
export function readWhy(answer, red, { machines, repos = null, needWait = true } = {}) {
  const list = answer?.why;
  if (!Array.isArray(list)) throw new Error('the answer has no "why" list: give one pick for each red proof');
  const out = new Map();
  for (const [i, x] of list.entries()) {
    const r = red.find(q => q.line === x?.line);
    if (!r) throw new Error(`pick ${i + 1} names line ${JSON.stringify(x?.line)}, which is not a red proof: give "line", one of ${red.map(q => q.line).join(', ')}`);
    if (out.has(r.line)) throw new Error(`line ${r.line} has two picks: give one for each red proof`);
    if (!PICKS.includes(x.pick)) throw new Error(`line ${r.line} has "pick" ${JSON.stringify(x.pick)}: give one of ${PICKS.join(', ')}`);
    const reason = typeof x.reason === 'string' ? x.reason.trim().slice(0, 1000) : '';
    if (!reason) throw new Error(`line ${r.line} has no "reason": say what you found`);
    const pick = { pick: x.pick, reason };
    // wait: what a not-yet verdict waits for, and in how many minutes it is due. Every not-yet pick names it.
    if (x.pick === 'not-yet') {
      const what = typeof x.wait?.for === 'string' ? x.wait.for.trim().slice(0, 200) : '', minutes = x.wait?.minutes;
      if (what && Number.isInteger(minutes) && minutes >= 1 && minutes <= WAIT_MAX) pick.wait = { for: what, minutes };
      else if (needWait) throw Object.assign(new Error(`line ${r.line} picks not-yet with no "wait": give {"for":"<what it waits for>","minutes":<1 to ${WAIT_MAX}, until that is due>}`), { noWait: true });
      else pick.wait = FALLBACK_WAIT;
    }
    if (x.pick === 'work') {
      const title = typeof x.ticket?.title === 'string' ? x.ticket.title.trim() : '', body = typeof x.ticket?.body === 'string' ? x.ticket.body.trim() : '';
      if (!title || !body) throw new Error(`line ${r.line} picks work with no "ticket": give {"title","body"}, the body with what is missing or broke and a "Done when" list`);
      pick.ticket = { title: title.slice(0, 200), body: body.slice(0, 8000) };
      // repo: the one repository whose files change, from the board's list. With a list, a missing or unknown one goes back to the session.
      const repo = typeof x.ticket?.repo === 'string' ? x.ticket.repo.trim() : '';
      if (repos?.length && !repos.includes(repo)) throw new Error(`line ${r.line} picks work with ${repo ? `"repo" ${JSON.stringify(repo)}, which is not a known repository` : 'no "repo" in its ticket'}: give "repo", one of ${repos.join(', ')}, the one whose files change`);
      if (repos?.includes(repo)) pick.ticket.repo = repo;
      // covered: the open ticket of the outcome that already covers the cause (its id), or the line of another work pick of this
      // answer whose ticket does.
      // A line with open build tickets: the pick names each one it read and what none of them covers, or it is no work pick.
      if (r.open?.length) {
        const read = (Array.isArray(x.read) ? x.read : []).map(v => String(v).trim().toUpperCase()), gap = typeof x.gap === 'string' ? x.gap.trim() : '';
        const unread = r.open.map(t => t.id).filter(id => !read.includes(id.toUpperCase()));
        if (unread.length) throw new Error(`line ${r.line} picks work with "read" missing ${unread.join(', ')}: give "read", every open ticket under the line (${r.open.map(t => t.id).join(', ')}), after you read each one`);
        if (!gap) throw new Error(`line ${r.line} picks work with no "gap": give "gap", what none of the open tickets covers, or pick not-yet when they cover it all`);
        pick.read = r.open.map(t => t.id);
        pick.gap = gap.slice(0, 1000);
      }
      if (typeof x.covered === 'string' && x.covered.trim()) pick.covered = x.covered.trim();
      if (Number.isInteger(x.covered) && x.covered !== r.line && list.some(y => y?.line === x.covered && y.pick === 'work' && !Number.isInteger(y.covered))) pick.covered = x.covered;
    }
    if (x.pick === 'wrong') {
      const f = proofsFaults([{ line: r.line, proof: x.proof }], [{ line: r.line }], { machines });
      if (f.length) throw new Error(`line ${r.line} picks wrong with a "proof" the edit route refuses: ${f.join('; ').replace(/^proofs\[0\]: /, '')}`);
      pick.proof = x.proof;
    }
    out.set(r.line, pick);
  }
  const missed = red.filter(r => !out.has(r.line)).map(r => r.line);
  if (missed.length) throw new Error(`no pick for line${missed.length > 1 ? 's' : ''} ${missed.join(', ')}: give one for each red proof`);
  return out;
}

const FALLBACK_WAIT = { for: 'a new reading, since the answer named no wake', minutes: UNREADABLE_WAIT };
const sent = (db, ticket, run) => db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:proof-check/explain:`)).length;
const note = (db, outcome, run, l, text) => db.addEntry({ ticket: outcome, kind: 'note', key: `proofwhy:${run}:${lid(outcome, l)}`, body: { text, line: l.line } });

// The explain step. Returns { explained: [{ line, pick, filed?, edited?, asked? }] }.
export async function explainRed(db, run, ticket, outputs, adapters = {}, rules = {}, sends) {
  const red = outputs.count?.red ?? [], id = ticket.id, machines = withEngine(rules.filing?.machines);
  if (!red.length) return { explained: [] };
  let got;
  const repos = Array.isArray(outputs.count?.repos) ? outputs.count.repos : null;
  try { got = readWhy(outputs.why, red, { machines, repos }); }
  catch (e) {
    // An answer whose only fault is a not-yet pick with no wait goes back once.
    if (sent(db, id, run) < (e.noWait ? Math.min(1, sends) : sends)) throw Object.assign(e, { reask: `The engine cannot read your answer: ${e.message}. Change nothing. Send the whole RESULT line again, with "why" holding one pick for each red proof.` });
    // A missing repository alone is not fatal: the ticket is filed with none, and the engine's guess and question apply.
    try { got = readWhy(outputs.why, red, { machines, needWait: false }); } catch { got = null; }
    // The owner is never asked about an answer's shape: each red proof waits for its next trigger.
    got ??= new Map(red.map(r => [r.line, { pick: 'not-yet', reason: `the engine could not read the why answer: ${e.message}`, wait: FALLBACK_WAIT }]));
  }
  // A pick covered by the ticket of another line goes after that line, and takes the ticket that line filed or waits for.
  const out = [], after = r => Number.isInteger(got.get(r.line).covered), took = new Map();
  for (const r of [...red.filter(r => !after(r)), ...red.filter(after)]) {
    const l = db.lines(id).find(x => x.line === r.line), w = got.get(r.line);
    if (!l?.proof) continue;
    if (after(r)) w.covered = took.get(w.covered) ?? null;
    const done = { line: l.line, pick: w.pick };
    const wait = w.wait ?? FALLBACK_WAIT;
    // The wake is kept for the scheduler: the proof is due once at `until` (src/proof-schedule.mjs namedDue).
    if (w.pick === 'not-yet') db.kvJson(NOTYET + lid(id, l), { value: db.checkIns(id, l.line).at(-1)?.value ?? null, until: db.now() + wait.minutes * 60000 });
    if (w.pick === 'not-yet') note(db, id, run, l, `Line ${l.line} is red (${r.reason}), and its proof check found it is not yet met: ${w.reason}. It waits for ${wait.for}: the proof is read again in ${wait.minutes} minutes, and a reading after that starts a new check even with the same value.`);
    if (w.pick === 'work' && r.earlier?.length) w.ticket.body += `\n\nEarlier fixes of this line that finished and did not help: ${r.earlier.map(x => `${x.id} (${x.title})`).join('; ')}.`;
    if (w.pick === 'work') { Object.assign(done, await fileWork(db, adapters, id, run, l, r, w.ticket, w.reason, w.covered, w.gap)); took.set(l.line, done.filed ?? done.linked ?? done.open); delete done.open; if (done.filed && r.earlier) noteFix(db, id, l, done.filed, r.cause); }
    if (w.pick === 'unread') {
      if (r.state !== 'unread' && !l.mark?.lock) db.addCheckIns(id, l.line, [{ unread: true, reason: w.reason, made: db.now(), source: sourceText(l.proof) }]);
      // The fix waits for the same count as every unread proof (src/proof-unread.mjs runDue), never two reads.
      const fixId = await fileUnreadFix(db, adapters, id, l, run, l.proof.readOn, rules.filing?.alarms);
      if (fixId) done.filed = fixId;
      else note(db, id, run, l, `Line ${l.line}'s source could not be read: ${w.reason}. The next trigger tries again; the same reason in ${UNREAD_FIX_AFTER} reads in a row files a ticket.`);
    }
    if (w.pick === 'wrong') Object.assign(done, await fixProof(db, adapters, rules, id, run, l, w));
    out.push(done);
  }
  await proveLines(db, id);
  return { explained: out.sort((a, b) => a.line - b.line) };
}

// The one sentence the ticket body and template/index/proof-why.md both carry on how a proof treats an open ticket.
export const PROOF_TICKET_RULE = 'The proof keeps counting while the ticket is open, and the line closes once the ticket is done and a good reading follows; a judged-text proof faster than a day waits for the ticket.';

// One build ticket under the line, unless a ticket a proof filed under it is still open, or an open ticket of the outcome already
// covers the cause: that one takes the line. Its proof keeps counting while the ticket is open, and the line closes once the ticket is done and a good reading follows.
// Returns { filed: the new ticket or null, linked?: the ticket that took the line, open?: the ticket still open under the line }.
async function fileWork(db, adapters, outcome, run, l, r, t, reason, covered = null, gap = null) {
  const same = s => String(s ?? '').toLowerCase().replace(/^fix:\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  // A stated gap is filed once, also while the proof's earlier fix is open: its own cause finds the same gap on the next wake (src/fixes.mjs).
  const gapKey = gap ? same(gap).slice(0, 120) : null;
  const open = (gapKey ? null : openProofTicket(db, outcome, l)) ?? openUnder(db, outcome, l).find(x => same(x.title) === same(t.title))?.id;
  if (open) { note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${open} is still open under the line, so nothing more is filed.`); return { filed: null, open }; }
  // A ticket that took the line after the count (a review filed it for this gap) is one the pick never read: the line has its work. The
  // proof check's own fixes are left to the two checks around this one.
  const read = Array.isArray(r.open) ? new Set([...r.open.map(x => x.id), ...ownFixes(db)]) : null, since = read && openUnder(db, outcome, l).find(x => !read.has(x.id))?.id;
  if (since) { note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${since} was filed under the line after this check read its open tickets, so nothing more is filed.`); return { filed: null, open: since }; }
  const had = coveredBy(db, outcome, { title: t.title, covered }), on = had ? linkLine(db, outcome, had, l.line) : null;
  if (on) {
    recheckOn(db, outcome, l);
    note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${had} is open in this outcome and already covers the cause, so nothing new is filed: line ${l.line} is linked to ${on}. ${PROOF_TICKET_RULE}`);
    return { filed: null, linked: on };
  }
  const { id, reused } = await writeFix(db, adapters, 'proof', { outcome, l, run, gap: gapKey, title: t.title, repo: t.repo ?? null, merged: r.merged ?? null,
    body: `${t.body}\n\nThe proof check of ${outcome} filed this ticket: line ${l.line} is red (${r.reason}). ${PROOF_TICKET_RULE}` });
  if (reused) { note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${id} already holds this gap, so nothing more is filed.`); return { filed: null, open: id }; }
  recheckOn(db, outcome, l);
  note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${id} is filed under the line. ${PROOF_TICKET_RULE}`);
  return { filed: id };
}

// The corrected proof, saved by the edit route's writer. A looser one goes to the owner as one question; his answer saves it or not.
async function fixProof(db, adapters, rules, outcome, run, l, w) {
  try {
    writeProofs(db, outcome, [{ line: l.line, proof: w.proof }], { machines: withEngine(rules.filing?.machines), by: 'proof-check' });
    note(db, outcome, run, l, `Line ${l.line}'s proof was wrong: ${w.reason}. The proof check saved the corrected proof.`);
    return { edited: true };
  } catch (e) {
    if (e.code !== 'owner_only') throw e;
    const round = await raise(db, outcome, {
  need: { kind: 'ticket' },
      text: `Loosen the proof of line ${l.line}?`,
      body: `Line ${l.line} of ${outcome} reads "${l.text}". Its proof check found the proof wrong: ${w.reason}. The fix loosens it: ${e.faults.join('; ')}. Only you loosen a proof.`,
      choices: [{ label: LOOSEN, description: `The engine saves the looser proof of line ${l.line} and counts its check-ins again.` },
        { label: KEEP, description: `The proof of line ${l.line} stays as it is.` }],
      suggestion: KEEP, evidence: [w.reason, ...e.faults], watch: [l.line], class: 'owner' }, adapters, rules);
    // The looser proof waits with the question's round; another question that was already open takes no proposal.
    if (db.openQuestion(outcome)?.round === round && /^Loosen the proof of line/.test(db.openQuestion(outcome).body?.text ?? '')) db.kvJson(`${LOOSE}${outcome}:${round}`, { line: l.line, proof: w.proof });
    note(db, outcome, run, l, `Line ${l.line}'s proof was wrong: ${w.reason}. The fix loosens it, so the owner is asked (question ${round}).`);
    return { asked: round };
  }
}

// The owner's answers to loosen questions, on each tick: "Loosen it" saves the proof as his edit, and any answer ends the proposal.
export function settleLoosens(db, { machines } = {}) {
  for (const k of db.kvKeys(LOOSE)) {
    const [outcome, round] = [k.slice(LOOSE.length, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
    const a = db.entries(outcome, 'answer').find(x => x.round === round);
    if (!a) continue;
    const p = db.kvJson(k);
    db.kvDelete(k);
    if (a.body?.choice === LOOSEN) writeProofs(db, outcome, [{ line: p.line, proof: p.proof }], { machines, by: 'owner' });
  }
}
