// The design method as engine steps, and the gate that keeps a look from the owner until the method ran (owner, 2026-12-25: "the full
// runbook didnt run at all"). The design runbook has the steps brief, draw, review, seal and ask. The agent steps report their part in
// a `design` field of the RESULT line; the engine, not the agent, holds the gate in askBlocked (src/runner.mjs):
//   brief  design.brief { rules, approved, platform } and design.board [{ source, note }] (the reference board)
//   draw   design.pictures [path], design.direction
//   review design.pass, design.reviewed [path], design.faults [text]  (a fresh agent that did not draw)
//   seal   the engine hashes the reviewed pictures when the review passed (a code step, src/steps.mjs design.seal)
// A question about a look is refused unless the run holds the brief, the board and a seal whose hashes hold every picture of the
// question. A picture changed after the review has another hash, so it needs a new review. Pure, except sealReview (it keeps files).
import { createHash } from 'node:crypto';
import { keep } from './pictures.mjs';
import { readWords } from './questions.mjs';
import { asksLook } from './roles.mjs';
import { auditTitle } from './audit-shape.mjs';

export { asksLook };

export const DESIGN = 'design';
export const isDesign = runbook => runbook?.id === DESIGN;
// A design runbook that builds the pick and checks it. An older one does neither.
export const landsChecked = runbook => !!runbook?.steps?.some(s => s.run === 'design.matched');
// The job a look ticket takes: the config's `designJob`, else the design job whenever the install holds its runbook, so a board
// that never set the key still runs the method (the live board ran none of it while the key stayed unset). Pure.
export const designJobFor = (tracker, runbooks) => tracker?.designJob ?? (runbooks?.[DESIGN] ? DESIGN : null);
// The design job for a ticket that still holds the default job though its text asks the owner for a look: the incoming ticket data
// merged over the stored one, with the runs it has had. Null when it already has another job, a `job:` label, a run, or the board has
// no design runbook. Pure.
// `kept`: an earlier read said this ticket is look work (src/look-route.mjs), which holds after runs too.
export function lookJobOf(t, { tracker, runbooks, runs = [], kept = false } = {}) {
  const design = designJobFor(tracker, runbooks), dflt = tracker?.defaultJob ?? 'build';
  if (!design || t?.job !== dflt || (t.labels ?? []).some(l => String(l).startsWith('job:'))) return null;
  // An audit keeps the default job whatever its `Owner review:` line says: its findings are the work, not a drawing.
  return (kept || (!runs.length && asksLook(t))) && !auditTitle(t) ? design : null;
}
export const DROP_AFTER = 3; // failed reviews of one direction: it is dropped and a new idea is drawn

const text = v => typeof v === 'string' && v.trim().length > 0;
const list = v => (Array.isArray(v) ? v.filter(text) : []);
const partOf = (outputs, step) => (outputs?.[step]?.design && typeof outputs[step].design === 'object' ? outputs[step].design : {});

// What the brief step must hold, each part named when it is missing.
export function briefFaults(outputs) {
  const d = partOf(outputs, 'brief'), b = d.brief && typeof d.brief === 'object' ? d.brief : {};
  const lack = [!list(b.rules).length && 'the design rules it read', !list(b.approved).length && 'the approved work it studied', !text(b.platform) && 'the platform standard'].filter(Boolean);
  return lack.length ? [`the brief lacks ${lack.join(', ')}`] : [];
}

// The reference board: real references, each a web address or a file the run kept, with a note on what it teaches.
export function boardFaults(outputs) {
  const board = Array.isArray(partOf(outputs, 'brief').board) ? partOf(outputs, 'brief').board : [];
  const real = board.filter(r => text(r?.source) && text(r?.note) && /^(?:https?:\/\/|[\w./-]+\.\w+$)/.test(r.source.trim()));
  return real.length ? [] : ['the reference board has no real reference (each is a web address or a file, with a note on what it teaches)'];
}

// The picture hashes a question names, from its choices (a choice may carry several screens).
export const hashesOf = (choices = []) => (choices ?? []).flatMap(c => [c?.image, ...(c?.images ?? []).map(x => x?.image)]).filter(Boolean);

