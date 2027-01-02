// The design method as engine steps, and the gate that keeps a look from the owner until the method ran (owner, 2026-12-25: "the full
// runbook didnt run at all"). The design runbook has the steps brief, draw, review, seal and ask. The agent steps report their part in
// a `design` field of the RESULT line; the engine, not the agent, holds the gate in askBlocked (src/runner.mjs):
//   brief  design.brief { rules, approved, platform } and design.board [{ source, note }] (the reference board); design.area
//          { product, changes, affects, requirements } names what changes and what that affects (src/design-area.mjs)
//   draw   design.pictures [path], design.direction; the engine adds design.hashes { path: hash } and design.pages { screen: hash }
//   review design.pass, design.reviewed [path], design.faults [{ screen, fault } or text], design.minor [text], design.notRun [name]
//          (a fresh agent that did not draw; only a fault stops the pass, the build fixes the minor ones; a check that could not
//          run stops it too), design.checked [{ requirement, result }]: an unmet requirement is always
//          one more fault, and it names no screen, so the next review is whole
//   judged a failed review goes back to the drawing, each fault to its screen (a code step, design.judged). Its `design-fail:`
//          note keeps `seen` { path: hash }, the pictures covered since the last drop, without those of a faulted screen (none
//          when a fault names no screen: each needs a new review), and `pages`, so the next review opens only what a fault or a
//          change touched
//   final  one more full pass by a fresh agent over all screens, after the last fix; the same fields as review
//   seal   the engine hashes the pictures the passes reviewed: an unchanged picture stays covered (a code step, src/steps.mjs design.seal)
// A question about a look is refused unless the run holds the brief, the board and a seal whose hashes hold every picture of the
// question. A picture changed after the review has another hash, so it needs a new review. Pure, except sealReview (it keeps files) and
// stalePictures (it reads them).
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { keep } from './pictures.mjs';
import { readWords, readKey, lastLook, refuses, looksOf, looksNamed, DECIDED, DECLINES, takeLabels, wordsOf, picturesOf } from './questions.mjs';
import { asksLook, reviewLine, smallFix, redesigns } from './roles.mjs';
import { designDefaults } from './design-defaults.mjs';
import { auditTitle, designAudit } from './audit-shape.mjs';
import { screensOf } from './design-fan.mjs';
import { areaOf, sourcesFor, reviewScope, scopeWords, unmetOf, laterOf } from './design-area.mjs';
import { shotsOf } from '../cell/receiver/capture.mjs';

export { asksLook };

