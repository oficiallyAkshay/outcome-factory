// The why step of the proof check (owner, 2026-12-20): it runs only when the count leaves a proof red (its mark failed or late, or
// its check-in of this run unread), in the same session as the read step, on the work stream's build model. The session finds out why
// and picks exactly one of four for each red proof; this file acts on the pick. The session investigates and files; it never writes
// a fix itself: a fix goes through a build ticket, with a pull request and CI.
//   - not-yet: the value still moves toward the target. Nothing is filed; the proof waits for its next trigger.
//   - work: work is missing or broke. One build ticket is filed under the line (src/fixes.mjs, kind `proof`). It locks the proof
//     (src/proof-look.mjs lockOn) until it is done; then the proof is checked again at once (src/proof-look.mjs recheckOn).
//   - unread: the source is down or out of reach. The check-in is unread with the reason, and the next trigger tries again. A ticket
//     is filed only when the same reason (src/stage.mjs faultOf) repeats on the next why.
//   - wrong: a bad source or target. The session gives the corrected typed proof, saved through the edit route's one writer
//     (src/proof-write.mjs writeProofs, by `proof-check`). A tighter target saves; a looser one is one question to the owner, and his
//     "Loosen it" saves it (settleLoosens).
// At most one open ticket filed by a proof exists under a line at a time: a pick of work or a repeated unread while one is open files
// nothing more. A failed proof's count starts again after the reading that failed, whatever the pick: that red is answered.
import { writeFix, fixEnded } from './fixes.mjs';
import { writeProofs, proofsFaults } from './proof-write.mjs';
import { proveLines } from './proof-watch.mjs';
import { raise } from './questions.mjs';
import { faultOf } from './stage.mjs';
import { recheckOn } from './proof-look.mjs';

export const WHY_INDEX = 'index/proof-why.md';
export const PICKS = ['not-yet', 'work', 'unread', 'wrong'];
export const LOOSEN = 'Loosen it', KEEP = 'Keep it';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
const UNREAD = 'proofwhy:unread:', LOOSE = 'proofwhy:loosen:';
// The records of every ticket a proof filed under a line: this step's, and the older fix and heal tickets.
const FILED = ['proofwhy:', 'prooffix:', 'proofheal:', 'prooflatefix:'];

// The open ticket a proof filed under line `l` of `outcome`, or null.
export function openProofTicket(db, outcome, l) {
  const at = `${lid(outcome, l)}:`;
  for (const e of db.entries(outcome, 'made')) {
    if (!FILED.some(p => e.key.startsWith(`${p}${at}`))) continue;
    const id = e.body?.id;
    if (id && db.ticket(id) && !fixEnded(db, id)) return id;
  }
  return null;
}

// The red proofs a count left, for the why step: each with its state, the reason, its source and target, and its last check-ins.
// got: the check-ins of this run, by line. A met line and a locked one are never red.
export function redOf(db, outcome, got) {
  const out = [];
  for (const l of db.lines(outcome)) {
    const c = got.get(l.line);
    if (!c || !l.proof || l.proof.reason || l.state === 'met' || l.mark?.state === 'met' || l.mark?.lock || l.mark?.waits) continue;
    const state = l.mark?.state;
    if (state !== 'failed' && state !== 'late' && c.unread !== true) continue;
    const ins = db.checkIns(outcome, l.line);
    const missed = state === 'failed' ? ins.filter(x => x.unread !== true && typeof x.value === 'number').at(-1)?.made ?? null : null;
    out.push({ line: l.line, ...(l.key ? { key: l.key } : {}), text: l.text, state: c.unread === true && state !== 'failed' && state !== 'late' ? 'unread' : state,
      reason: c.unread === true ? c.reason ?? 'the source could not be read' : l.mark.reason, source: l.typed?.source ?? l.proof.source, proof: l.typed ?? null,
      checkIns: ins.slice(-6).map(x => ({ ...(x.unread ? { unread: true, reason: x.reason ?? null } : { value: x.value }), made: new Date(x.made).toISOString() })),
      ...(missed != null ? { missed } : {}) });
  }
  return out;
}