// The faults that keep a look question from the owner: [] when the run holds the brief, the board and a passed review of exactly
// these pictures. `names`: picture hash -> file name, for the message.
export function designFaults(outputs, hashes, names = new Map()) {
  const out = [...briefFaults(outputs), ...boardFaults(outputs)];
  const seal = outputs?.seal;
  if (!seal?.pass || !Array.isArray(seal.sealed)) out.push('no passed review by a fresh agent that did not draw the pictures');
  else {
    const sealed = new Set(seal.sealed);
    const loose = [...new Set(hashes)].filter(h => !sealed.has(h));
    if (!hashes.length) out.push('the question shows none of the reviewed pictures');
    if (loose.length) out.push(`a picture was changed or added after the review and needs a new review: ${loose.map(h => names.get(h) ?? String(h).slice(0, 12)).join(', ')}`);
  }
  return out;
}

export const ASK_DESIGN = (faults, q = '') => `The engine did not show the owner your look question${q ? ` (${String(q).slice(0, 300)})` : ''}: ${faults.join('; ')}. `
  + 'A look reaches the owner only after the whole design method ran as its steps. Do the missing part, then ask again.';

// The one line the owner reads under a look question: which steps ran and which did not, with the reason.
export function stepsLine(outputs = {}, runbook = null) {
  const ids = (runbook?.steps ?? []).map(s => s.id).filter(id => !['ask', 'report', 'look', 'land', 'landed', 'build', 'check', 'match', 'matched', 'deployed'].includes(id));
  const ran = ids.filter(id => outputs[id] && !outputs[id].skipped);
  const miss = ids.filter(id => !ran.includes(id));
  const reviews = outputs.seal?.rounds ?? 1;
  const ranTxt = ran.map(id => (id === 'review' && reviews > 1 ? `review (passed after ${reviews})` : id === 'seal' ? 'review sealed' : id)).join(', ');
  return `Steps that ran: ${ranTxt || 'none'}. Not run: ${miss.length ? miss.map(id => `${id} (not reached)`).join(', ') : 'none'}.`;
}

// The built page against the picked look: a fresh reviewer's passed check is what lets a design run go on to the landing.
export function matchFaults(outputs) {
  if (!outputs?.match || outputs.match.skipped) return ['no fresh reviewer checked the finished page'];
  const d = partOf(outputs, 'match');
  if (d.pass !== true) return list(d.faults).length ? list(d.faults) : ['the check did not pass'];
  return list(d.reviewed).length ? [] : ['the check names no picture it reviewed'];
}
export const MATCH_BACK = faults => `The finished page does not match what the owner picked:\n${faults.map(f => `- ${f}`).join('\n')}\nFix every fault and commit. A fresh reviewer checks it again.`;

// Everything the owner wrote on a ticket, oldest first: { at, text (with its question), typed (the owner's words alone) }.
function ownerSaid(db, ticket) {
  const questions = db.entries(ticket, 'question'), said = [];
  for (const a of db.entries(ticket, 'answer')) {
    if (a.body?.note === 'decided by the engine') continue;
    const q = questions.findLast(x => x.round === a.round);
    const words = [a.body?.choice, a.body?.text].filter(Boolean).join(': ');
    if (words) said.push({ at: a.at, typed: a.body?.text, text: `Question: ${[q?.body?.text, q?.body?.body].filter(Boolean).join('\n')}\nAnswer: ${words}` });
  }
  // A person's note or instruction is keyed `n:<ticket>:`; the engine's own entries are not.
  for (const kind of ['note', 'instruction']) for (const e of db.entries(ticket, kind)) {
    const words = e.key?.startsWith(`n:${ticket}:`) && (kind === 'instruction' ? e.body?.note ?? e.body?.text : e.body?.text);
    if (words) said.push({ at: e.at, typed: words, text: words });
  }
  return said.sort((a, b) => a.at - b.at);
}

// The owner's own message that holds the words an agent quotes as the pick (`design.pick`), or null. Words the owner did not write
// are no quote, and one word is too little to be one.
const flat = v => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function quotedPick(db, ticket, out) {
  const quote = flat(out?.design?.pick);
  return quote.includes(' ') ? ownerSaid(db, ticket).findLast(s => ` ${flat(s.typed)} `.includes(` ${quote} `))?.typed ?? null : null;
}

// Does that message approve? The whole of it is read, never the cut quote alone.
export async function quotedYes(db, ticket, out, complete) {
  const words = quotedPick(db, ticket, out);
  if (!words) return false;
  const key = `look-read:${ticket}:quote:${createHash('sha256').update(words).digest('hex').slice(0, 16)}`;
  return await readWords(db, ticket, key, { question: 'Which look to build', words }, complete) === 'go';
}

// How much the owner has said on a ticket. The ask step keeps it with its yes, so anything said after it ends that yes.
export const saidMark = (db, ticket) => ownerSaid(db, ticket).length;