export const DESIGN = 'design';
export const isDesign = runbook => runbook?.id === DESIGN;
// One agent session does all the work of a design run: it writes the brief, draws, mends, asks, builds and lands. The steps that judge
// that work (review, final, match, and the audit) each start a session of their own and never go on in this one.
const WORKING = new Set(['brief', 'draw', 'ask', 'build', 'land']);
export const worksOn = (runbook, step) => isDesign(runbook) && WORKING.has(step);
export const judgesOn = (runbook, step) => isDesign(runbook) && ['review', 'final', 'match'].includes(step);
// The working session of a design run: the one its newest working step answered from, or null.
export const workSession = (db, ticket, run) => workProof(db, ticket, run)?.sessionId ?? null;
// The machine that holds it: a Railway cell or the other machine by name (src/tries.mjs machineOf), or null for this one.
export const workPlace = (db, ticket, run) => workProof(db, ticket, run)?.place ?? null;
function workProof(db, ticket, run) {
  const e = db.entries(ticket, 'proof').findLast(x => [...WORKING].some(s => x.key.startsWith(`proof:${run}:${s}:`)) && typeof x.body?.sessionId === 'string' && x.body.sessionId);
  return e?.body ?? null;
}
// The failed reviews of a run, oldest first (the bodies of its `design-fail:` notes).
export const failedReviews = (db, run, ticket) => db.entries(ticket, 'note').filter(e => String(e.key).startsWith(`design-fail:${run}:`)).map(e => e.body);
// The pictures a failed review left covered: none after a drop, its direction is gone.
export const carried = note => (note && !note.drop ? note.seen ?? {} : {});
// The drawn screens and the change area the brief gave them.
export const areaFor = outputs => { const screens = screensOf(outputs); return { screens, area: areaOf(outputs, screens) }; };
// A picture of the capture: its folder and the screen in that folder's name.
const SHOT = /(?:^|\/)shots\/(([^/]+)-[0-9a-f]{12})\//;
const screenIn = p => SHOT.exec(String(p))?.[2] ?? /\.report\/design\/([^/]+)\//.exec(String(p))?.[1] ?? null;
// What a review would send back at a glance: pictures of a listed screen the engine's capture did not take, and states with one and the same picture.
export function pictureGaps(outputs, pictures = [], hashes = {}) {
  const ids = new Set(screensOf(outputs).map(s => s.id)), mine = [...new Set(pictures.map(String))].filter(p => ids.has(screenIn(p)));
  const groups = new Map();
  for (const p of mine) if (hashes[p]) { const k = `${screenIn(p)} ${hashes[p]}`; groups.set(k, [...(groups.get(k) ?? []), p]); }
  return { own: mine.filter(p => !SHOT.test(p)), same: [...groups.values()].filter(g => g.length > 1) };
}
// The named pictures whose page, style or source changed after they were taken: each needs a new picture. Each is judged by the folder it
// is in, so one in an older folder is found too. A picture the engine's capture did not take has no source on record and is not judged here.
export function stalePictures(dir, outputs, pictures = []) {
  if (!dir) return [];
  const { screens, area } = areaFor(outputs), root = join(dir, '.report', 'design');
  const specs = new Map(sourcesFor(screens, area).map(s => [s.id, s])), old = new Map();
  return pictures.filter(p => {
    const [, name, id] = SHOT.exec(String(p)) ?? [];
    if (!specs.has(id)) return false;
    if (!old.has(name)) { const shot = shotsOf(root, specs.get(id), name); old.set(name, !!shot.source && !shot.current); }
    return old.get(name);
  });
}
// A design runbook that builds the pick and checks it. An older one does neither.
export const landsChecked = runbook => !!runbook?.steps?.some(s => s.run === 'design.matched');
// A design runbook as it ships now: it checks what it builds and it has the audit path. An older copy is replaced by the engine's.
export const currentDesign = runbook => landsChecked(runbook) && runbook.steps.some(s => s.when === 'design.audits');
// The path the brief picked: 'audit', 'change' or 'new'. Null for a brief with none (an older run), which draws as before.
export const designPath = outputs => {
  const p = String(outputs?.brief?.design?.path ?? '').trim().toLowerCase();
  return ['audit', 'change', 'new'].includes(p) ? p : null;
};
export const auditStep = (runbook, step) => isDesign(runbook) && step?.id === 'audit';
// Does a design audit's findings go to the owner as a pick? The nearest explicit `Owner review:` line, on the ticket or above it, says;
// with none it is yes.
// `apps`: the apps of the browser settings; an app's `designDefaults.ownerReview` stands for a ticket that gives no line (src/design-defaults.mjs).
export function designReview(db, ticket, apps = null) {
  for (let t = ticket, n = 0; t && n < 20; t = t.parent ? db.ticket(t.parent) : null, n++) { const line = reviewLine(t); if (line) return line; }
  return designDefaults(ticket?.body, apps ?? {})?.ownerReview ?? 'yes';
}
// The job a look ticket takes: the config's `designJob`, else the design job whenever the install holds its runbook, so a board
// that never set the key still runs the method (the live board ran none of it while the key stayed unset). Pure.
export const designJobFor = (tracker, runbooks) => tracker?.designJob ?? (runbooks?.[DESIGN] ? DESIGN : null);
// The design job for a ticket that still holds the default job though its text asks the owner for a look: the incoming ticket data
// merged over the stored one, with the runs it has had. Null when it already has another job, a `job:` label, a run, or the board has
// no design runbook. Pure.
// `kept`: an earlier read said this ticket is look work (src/look-route.mjs), which holds after runs too.
export function lookJobOf(t, { tracker, runbooks, runs = [], kept = false, kids = () => false } = {}) {
  const design = designJobFor(tracker, runbooks), dflt = tracker?.defaultJob ?? 'build';
  if (!design || t?.job !== dflt || (t.labels ?? []).some(l => String(l).startsWith('job:'))) return null;
  // One audit of a design runs the design job's audit step. Any other audit keeps the default job whatever its `Owner review:` line
  // says: its findings are the work, not a drawing.
  if (!runs.length && designAudit(t, tracker?.designSkill) && !kids()) return design;
  return (kept || (!runs.length && asksLook(t))) && !auditTitle(t) && !smallFix(t) ? design : null;
}
export const DROP_AFTER = 3; // failed reviews of one direction: it is dropped and a new idea is drawn

const text = v => typeof v === 'string' && v.trim().length > 0;
const list = v => (Array.isArray(v) ? v.filter(text) : []);
const partOf = (outputs, step) => (outputs?.[step]?.design && typeof outputs[step].design === 'object' ? outputs[step].design : {});

// A reviewer's faults as [{ screen, text }]. It gives each as text or as { screen, fault }; a screen counts only when the brief
// listed it, else it is null.
export function faultsOf(value, outputs) {
  const ids = new Set(screensOf(outputs).map(s => s.id));
  return (Array.isArray(value) ? value : []).flatMap(f => {
    if (text(f)) return [{ screen: null, text: f }];
    if (!f || typeof f !== 'object') return [];
    return [{ screen: ids.has(f.screen) ? f.screen : null, text: text(f.fault) ? f.fault : JSON.stringify(f) }];
  });
}
const faultLine = f => (f.screen ? `${f.screen}: ${f.text}` : f.text);
const faultLines = (value, outputs) => faultsOf(value, outputs).map(faultLine);