// The picks of the session's answer, one for each red proof, by line; throws with the reason when the engine cannot read it.
export function readWhy(answer, red, { machines } = {}) {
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
    if (x.pick === 'work') {
      const title = typeof x.ticket?.title === 'string' ? x.ticket.title.trim() : '', body = typeof x.ticket?.body === 'string' ? x.ticket.body.trim() : '';
      if (!title || !body) throw new Error(`line ${r.line} picks work with no "ticket": give {"title","body"}, the body with what is missing or broke and a "Done when" list`);
      pick.ticket = { title: title.slice(0, 200), body: body.slice(0, 8000) };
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

const sent = (db, ticket, run) => db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:proof-check/explain:`)).length;
const note = (db, outcome, run, l, text) => db.addEntry({ ticket: outcome, kind: 'note', key: `proofwhy:${run}:${lid(outcome, l)}`, body: { text, line: l.line } });

// The explain step. Returns { explained: [{ line, pick, filed?, edited?, asked? }] }.
export async function explainRed(db, run, ticket, outputs, adapters = {}, rules = {}, sends) {
  const red = outputs.count?.red ?? [], id = ticket.id, machines = rules.filing?.machines;
  if (!red.length) return { explained: [] };
  let got;
  try { got = readWhy(outputs.why, red, { machines }); }
  catch (e) {
    if (sent(db, id, run) < sends) throw Object.assign(e, { reask: `The engine cannot read your answer: ${e.message}. Change nothing. Send the whole RESULT line again, with "why" holding one pick for each red proof.` });
    // The owner is never asked about an answer's shape: each red proof waits for its next trigger.
    got = new Map(red.map(r => [r.line, { pick: 'not-yet', reason: `the engine could not read the why answer: ${e.message}` }]));
  }
  const out = [];
  for (const r of red) {
    const l = db.lines(id).find(x => x.line === r.line), w = got.get(r.line);
    if (!l?.proof) continue;
    // A failed proof's count starts again after the reading that failed: the why step answered that red.
    if (r.missed != null && l.mark) db.markLine(id, l.line, { ...l.mark, from: Math.max(r.missed, l.mark.from ?? -Infinity) });
    if (w.pick !== 'unread') db.kvDelete(UNREAD + lid(id, l));
    const done = { line: l.line, pick: w.pick };
    if (w.pick === 'not-yet') note(db, id, run, l, `Line ${l.line} is red (${r.reason}), and its proof check found it is not yet met: ${w.reason}. It waits for its next trigger.`);
    if (w.pick === 'work') done.filed = await fileWork(db, adapters, id, run, l, r, w.ticket, w.reason);
    if (w.pick === 'unread') {
      if (r.state !== 'unread' && !l.mark?.lock) db.addCheckIns(id, l.line, [{ unread: true, reason: w.reason, made: db.now(), source: l.proof.source }]);
      const same = db.kv(UNREAD + lid(id, l)) === faultOf(w.reason);
      db.kv(UNREAD + lid(id, l), faultOf(w.reason));
      if (same) done.filed = await fileWork(db, adapters, id, run, l, r, { title: `Fix: ${l.text}: its source cannot be read`,
        body: [`The proof of line ${l.line} ("${l.text}") reads ${r.source && typeof r.source === 'object' ? JSON.stringify(r.source) : r.source}, and two proof checks in a row could not read it for the same reason: ${w.reason}.`,
          'Find why the source cannot be read and fix that.', '', 'Done when:', `- The proof check of line ${l.line} reads its source again.`].join('\n') }, w.reason);
      else note(db, id, run, l, `Line ${l.line}'s source could not be read: ${w.reason}. The next trigger tries again; the same reason again files a ticket.`);
    }
    if (w.pick === 'wrong') Object.assign(done, await fixProof(db, adapters, rules, id, run, l, w));
    out.push(done);
  }
  await proveLines(db, id, adapters, rules);
  return { explained: out };
}

// One build ticket under the line, unless a ticket a proof filed under it is still open. Its proof locks until the ticket is done,
// and is checked again at once then.
async function fileWork(db, adapters, outcome, run, l, r, t, reason) {
  const open = openProofTicket(db, outcome, l);
  if (open) { note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${open} is still open under the line, so nothing more is filed.`); return null; }
  const { id } = await writeFix(db, adapters, 'proof', { outcome, l, run, title: t.title, body: `${t.body}\n\nThe proof check of ${outcome} filed this ticket: line ${l.line} is red (${r.reason}). The proof of the line is locked until this ticket is done, then it is checked again.` });
  recheckOn(db, outcome, l);
  note(db, outcome, run, l, `Line ${l.line} is red (${r.reason}): ${reason}. ${id} is filed under the line, and its proof is locked until ${id} is done.`);
  return id;
}

// The corrected proof, saved by the edit route's writer. A looser one goes to the owner as one question; his answer saves it or not.
async function fixProof(db, adapters, rules, outcome, run, l, w) {
  try {
    writeProofs(db, outcome, [{ line: l.line, proof: w.proof }], { machines: rules.filing?.machines, by: 'proof-check' });
    note(db, outcome, run, l, `Line ${l.line}'s proof was wrong: ${w.reason}. The proof check saved the corrected proof.`);
    return { edited: true };
  } catch (e) {
    if (e.code !== 'owner_only') throw e;
    const round = await raise(db, outcome, {
      text: `Loosen the proof of line ${l.line}?`,
      body: `Line ${l.line} of ${outcome} reads "${l.text}". Its proof check found the proof wrong: ${w.reason}. The fix loosens it: ${e.faults.join('; ')}. Only you loosen a proof.`,
      choices: [{ label: LOOSEN, description: `The engine saves the looser proof of line ${l.line} and counts its check-ins again.` },
        { label: KEEP, description: `The proof of line ${l.line} stays as it is.` }],
      suggestion: KEEP, evidence: [w.reason, ...e.faults], watch: [l.line], class: 'owner' }, adapters, rules);
    // The looser proof waits with the question's round; another question that was already open takes no proposal.
    if (db.openQuestion(outcome)?.round === round && /^Loosen the proof of line/.test(db.openQuestion(outcome).body?.text ?? '')) db.kv(`${LOOSE}${outcome}:${round}`, JSON.stringify({ line: l.line, proof: w.proof }));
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
    const p = JSON.parse(db.kv(k));
    db.kvDelete(k);
    if (a.body?.choice === LOOSEN) writeProofs(db, outcome, [{ line: p.line, proof: p.proof }], { machines, by: 'owner' });
  }
}