// What the owner wrote on a ticket, word for word and oldest first, for every design step. An answer the engine decided is not his.
export const OWNER_CAP = 20_000;
export function ownerWords(db, ticket) {
  const said = ownerSaid(db, ticket);
  if (!said.length) return '';
  const kept = [];
  let size = 0;
  for (const s of said.toReversed()) {
    if (size + s.text.length > OWNER_CAP) { if (!kept.length) kept.push(s.text.slice(-OWNER_CAP)); break; }
    kept.unshift(s.text); size += s.text.length;
  }
  const left = said.length - kept.length;
  return `The owner's own words on this ticket, oldest first:\n${left ? `(${left} older left out)\n` : ''}${kept.join('\n\n')}\n`;
}

// The seal: after a review, the engine hashes the pictures the review covers. A review that did not pass, or that did not cover each
// picture the draw step made, goes back to the draw step; after DROP_AFTER failed reviews of one direction the send-back says to drop it.
export function sealReview(db, { dir, outputs, ticket, run }) {
  const draw = partOf(outputs, 'draw'), rev = partOf(outputs, 'review');
  const direction = String(draw.direction ?? rev.direction ?? 'direction').slice(0, 60);
  const back = why => {
    const key = `design-fail:${run}:${direction}`;
    const n = db.entries(ticket.id, 'note').filter(e => String(e.key).startsWith(`${key}:`)).length + 1;
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `${key}:${n}`, body: { text: `Design review ${n} of direction "${direction}" failed: ${why}` } });
    const drop = n >= DROP_AFTER;
    const msg = drop
      ? `The review failed ${n} times for the direction "${direction}": ${why}. Drop this direction. Draw a new idea under a new direction name, then the review runs again on a fresh agent.`
      : `The review failed (${why}). Fix every fault it names, draw again, and the review runs again on a fresh agent.`;
    throw Object.assign(new Error(msg), { reask: msg });
  };
  if (rev.pass !== true) return back(list(rev.faults).join('; ') || 'it did not pass');
  const drawn = list(draw.pictures), reviewed = list(rev.reviewed);
  if (!reviewed.length) return back('it names no picture it reviewed');
  const hash = p => keep(db, dir, p)?.hash ?? null;
  const reviewedHash = reviewed.map(hash), drawnHash = drawn.map(hash);
  const gone = reviewed.filter((_, i) => !reviewedHash[i]);
  if (gone.length) return back(`these reviewed pictures are not kept files: ${gone.join(', ')}`);
  const uncovered = drawn.filter((_, i) => !drawnHash[i] || !reviewedHash.includes(drawnHash[i]));
  if (uncovered.length) return back(`the review did not cover: ${uncovered.join(', ')}`);
  const rounds = db.entries(ticket.id, 'note').filter(e => String(e.key).startsWith(`design-fail:${run}:`)).length + 1;
  return { pass: true, sealed: [...new Set(reviewedHash)], direction, rounds };
}

// A page changed inside a normal build: the build job gets the brief and the review as steps too. `pagebrief` runs
// when the ticket text names a page; `pagereview` runs when the branch changes a file that draws, by a fresh agent that did not write
// the change; `pagecheck` sends the build back to `make` while the brief, the board or a passed review is missing.
const PAGE_TEXT = /\b(pages?|sites?|screens?|layouts?|styles?|css|ui|views?|windows?|dashboards?|landing)\b/i;
export const pageTicket = t => PAGE_TEXT.test(`${t?.title ?? ''}\n${t?.body ?? ''}`);
// The files of a changed-file list that draw (src/seen-build.mjs SCREEN). Pure.
export const pageFiles = (files, draws) => (Array.isArray(files) ? files : []).filter(f => draws(f));

// The faults that keep a page change from the push: [] when the run holds the brief, the board and a passed review.
export function pageFaults(outputs) {
  const rev = partOf(outputs, 'pagereview');
  // The brief may come from the brief step or, when the ticket text named no page, from the reviewer.
  const o = { ...outputs, brief: outputs?.pagebrief?.design ? outputs.pagebrief : outputs?.pagereview };
  const out = [...briefFaults(o), ...boardFaults(o)];
  if (rev.pass !== true) out.push(`the review by a fresh agent did not pass${list(rev.faults).length ? `: ${list(rev.faults).join('; ')}` : ''}`);
  return out;
}
export const PAGE_METHOD_BACK = faults => `The build changes a page, and the design method did not hold: ${faults.join('; ')}. Fix every fault, then the review runs again on a fresh agent.`;