// What the brief step must hold, each part named when it is missing.
// The screens of a change that lack today's saved page or its picture. A screen the ticket makes new says `new` and needs neither.
export function todayGaps(outputs) {
  const today = [].concat(partOf(outputs, 'brief').today ?? []).filter(t => t && typeof t === 'object');
  const done = t => t.new === true || (text(t.page) && text(t.picture));
  const screens = screensOf(outputs);
  if (!screens.length) return today.length && today.every(done) ? [] : ['each screen to change'];
  return screens.filter(s => !today.some(t => t.screen === s.id && done(t))).map(s => s.id);
}
// `page`: the brief of a page change inside a build, which has no path. An audit draws nothing, so it needs no approved work, but it
// needs the screens it opens; a change of a screen needs the pictures of today's screen.
export function briefFaults(outputs, { page = false } = {}) {
  const d = partOf(outputs, 'brief'), b = d.brief && typeof d.brief === 'object' ? d.brief : {}, path = page ? null : designPath(outputs);
  const lack = [!list(b.rules).length && 'the design rules it read', path !== 'audit' && !list(b.approved).length && 'the approved work it studied', !text(b.platform) && 'the platform standard',
    path === 'audit' && !screensOf(outputs).length && 'the list of screens',
    path === 'change' && todayGaps(outputs).length && `the saved page and picture of today's screen (design.today) for ${todayGaps(outputs).join(', ')}`].filter(Boolean);
  return lack.length ? [`the brief lacks ${lack.join(', ')}`] : [];
}

// The reference board: real references, each a web address or a file the run kept, with a note on what it teaches.
// Words after the file, such as a line number, are fine (live, 2026-12-29: "insights.css line 32" was refused and the design started over).
export function boardFaults(outputs) {
  const board = Array.isArray(partOf(outputs, 'brief').board) ? partOf(outputs, 'brief').board : [];
  const real = board.filter(r => text(r?.source) && text(r?.note) && /^`?(?:https?:\/\/|[\w./-]+\.\w+(?=$|[\s`:,(#]))/.test(r.source.trim()));
  return real.length ? [] : ['the reference board has no real reference (each is a web address or a file, with a note on what it teaches)'];
}

// The picture hashes a question names, from its choices (a choice may carry several screens).
export const hashesOf = (choices = []) => (choices ?? []).flatMap(c => [c?.image, ...(c?.images ?? []).map(x => x?.image)]).filter(Boolean);

// A crop of a reviewed picture (the ask step cuts each option to the part that changes) has its own hash: it counts as reviewed
// when it is named `<reviewed name>-crop` or `<reviewed name>-<part>-crop`. Only names the seal kept are read. The question and the
// owner's yes to it (designYes) read this one rule, so a yes to a question the engine let through always counts.
const stemsOf = seal => (seal?.names ?? []).map(n => String(n).replace(/\.\w+$/, ''));
function cropOf(seal, name) {
  const m = /^(.+?)-crop$/.exec(String(name ?? '').replace(/\.\w+$/, '')), bare = m && m[1].replace(/-\d+$/, '');
  return !!m && stemsOf(seal).some(t => [m[1], bare].some(x => x === t || x.startsWith(`${t}-`)));
}

// The faults that keep a look question from the owner: [] when the run holds the brief, the board and a passed review of exactly
// these pictures. `names`: picture hash -> file name, for the message.
export function designFaults(outputs, hashes, names = new Map()) {
  const out = [...briefFaults(outputs), ...boardFaults(outputs)];
  const seal = outputs?.seal;
  if (!seal?.pass || !Array.isArray(seal.sealed)) out.push('no passed review by a fresh agent that did not draw the pictures');
  else {
    const sealed = new Set(seal.sealed);
    const stems = stemsOf(seal), crop = h => cropOf(seal, names.get(h));
    const loose = [...new Set(hashes)].filter(h => !sealed.has(h) && !crop(h));
    if (!hashes.length) out.push('the question shows none of the reviewed pictures');
    if (loose.length) {
      const keep = stems.slice(0, 6).map(t => `${t}-crop.png`).join(', ');
      out.push(`a picture was changed or added after the review and needs a new review: ${loose.map(h => names.get(h) ?? String(h).slice(0, 12)).join(', ')}`
        + (keep ? `. A crop of a reviewed picture counts as reviewed only when it is named after that picture with -crop before the extension, such as ${keep}` : ''));
    }
  }
  return out;
}

// The brief, draw and review steps only report their part; the ask step alone puts the look to the owner. A step before it that asks
// is told to write its part and end, so the same refusal never repeats at a step that cannot mend it.
export const ASK_EARLY = (q = '') => `Do not ask a question in this step${q ? ` (${String(q).slice(0, 300)})` : ''}: the look is asked later, once the brief, the drawing and the review ran. `
  + 'Do your part only and end done, with your part in the "design" field of the RESULT line.';
export const ASK_DESIGN = (faults, q = '') => `The engine did not show the owner your look question${q ? ` (${String(q).slice(0, 300)})` : ''}: ${faults.join('; ')}. `
  + 'A look reaches the owner only after the whole design method ran as its steps. Do the missing part, then ask again.';

// The one line the owner reads under a look question: which steps ran and which did not, with the reason.
export function stepsLine(outputs = {}, runbook = null) {
  const ids = (runbook?.steps ?? []).map(s => s.id).filter(id => !['audit', 'judged', 'ask', 'report', 'look', 'land', 'landed', 'build', 'check', 'match', 'matched', 'deployed'].includes(id));
  const ran = ids.filter(id => outputs[id] && !outputs[id].skipped);
  const miss = ids.filter(id => !ran.includes(id));
  const reviews = outputs.seal?.rounds ?? 1, later = list(outputs.seal?.later).map(t => String(t).replace(/[.\s]+$/, ''));
  const ranTxt = ran.map(id => (id === 'review' && reviews > 1 ? `review (passed after ${reviews})` : id === 'seal' ? 'review sealed' : id === 'final' ? 'final pass' : id)).join(', ');
  return `Steps that ran: ${ranTxt || 'none'}. Not run: ${miss.length ? miss.map(id => `${id} (not reached)`).join(', ') : 'none'}.${later.length ? ` The review left these to you or a later step: ${later.join('; ')}.` : ''}`;
}

// The built page against the picked look: a fresh reviewer's passed check is what lets a design run go on to the landing.
export function matchFaults(outputs) {
  if (!outputs?.match || outputs.match.skipped) return ['no fresh reviewer checked the finished page'];
  const d = partOf(outputs, 'match');
  if (d.pass !== true) return faultLines(d.faults, outputs).length ? faultLines(d.faults, outputs) : ['the check did not pass'];
  return list(d.reviewed).length ? [] : ['the check names no picture it reviewed'];
}
// The send-back text of a page the reviewer found different: a repeat of it is the page's fault, never the engine's.
export const isMatchBack = text => String(text ?? '').startsWith('The finished page does not match what the owner picked:');
export const MATCH_BACK = faults => `The finished page does not match what the owner picked:\n${faults.map(f => `- ${f}`).join('\n')}\nFix every fault and commit. A fresh reviewer checks it again.`;

// A page file changed after the finished page was checked, while the work lands: the check runs again at the new head.
export const RELOOK_BACK = head => `Page files changed after the finished page was checked (head ${String(head).slice(0, 12)}), while the work lands. A fresh reviewer checks the page again against the look the owner approved. Change nothing unless the check fails.`;

// Everything the owner wrote on a ticket, oldest first: { at, text (with its question), typed (the owner's words alone), round (an
// answer's), comment (a tracker comment, which instructs nothing) }.
function ownerSaid(db, ticket) {
  const questions = db.entries(ticket, 'question'), said = [];
  for (const a of db.entries(ticket, 'answer')) {
    if (a.body?.note === DECIDED) continue;
    const q = questions.findLast(x => x.round === a.round);
    const words = [a.body?.choice, a.body?.text].filter(Boolean).join(': ');
    if (words) said.push({ at: a.at, round: a.round, typed: a.body?.text, text: `Question: ${[q?.body?.text, q?.body?.body].filter(Boolean).join('\n')}\nAnswer: ${words}` });
  }
  // A person's note or instruction is keyed `n:<ticket>:`; the engine's own entries are not.
  for (const e of db.saidEntries(ticket)) {
    if (!['note', 'instruction'].includes(e.kind) || !e.key?.startsWith(`n:${ticket}:`)) continue;
    const words = e.kind === 'instruction' ? e.body?.note ?? e.body?.text : e.body?.text;
    if (words) said.push({ at: e.at, typed: words, text: words, comment: e.kind === 'note' && !e.body.read });
  }
  return said.sort((a, b) => a.at - b.at);
}

// What he wrote after his answer `a`: notes, instructions, comments and the words of later answers.
export const saidAfter = (db, ticket, a) => ownerSaid(db, ticket).filter(s => s.typed && (s.round ? s.round > a.round : s.at >= a.at));

// Several messages read as one: 'go', 'change' or 'none' (src/questions.mjs readWords).
export function readSaid(db, ticket, said, { question, picked = [] }, complete) {
  const words = said.map(s => s.typed).join('\n');
  const key = `look-read:${ticket}:said:${createHash('sha256').update(words).digest('hex').slice(0, 16)}`;
  return readWords(db, ticket, key, { question, picked, words }, complete);
}

// His verdict on his last look answer, with all he wrote since: { round, at, verdict: 'go' | 'change' | 'none' | 'declined', words,
// picked, q }, or null when the last look he answered was none or the merge question. What he wrote after a yes can end it; what he
// wrote to the engine after an answer that approved nothing can decide it, as a yes only when it names a look: "thanks" is none. A
// change he asked for is never lifted by later words. A choice the engine took for him is no answer of his.
export async function lookVerdict(db, id, complete) {
  const last = lastLook(db, id);
  if (!last || last.q.approval || last.a.body?.note === DECIDED) return null;
  const { a, q } = last, picked = takeLabels(q, [a.body?.choice, a.body?.text].filter(Boolean).join(' ')).found;
  let words = wordsOf(q, a.body);
  const noLook = picked.length && (picked.some(l => refuses(q, l)) || !looksOf(q, picked).length);
  let verdict = words ? await readWords(db, id, readKey(id, a.round), { question: q.text, picked, words }, complete) : picked.length ? 'go' : 'none';
  if (noLook && verdict === 'go') verdict = 'none';
  const later = saidAfter(db, id, a).filter(s => verdict === 'go' || !s.comment);
  if (later.length && verdict === 'change') words = [words, ...later.map(s => s.typed)].join('\n');
  else if (later.length) {
    words = later.map(s => s.typed).join('\n');
    const before = verdict;
    verdict = await readSaid(db, id, later, { question: q.text, picked }, complete);
    if (before === 'none' && verdict === 'go' && !looksNamed(q, words).length) verdict = 'none';
  } else if (!words && picked.length && picked.every(l => refuses(q, l, DECLINES))) verdict = 'declined';
  return { round: a.round, at: a.at, verdict, words, picked: picked.join(', '), q };
}

// The look answer step `sid` of a design run asked, when it does not approve; null when it does.
export async function lookOwed(db, id, sid, complete) {
  const v = await lookVerdict(db, id, complete);
  return v && v.q.need?.step === sid && v.verdict !== 'go' ? v : null;
}

// The owner's own message that holds the words an agent quotes as the pick (`design.pick`), or null. Words the owner did not write
// are no quote, and one word is too little to be one.
const flat = v => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function quotedPick(said, out) {
  const quote = flat(out?.design?.pick);
  return quote.includes(' ') ? said.findLast(s => ` ${flat(s.typed)} `.includes(` ${quote} `)) ?? null : null;
}

// Did the owner say yes to a look this run shows? { round, picked }, or null. The one answer for a design run. His yes is an answer to
// a look question whose pictures this run's review sealed (`seal`) or crops of them, or his own words that the ask step quotes (`out`). Either way
// all he wrote after it is read, and only GO keeps it.
export async function designYes(db, run, ticket, { seal, out, complete }) {
  const v = await lookVerdict(db, ticket, complete);
  if (v?.verdict === 'go') {
    const shown = picturesOf(v.q).slice(0, hashesOf(v.q.choices).length).map(p => p.image);
    const names = new Map((v.q.attachments ?? []).map(a => [a.hash, a.name]));
    if (shown.length && shown.every(h => seal?.sealed?.includes(h) || cropOf(seal, names.get(h)))) return { round: v.round, picked: v.picked || v.words.slice(0, 200) };
  }
  const said = ownerSaid(db, ticket), quoted = quotedPick(said, out);
  if (!quoted || (v && quoted.at < v.at)) return null;
  // A later run of the ticket needs words written in it: older ones were about what an earlier run drew.
  const runs = db.runsOf(ticket);
  if (runs.length > 1 && quoted.at < runs.find(r => r.id === run)?.started) return null;
  const question = 'Which look to build';
  const key = `look-read:${ticket}:quote:${createHash('sha256').update(quoted.typed).digest('hex').slice(0, 16)}`;
  if (await readWords(db, ticket, key, { question, words: quoted.typed }, complete) !== 'go') return null;
  const later = said.slice(said.indexOf(quoted) + 1).filter(s => s.typed);
  if (later.length && await readSaid(db, ticket, later, { question }, complete) !== 'go') return null;
  return { round: quoted.round ?? null, picked: quoted.typed.slice(0, 200) };
}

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

// The screens whose page or pictures changed since the failed review `note`. A note from before the engine kept hashes says nothing.
export function changedSince(outputs, note) {
  if (!note?.seen) return [];
  const draw = partOf(outputs, 'draw'), { screens } = areaFor(outputs);
  // With no screen in scope, what reviewScope opens is the pictures that `seen` lacks. It lacks those of a faulted screen also when they
  // are the same, so that screen is judged by its page alone.
  const fresh = reviewScope({ screens, drawn: draw.hashes ?? {}, before: note.seen, faulted: [] }).open, had = new Set(Object.keys(note.seen).map(screenIn));
  return screens.map(s => s.id).filter(id => (note.pages?.[id] && draw.pages?.[id] !== note.pages[id])
    || ((had.has(id) || note.screens?.includes(id) === false) && fresh.some(p => screenIn(p) === id)));
}

// What a design step reads besides the ticket. The review and the final pass: what to open. The first review and the final pass take
// the whole change area; a review of a redraw takes what the faults and the changes touched. From the second round of the run also the
// faults the newest earlier rounds named, read from the stored `design-fail:` notes, whatever their direction was called (live,
// 2026-12-29: a drawing got a new direction name nearly every round though its layout stayed). The build and the check of the built
// page: the minor faults of the review that passed.
// A redesign changes the layout on purpose, so the reviewer's rule that a drawing is visibly today's screen does not hold for it.
const REDESIGN_REVIEW = "This ticket is a redesign: a new layout, order or navigation is what it asks for. That a drawing no longer looks like today's saved page is no fault. "
  + "Judge instead that it keeps the app's own colours, type, parts and real content, and that nothing today's screen can do is lost without a reason.";
const EARLIER_MAX = 5;
export function roundWords(db, run, step, outputs = {}) {
  if (step === 'match') {
    const minor = list(outputs.seal?.minor);
    return minor.length ? `The review of the drawing named these minor faults and texts to measure, check each in the built page:\n${minor.map(m => `- ${m}`).join('\n')}\n` : '';
  }
  if (step === 'build' || step === 'match') {
    const minor = list(outputs.seal?.minor);
    const say = step === 'build' ? 'The review passed with minor faults, fix these while you build' : 'The review of the drawing named these minor faults and texts to measure, check each in the built page';
    return minor.length ? `${say}:\n${minor.map(m => `- ${m}`).join('\n')}\n` : '';
  }
  if ((step !== 'review' && step !== 'final') || !db?.entries) return '';
  const ticket = db.run(run)?.ticket, failed = failedReviews(db, run, ticket), newest = failed.at(-1);
  const { screens, area } = areaFor(outputs), hashes = partOf(outputs, 'draw').hashes ?? {};
  // Only a redraw that the newest failed review alone sent back, each fault with its screen, is scoped: a drop, a fault that names no
  // screen or the owner's later words open everything.
  const sent = step === 'review' && Object.keys(hashes).length ? redrawOf(db, run, ticket) : null;
  const scope = reviewScope({ area, screens, drawn: hashes, before: sent?.screens && !sent.drop ? sent.seen : null, faulted: sent?.screens ?? null });
  const changed = changedSince(outputs, newest);
  const earlier = failed.slice(-EARLIER_MAX).map(e => e.text);
  return [
    changed.length && `Screens changed since the last failed review: ${changed.join(', ')}.`,
    redesigns(db.ticket?.(ticket)) && REDESIGN_REVIEW,
    scopeWords({ area, scope, last: step === 'final' }),
    earlier.length && `Earlier rounds named these faults. Check that each one that still applies to this drawing is fixed, then look for faults the redraw caused:\n${earlier.map(t => `- ${t}`).join('\n')}`,
  ].filter(Boolean).join('\n') + '\n';
}

// A required check that could not run stops the pass and is no fault of the drawing: the error is final, so nothing goes back to
// the draw step. The agent adapter already runs such a step again (adapters/agent/cli.mjs), so this holds for what got past it.
// A pass that failed and names a fault is a verdict all the same: the drawing goes back now, and the next round runs every check.
export const foundFault = d => d?.pass === false && [d.faults ?? []].flat().filter(Boolean).length > 0;
export function refuseNotRun(outputs, steps) {
  const lack = steps.flatMap(step => {
    if (foundFault(partOf(outputs, step))) return [];
    const named = partOf(outputs, step).notRun;
    const helpers = Array.isArray(outputs?.[step]?.helpers) ? outputs[step].helpers : [];
    return [...(Array.isArray(named) ? named : named ? [named] : []).map(n => `${step}: ${String(n)}`),
      ...helpers.filter(h => !h?.optional && h?.state !== 'done' && h?.state !== 'kept').map(h => `${step}: ${h?.id} (${h?.state})`)];
  });
  if (lack.length) throw refusal(`required check not run: ${lack.join(', ')}`);
}
const refusal = message => Object.assign(new Error(message), { kind: 'fatal', final: true });

// The hashes of the pictures a pass reviewed, as { path: hash }. The draw step's own hash wins: it is the file the reviewer saw.
function coveredBy(db, { outputs, dir }, reviewed) {
  const hashes = partOf(outputs, 'draw').hashes ?? {};
  return Object.fromEntries(list(reviewed).map(p => [p, hashes[p] ?? (dir ? keep(db, dir, p)?.hash : null)]).filter(([, h]) => h));
}

// A failed review goes back to the draw step, with a note that names the faults and their screens. After DROP_AFTER failed reviews
// of one direction the send-back says to drop it, unless the owner has answered a look question of this ticket: then the layout he
// saw stays. `held`: the pass itself found nothing, the engine sends the drawing back, so what was reviewed stays covered.
function sendBack(db, { outputs, ticket, run, dir }, why, faults = [], reviewed = [], held = false) {
  const direction = String(partOf(outputs, 'draw').direction ?? partOf(outputs, 'review').direction ?? 'direction').slice(0, 60);
  const notes = () => failedReviews(db, run, ticket.id);
  const key = `design-fail:${run}:${direction}`;
  const n = db.entries(ticket.id, 'note').filter(e => String(e.key).startsWith(`${key}:`)).length + 1;
  const last = lastLook(db, ticket.id), saw = !!last && !last.q.approval && last.a.body?.note !== DECIDED;
  const screens = faults.length && faults.every(f => f.screen) ? [...new Set(faults.map(f => f.screen))] : null;
  const drop = n >= DROP_AFTER && !saw;
  // A picture with a fault is not covered, though a pass saw it: sent again unchanged it needs a new review.
  const clean = new Set(screensOf(outputs).map(s => s.id).filter(id => screens && !screens.includes(id)));
  const seen = Object.fromEntries(Object.entries({ ...carried(notes().at(-1)), ...coveredBy(db, { outputs, dir }, reviewed) }).filter(([p]) => held || clean.has(screenIn(p))));
  db.addEntry({ ticket: ticket.id, kind: 'note', key: `${key}:${n}`, body: { text: `Design review ${n} of direction "${direction}" failed: ${why}`,
    direction, round: notes().length + 1, faults, ...(screens && { screens }), ...(drop && { drop: true }), seen, pages: { ...partOf(outputs, 'draw').pages } } });
  let msg = n < DROP_AFTER ? `The review failed (${why}). Fix every fault it names, draw again, and the review runs again on a fresh agent.`
    : saw ? `The review failed ${n} times for the direction "${direction}": ${why}. Fix every fault it names and keep the layout the owner saw, then the review runs again on a fresh agent.`
      : `The review failed ${n} times for the direction "${direction}": ${why}. Drop this direction. Draw a new idea under a new direction name, then the review runs again on a fresh agent.`;
  // The same session edits what is faulty: a redraw of the rest would only need a new review. It reads this message and not the drawing's
  // first instruction, so the capture command is named each time (live, 2026-12-29: pictures taken by hand were cut at the window's end).
  if (screens && !drop) msg += ` Edit only these screens: ${screens.join(', ')}. Leave every other screen as it is.`;
  if (!drop && screensOf(outputs).length) msg += ' Then run the capture command again: it retakes only what changed. Take no picture another way.';
  throw Object.assign(new Error(msg), { reask: msg });
}

// The verdict of one pass: sent back to draw unless it passed and names a reviewed picture.
function passOf(db, at, step) {
  const d = partOf(at.outputs, step), faults = faultsOf(d.faults, at.outputs);
  // A requirement the reviewer found unmet is a fault, whatever it wrote in `pass` and whatever else it named.
  const unmet = unmetOf(areaFor(at.outputs).area, d.checked);
  faults.push(...unmet.map(r => ({ screen: null, text: `requirement ${r.n} is not met: ${r.text}` })));
  if (d.pass !== true || unmet.length) sendBack(db, at, faults.map(faultLine).join('; ') || 'it did not pass', faults, d.reviewed);
  if (!list(d.reviewed).length) sendBack(db, at, 'it names no picture it reviewed', [], [], true);
  return d;
}

export function judgeReview(db, { outputs, ticket, run }) {
  refuseNotRun(outputs, ['review']);
  passOf(db, { outputs, ticket, run }, 'review');
  return 'the review passed';
}

// What sent the drawing back, for its helpers: undefined when nothing did (the first drawing), the newest failed review's note body
// when that review is the newest send-back, and null when something else is (the owner's later words): then every screen is open to
// change and the step's own agent does it alone.
export function redrawOf(db, run, ticket) {
  const notes = db.entries(ticket, 'note').filter(e => String(e.key).startsWith(`design-fail:${run}:`));
  const owner = [`n:${ticket}:`, `look-change:${ticket}:`, `answer:${ticket}:`, `changed:${run}:`], redo = `redo:${run}:`;
  const sent = db.entries(ticket, 'instruction').filter(e => [redo, ...owner].some(p => String(e.key).startsWith(p)));
  if (!notes.length) return sent.some(e => String(e.key).startsWith(`look-change:`) && e.at >= (db.run(run)?.started ?? 0)) ? null : undefined;
  const last = sent.map(e => ({ e, seq: db.entrySeq(e.key) })).sort((a, b) => a.seq - b.seq).at(-1)?.e;
  const step = String(last?.key).startsWith(redo) ? String(last.key).slice(redo.length).split(':')[0].split('/').pop() : null;
  return step === 'judged' || step === 'seal' ? notes.at(-1).body : null;
}

// What a working step reads when it must start in a new session (its session is on another machine or gone): where the work stands.
export function workHandover(db, run, ticket, outputs, step) {
  if (step === 'brief') return '';
  const note = failedReviews(db, run, ticket).at(-1), passed = !!outputs?.seal?.pass;
  const { screens, area } = areaFor(outputs);
  // A redraw clears the draw step's output, so the newest note stands in for what it held.
  const direction = partOf(outputs, 'draw').direction ?? note?.direction;
  const seen = carried(note);
  const standing = passed ? outputs.seal.sealed?.length ?? 0
    : reviewScope({ area, screens, drawn: partOf(outputs, 'draw').hashes ?? seen, before: seen, faulted: note?.screens ?? null }).standing.length;
  const faults = passed ? [] : (note?.faults ?? []).map(faultLine);
  const edit = !passed && note && (note.drop ? 'That direction is dropped: draw a new idea under a new direction name.'
    : note.screens ? `Screens to edit: ${note.screens.join(', ')}. Leave every other screen as it is.` : '');
  return [
    'An earlier session did the work of this design run so far. Go on from its files; do not start over.',
    direction && `Direction: "${String(direction).slice(0, 60)}".`,
    'The files of each screen are in .report/design/<screen id>/.',
    faults.length && `The newest failed review named these faults:\n${faults.slice(0, 12).map(f => `- ${f.slice(0, 300)}`).join('\n')}${faults.length > 12 ? `\n(${faults.length - 12} more)` : ''}`,
    edit,
    standing && `${standing} reviewed pictures stand.`,
    area.changes.length && `Changed screens: ${area.changes.map(c => c.screen).join(', ')}.`,
    area.affects.length && `Affected screens: ${area.affects.map(a => a.screen).join(', ')}.`,
  ].filter(Boolean).join('\n') + '\n';
}

export const lastPass = runbook => (runbook?.steps?.some(s => s.id === 'final') ? 'final' : 'review');
// The drawn pictures that no pass covers: not the last one, not the review before it, and not an earlier review whose cover still holds.
export function uncoveredOf(db, { dir, outputs, ticket, run }, last) {
  const hash = p => keep(db, dir, p)?.hash ?? null;
  const covered = new Set([...list(partOf(outputs, last).reviewed).map(hash), ...Object.values(carried(failedReviews(db, run, ticket.id).at(-1))),
    ...Object.values(coveredBy(db, { outputs, dir }, partOf(outputs, 'review').reviewed))]);
  return list(partOf(outputs, 'draw').pictures).filter(p => { const h = hash(p); return !h || !covered.has(h); });
}

// The seal: the engine hashes the pictures the passes cover. The last pass (the final pass where the runbook has one) must have run
// and passed. A picture is covered when that pass reviewed it, or an earlier pass of this run since the last drop: a reused picture
// stays covered. A pass that failed, a picture no pass covered, or one whose page changed after it was taken goes back to the draw step.
export function sealReview(db, { dir, outputs, ticket, run, runbook }) {
  const last = lastPass(runbook);
  if (last === 'final' && (!outputs?.final || outputs.final.skipped)) throw refusal('the final pass over all screens did not run, so nothing is sealed');
  const passes = [...new Set(['review', last])];
  refuseNotRun(outputs, passes);
  const at = { outputs, ticket, run, dir }, rev = passOf(db, at, last);
  const draw = partOf(outputs, 'draw');
  const direction = String(draw.direction ?? rev.direction ?? 'direction').slice(0, 60);
  const back = why => sendBack(db, at, why, [], rev.reviewed, true);
  const drawn = list(draw.pictures), reviewed = list(rev.reviewed);
  const hash = p => keep(db, dir, p)?.hash ?? null;
  const reviewedHash = reviewed.map(hash), drawnHash = drawn.map(hash);
  const gone = reviewed.filter((_, i) => !reviewedHash[i]);
  if (gone.length) return back(`these reviewed pictures are not kept files: ${gone.join(', ')}`);
  const stale = stalePictures(dir, outputs, drawn);
  if (stale.length) return back(`the page or style of these pictures changed after they were taken: ${stale.join(', ')}. Run the capture command again: it retakes only what changed`);
  const uncovered = uncoveredOf(db, at, last);
  if (uncovered.length) return back(`the review did not cover: ${uncovered.join(', ')}`);
  const rounds = failedReviews(db, run, ticket.id).length + 1;
  const minor = [...new Set(passes.flatMap(s => faultLines(partOf(outputs, s).minor, outputs)))];
  // The last pass answers every requirement; what it left for later is told to the owner.
  const later = laterOf(areaFor(outputs).area, rev.checked).map(r => r.text);
  const names = [...reviewed, ...drawn].map(p => String(p).split(/[\\/]/).pop());
  return { pass: true, sealed: [...new Set([...reviewedHash, ...drawnHash])], names: [...new Set(names)], direction, rounds, minor, ...(later.length && { later }) };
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
  const out = [...briefFaults(o, { page: true }), ...boardFaults(o)];
  const faults = faultLines(rev.faults, o);
  if (rev.pass !== true) out.push(`the review by a fresh agent did not pass${faults.length ? `: ${faults.join('; ')}` : ''}`);
  return out;
}
export const PAGE_METHOD_BACK = faults => `The build changes a page, and the design method did not hold: ${faults.join('; ')}. Fix every fault, then the review runs again on a fresh agent.`;
