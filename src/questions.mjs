// Questions over many rounds. An answer is a choice, free text, or both. Words are never matched to the offered choices:
// an answer names a choice only when it is that choice exactly (its label); any other words are a free-text answer.
// No timers: a question stays open until it is answered. A ticket has at most one open question.
import { answered as npmAnswered } from './npm-setup.mjs';
import { isTestTicket } from './test-ticket.mjs';
import { answered as notNowAnswered } from './not-now.mjs';
import { startFollow } from './live-follow.mjs';
import { approvalKey, protectedOnly, refusal, refusalLines, KEY_SHAPES, inCommit } from './screen.mjs';
import { LAND_MARK } from './landing-step.mjs';
import { PUSH_TRIES } from './policy.mjs';
import { OPEN_RUN, stageFacts, stageOf, holdsNoWork, CLOSED_TICKET, CLOSED_STAGE } from './stage.mjs';
import { choiceFaults, engineAct, promisesFact, skipsCheck } from './choice-rules.mjs';
import { time } from './until.mjs';
import { chatLines } from './question-chat.mjs';
import { documentsOf, documentUrl, textOf, versioned, nameVersion } from './documents.mjs';
import { pageUrl, pageName } from './pages.mjs';
import { holdsOf } from './holds.mjs';
import { streamOf } from './lanes.mjs';
import { oldConflict, REBASE_TEXT, MERGE_TEXT } from './error-kind.mjs';
import { placeOf, commandFaults, READY_COMMANDS } from './command-place.mjs';
import { reEscape } from './text.mjs';
import { sizeFields } from './image-size.mjs';

// The owner's classes: only a question of one of these reaches him ('other' is settled by the engine, settleChoice below).
// 'owner' is a call that is his by its kind: a pick of findings, a plan or report approval, keep or stop a late watch, a hand step.
const CLASSES = ['money', 'client data', 'brand', 'security', 'accounts', 'deletion', 'release', 'owner', 'other'];
export const classOf = (c, classes = CLASSES) => (classes.includes(c) ? c : 'other');

// A question is read by a person, so its text is kept readable: no run of spaces, at most 24 lines and 4000
// characters. A line is never cut (the page wraps it, and a command in it must stay whole); the cap drops whole lines from the end.
// Text that is mostly symbols (a pasted diff or markup) is refused: the writer must say what it asks in plain words. Each command the
// owner must run goes in the `commands` list, stored as written.
export const QUESTION_LINES = 24, QUESTION_CHARS = 4000;
// The commands a question asks the owner to run: a list, one entry per command, each stored as written and never joined with &&.
export function commandsOf({ commands = null } = {}) {
  return (Array.isArray(commands) ? commands : []).map(c => String(c ?? '').replace(/\r/g, '').replace(/^\n+|\s+$/g, '')).filter(c => c.trim());
}
// The title is a plain sentence: a command it repeats, and a code fence, are taken out of it.
// Where a question's commands can run: stored when it is asked, and read again from the stored commands when the card opens and when the owner presses.
export function whereOf({ commands = null, commandFacts = null } = {}, env = {}) {
  const { place, reason, machine, runnable, back } = placeOf(commandsOf({ commands }), commandFacts, env);
  return { place, reason, machine, runnable, ...(back ? { back: true } : {}), ...(commandFacts && typeof commandFacts === 'object' ? { facts: commandFacts } : {}) };
}

export function plainTitle(text, commands) {
  let t = String(text ?? '').replace(/```[a-z]*\n?([\s\S]*?)```/g, ' ').replace(/`([^`]+)`/g, (m, c) => (commands.includes(c.trim()) ? ' ' : m));
  for (const c of commands) t = t.split(c).join(' ');
  return t.replace(/[ \t]+/g, ' ').replace(/\s*:\s*$/gm, '.').trim();
}
export function tidyQuestion(text) {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  const letters = (raw.match(/\p{L}/gu) ?? []).length;
  if (raw.length >= 20 && letters < raw.replace(/\s/g, '').length * 0.5)
    throw Object.assign(new Error('a question must be plain words that say what it asks, not pasted code or markup'), { kind: 'fatal' });
  const lines = raw.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
  const kept = [];
  let size = 0;
  for (const l of lines) { if (kept.length >= QUESTION_LINES || size + l.length + 1 > QUESTION_CHARS) break; kept.push(l); size += l.length + 1; }
  if (!kept.length && lines.length) kept.push(lines[0]); // one very long line is kept whole, never cut
  if (lines.length > kept.length) kept.push(`...and ${lines.length - kept.length} more`);
  return kept.join('\n');
}

// A question is a short title and a body: `text` is one whole question of at most TITLE_CHARS on one line,
// `body` the detail (what is asked, why, and what each answer changes). A title is never cut and never ends in "...".
export const TITLE_CHARS = 120;
const oneLine = t => String(t ?? '').trim().replace(/[ \t]+/g, ' ');
export const fitsTitle = t => { const s = oneLine(t); return s.length > 0 && s.length <= TITLE_CHARS && !s.includes('\n'); };
// The faults of an agent's title, for the one reask: too long, more than one line, or not a question.
export function titleFaults(text) {
  const s = oneLine(text);
  return [s.length > TITLE_CHARS && `the title has ${s.length} characters, more than ${TITLE_CHARS}`, s.includes('\n') && 'the title has more than one line',
    !s.endsWith('?') && 'the title is not a question'].filter(Boolean);
}
// An agent's question is read at a glance (owner, 2026-12-19: "it should be simple, direct, factual, so should the body copy be").
export const BODY_WORDS = 90, BODY_LINES = 6, SENTENCE_WORDS = 22;
// A commit hash or fingerprint, whole or shortened: it means nothing to the reader.
const HASH = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b|\b[0-9a-f]{4,}(?:…|\.{3})[0-9a-f]{4,}\b/i;
const words = t => t.split(/\s+/).filter(Boolean).length;
export function readingFaults({ text = '', body = '' } = {}) {
  const b = String(body ?? '').trim(), lines = b.split('\n').map(l => l.trim()).filter(Boolean);
  const longest = Math.max(0, ...lines.flatMap(l => l.split(/(?<=[.?!])\s+/)).map(words));
  return [words(b) > BODY_WORDS && `the body has ${words(b)} words, more than ${BODY_WORDS}`,
    lines.length > BODY_LINES && `the body has ${lines.length} lines, more than ${BODY_LINES}`,
    longest > SENTENCE_WORDS && `a body sentence has ${longest} words, more than ${SENTENCE_WORDS}`,
    HASH.test(`${text}\n${b}`) && 'the title or body shows a hash or fingerprint: name the thing in words and keep the hash in the evidence'].filter(Boolean);
}
// The faults of a question that send it back once: its body and its commands.
export const askFaults = q => [...readingFaults(q), ...commandFaults(commandsOf(q))];
export const PLAIN_ASK = 'Write it for someone who has not read the work: simple, direct, factual. One fact to a line: what happened, then what each answer changes.';
export const ASK_TITLE = faults => `Your question was refused: ${faults.join('; ')}. Give "result" as one short, whole question of at most ${TITLE_CHARS} characters (the title), and "body" as at most ${BODY_LINES} short lines and ${BODY_WORDS} words. ${PLAIN_ASK} ${READY_COMMANDS} Send the whole RESULT line again.`;
// An engine question: its whole words when they fit as a title, else the short ask as the title and the whole words in the body.
export function titleBody(whole, short, body = '') {
  const detail = String(body ?? '').trim();
  if (fitsTitle(whole)) return { text: oneLine(whole), ...(detail ? { body: detail } : {}) };
  return { text: short, body: [String(whole).trim(), detail].filter(Boolean).join('\n') };
}
// An agent's question that is still too long after its reask is split at a sentence: the first whole question that fits is the
// title (else the first sentence that fits), and the rest goes before the body. With no sentence that fits, the title asks for an
// answer to the body, which holds all the words. `asked` keeps the whole words, for the agent that reads the answer.
export const ANSWER_BELOW = 'What is your answer to the question below?';
export function titled(q) {
  const cmds = commandsOf(q);
  const whole = tidyQuestion(cmds.length ? plainTitle(q.text, cmds) : q.text);
  if (fitsTitle(whole)) return q;
  const parts = whole.split(/\n|(?<=[.?!])\s+(?=[A-Z("'])/).map(p => p.trim()).filter(Boolean);
  const fit = parts.findIndex(p => p.endsWith('?') && p.length <= TITLE_CHARS);
  const at = fit >= 0 ? fit : parts.findIndex(p => p.length <= TITLE_CHARS);
  const rest = at >= 0 ? parts.filter((p, i) => i !== at).join(' ') : whole;
  const body = [rest, q.body].filter(x => typeof x === 'string' && x.trim()).join('\n');
  return { ...q, text: at >= 0 ? parts[at] : ANSWER_BELOW, asked: whole, ...(body ? { body } : {}) };
}

// A bare ask, with no recommendation or no evidence, is refused. While one is open, a new ask adds nothing and returns the open round;
// a repeat of the one he answered, on the same state, adds nothing and returns that answered round (the store refuses it, src/db.mjs).
// cap: the question an outcome asks at its review round cap; its answer starts the round count again.
// screen: the approval key of an outbound screen stop; its answer approves those lines only.
// quoted: the engine wrote the question and its text quotes other words (an error, a title); `choiceFaults` does not read it.
// reports: the raw reports under a watch question (src/watch.mjs), kept apart from its body so the app can fold them away.
// A pick, screen, approval or round-cap question is the engine's own too. Any other must give one choice for each thing.
export function ask(db, ticket, { text, choices = [], suggestion = null, undoable = false, needsOwner = false, evidence = null, attachments = [], cap = false, screen = null, approval = null, multi = false, picks = null, quoted = false, asked = null, body = null, code = null, commands = null, commandFacts = null, commandEnv = null, watch = null, missed = null, status = null, change = null, reports = null, page = null, preview = null, changes = null, cause = null, need = null, npm = null, class: cls, classes }) {
  const unneeded = needFault(need);
  if (unneeded) throw Object.assign(new Error(`a question needs its need: ${unneeded}`), { kind: 'fatal' });
  const detail = typeof body === 'string' ? body.replace(/\r/g, '').trim().slice(0, QUESTION_CHARS) : '';
  const cmds = commandsOf({ commands });
  if (cmds.length) text = plainTitle(text, cmds);
  // `visible` and `shows` are the picture check's words, not the question's, and an address past the schema's limit is no picture: either one
  // would fail the schema and the run, so the question is stored without it.
  const fits = image => typeof image === 'string' && image.length > 0 && image.length <= 1_500_000;
  let typed = choices.map(c => (typeof c === 'string' ? { label: c } : c && (({ visible, shows, image, images, ...kept }) => {
    const shots = Array.isArray(images) ? images.filter(x => fits(x?.image)).slice(0, 20).map(x => ({ label: String(x.label ?? '').trim().slice(0, 80), image: x.image })) : [];
    return { ...kept, ...(fits(image) ? { image } : {}), ...(shots.length ? { images: shots } : {}) };
  })(c)));
  // The open-question check and the new question are one transaction: two asks at once make one question.
  return db.tx(() => {
    const open = db.openQuestion(ticket);
    // A question that holds no work (holdsNoWork) gives way to any other question: that one holds the work, and runs go on while the
    // first waits, so a run's own question must not be lost to it. A watcher's missed-look alarm comes again for the same gap only if no
    // good look follows.
    if (holdsNoWork(open?.body)) {
      db.addEntry({ ticket, kind: 'note', round: open.round, key: `settled:${ticket}:${open.round}`, body: { text: `Question ${open.round} is closed with no answer needed: a newer question replaces it.` } });
    } else if (open) return open.round;
    if (!suggestion || !(Array.isArray(evidence) ? evidence.length : evidence))
      throw Object.assign(new Error('a question needs a recommendation and its evidence'), { kind: 'fatal' });
    const faults = picks || screen || approval || cap || watch || missed || status || quoted ? [] : choiceFaults({ text: asked ?? text, choices: typed, multi, report: documentsOf({ attachments }).length > 0 });
    if (faults.length) throw Object.assign(new Error(`the question is refused: ${faults.join('; ')}`), { kind: 'fatal' });
    const round = db.entries(ticket, 'question').length + 1;
    const follows = followsOf(db, ticket, picturesOf({ choices: typed, attachments }));
    // A plan or report gets its version, and the question and its approve choices name it (src/documents.mjs).
    attachments = versioned(db, ticket, stamped(db, attachments), change);
    ({ text, choices: typed, suggestion } = nameVersion({ text, choices: typed, suggestion }, attachments));
    if (!db.addEntry({ ticket, kind: 'question', round, body: { text: tidyQuestion(text), choices: typed, class: classOf(cls, classes), suggestion, ...(undoable === true ? { undoable: true } : {}), ...(needsOwner === true ? { needsOwner: true } : {}), evidence, attachments, ...(cap ? { cap: true } : {}), ...(watch ? { watch } : {}), ...(missed ? { missed } : {}), ...(status ? { status } : {}), ...(multi ? { multi: true } : {}), ...(picks ? { picks } : {}), ...(cause ? { cause } : {}), need: needOf(need), ...(showsDesign(typed, attachments, page, preview) ? { look: true } : {}), ...(npm?.package ? { npm } : {}), ...(asked ? { asked } : {}), ...(follows ? { follows } : {}), ...(detail ? { body: detail } : {}), ...(Array.isArray(code) && code.length ? { code } : {}), ...(Array.isArray(reports) && reports.length ? { reports: reports.slice(0, 50).map(r => String(r).slice(0, QUESTION_CHARS)) } : {}), ...(cmds.length ? { commands: cmds, where: whereOf({ commands: cmds, commandFacts }, commandEnv ?? {}) } : {}), ...(screen ? { screen } : {}), ...(approval ? { approval } : {}), ...(page?.id ? { page } : {}), ...(preview?.commit ? { preview: { commit: preview.commit } } : {}), ...(Array.isArray(changes) && changes.length ? { changes } : {}) }, key: `q:${ticket}:${round}` })) return round - 1;
    if (page?.id) pageName(db, ticket, page); // the page's readable address is kept with the question
    db.refreshStage(ticket);
    return round;
  });
}

// The stored file of each attachment, read once now with the question (never on a read of the list): `bytes`, and `width` and `height` of a
// picture. A file whose hash looks real and is not stored refuses the question, so nothing is announced that a page cannot load.
const REAL_HASH = /^[0-9a-f]{64}$/;
export function stamped(db, attachments = []) {
  return attachments.map(a => {
    if (!a?.hash || !REAL_HASH.test(a.hash)) return a;
    let data = null;
    try { data = db.blob(a.hash)?.data; } catch { /* a lost file is the same as a missing one */ }
    if (!data) throw Object.assign(new Error(`the question is refused: its file ${a.name ?? a.hash} is not stored`), { kind: 'fatal' });
    return { ...a, ...sizeFields(data) };
  });
}

// A follow-up holds the pictures of the question it follows (owner, 2026-12-18: "the images should still be accessible from that
// follow up question screen"). After he answers a pictured question with words, the next question on the ticket, whoever asks it,
// carries those pictures with their captions, the question he answered and his words, so the page shows "You asked: ..." above the
// reply. His words on that one carry them on; a newer picture with the same caption (the same screen) replaces the older one.
export const FOLLOW_PICTURES = 20;
// The pictures a question shows, each with its caption: a choice's picture under its label, each screen of a choice under "label:
// screen", and each other attached picture under its title or file name. A picture named by its attached file becomes the kept file,
// since the follow-up does not hold that attachment.
export function picturesOf(body = {}) {
  const files = (body.attachments ?? []).filter(a => a?.hash && String(a.type).startsWith('image/'));
  const kept = image => files.find(a => a.name === image)?.hash ?? image;
  const shown = (body.choices ?? []).flatMap(c => {
    const said = c?.description ? { description: c.description } : {};
    return [...(c?.image ? [{ caption: c.label, ...said, image: kept(c.image) }] : []),
      ...(c?.images ?? []).map(x => ({ caption: x.label ? `${c.label}: ${x.label}` : c.label, ...said, image: kept(x.image) }))];
  });
  const used = new Set(shown.map(p => p.image));
  return [...shown, ...files.filter(a => !used.has(a.hash)).map(a => ({ caption: a.title ?? a.name, image: a.hash }))];
}
// own: the pictures the new question shows itself. With some, the earlier ones come after them and say in their caption that they are
// from the earlier round; a picture the new question shows again is not repeated. With none, they join as they were.
export const EARLIER = 'Earlier round: ';
function followsOf(db, ticket, own = []) {
  const prev = db.entries(ticket, 'question').at(-1);
  const a = prev && db.entries(ticket, 'answer').find(x => x.round === prev.round);
  // An answer with a note was written by the engine or another session, never the owner: it is not his last words.
  const said = a && !a.body?.note && String(a.body?.text ?? '').trim();
  if (!said) return null;
  const was = [...(prev.body.follows?.pictures ?? []), ...picturesOf(prev.body)];
  const shown = new Set(own.map(p => p.image));
  const earlier = own.length ? was.filter(p => !shown.has(p.image)).map(p => (p.caption?.startsWith(EARLIER) ? p : { ...p, caption: `${EARLIER}${p.caption ?? ''}` })) : was;
  const pictures = [...new Map(earlier.map(p => [p.caption, p])).values()].slice(-FOLLOW_PICTURES);
  return pictures.length ? { round: prev.round, asked: prev.body.text, said: said.slice(0, QUESTION_CHARS), pictures } : null;
}

// Only his calls reach him (owner ticket, 2026-12-20). A question of class 'other' is not posted: the engine takes the choice that
// needs nothing from the owner and can be undone (marked `undoable`, and not `needsOwner`): the suggestion when it is both, else the
// first choice that is. A question with no such choice, a command for him to run, a report or plan, or one of the engine's own checks
// (a pick, screen, approval, round cap, watch, status) still goes to him. Returns { choice, why }, or null when he is asked.
// A choice that names an act of the engine on the branch ("the engine resets the branch") is never taken: a decision is stored and
// read by the build, and no code does the act (live, 2026-12-22: taken twice on one ticket, and nothing reset the branch).
export function settleChoice(q = {}, classes) {
  if (classOf(q.class, classes) !== 'other' || skipsCheck(q)) return null;
  // The look of a design run is his, whatever class the run gave it: only his yes ends the ask step, so a decision here is asked again.
  if (q.look && /(?:^|\/)ask$/.test(q.need?.step ?? '')) return null;
  if (q.picks || q.screen || q.approval || q.cap || q.watch || q.missed || q.status || commandsOf(q).length || documentsOf(q).length) return null;
  const said = String(q.suggestion ?? '').trim();
  // With no choices the suggestion is the one call: it is taken only when the run marked it (the question's own `undoable`, and not
  // `needsOwner`). The run is sent back once before that, to mark it or to give choices (src/runner.mjs).
  if (!(q.choices ?? []).length)
    return said && q.undoable === true && q.needsOwner !== true && !engineAct(said) && !promisesFact(said) ? { choice: said.slice(0, 500), why: 'It is the suggestion, and the run marked it as needing nothing from the owner and as undoable.' } : null;
  const ok = (q.choices ?? []).filter(c => c && typeof c === 'object' && c.label && c.undoable === true && c.needsOwner !== true && !engineAct(c) && !promisesFact(c));
  if (!ok.length) return null;
  const named = ok.find(c => c.label.toLowerCase() === said.toLowerCase());
  return named ? { choice: named.label, why: 'It is the suggestion, it needs nothing from the owner, and it can be undone.' }
    : { choice: ok[0].label, why: `The suggestion${said ? ` (${said.slice(0, 200)})` : ''} needs the owner or cannot be undone; this is the first choice that needs nothing from the owner and can be undone.` };
}

// The engine's decision closes the question it just stored, unposted, the way his answer would: the run that waits on it goes on.
// The call and its reason go on the tracker ticket as a record, owed like an answer (repost sends it again until it lands).
export const DECIDED = 'decided by the engine';
function decide(db, ticket, round, { choice, why }) {
  const done = db.tx(() => {
    const q = db.openQuestion(ticket);
    if (q?.round !== round || !db.addEntry({ ticket, kind: 'decision', round, key: `decided:${ticket}:${round}`, body: { question: q.body.text, choice, why } })) return false;
    db.addEntry({ ticket, kind: 'answer', round, body: { choice, text: '', note: DECIDED }, key: `a:${ticket}:${round}` });
    db.kv(`${ANSWER_OWED}${ticket}:${round}`, '1');
    db.addEntry({ ticket, kind: 'instruction', key: `answer:${ticket}:${round}`, body: { text: `You asked: ${[q.body.text, q.body.body].filter(Boolean).join('\n')}\nThe engine decided: ${choice}. ${why}` } });
    db.refreshStage(ticket);
    return true;
  });
  if (done) db.wake();
  return done;
}

// A question shows a design when it carries a picture or a link to a page or a preview.
const showsDesign = (choices, attachments, page, preview) => !!(page?.id || preview?.commit || choices.some(c => c?.image || c?.images?.length) || (attachments ?? []).some(a => String(a?.type).startsWith('image/')));
export async function raise(db, ticket, q, adapters = {}, { base = '', classes } = {}) {
  const before = db.entries(ticket, 'question').length;
  const round = ask(db, ticket, { classes, ...q });
  if (round > before) await post(db, ticket, round, adapters, { base, classes });
  return round;
}

// Post a question that was just asked to the tracker and the chat, once, while it is open: an ask that returned a round it did not
// write (the open one, or the answered one it repeats) posts nothing. A failed post is owed, and repost sends it again.
// The one check before every post: a question outside the owner's classes that the engine can settle (settleChoice) is not posted;
// only the call and its reason go to the tracker ticket.
export async function post(db, ticket, round, { tracker, chat } = {}, { base = '', classes } = {}) {
  const q = db.openQuestion(ticket);
  // A run that asks again right after a decision of the engine got no answer it could use: the second round goes to the owner.
  const again = round > 1 && db.entries(ticket, 'decision').some(d => d.round === round - 1);
  const pick = q?.round === round && !again ? settleChoice(q.body, classes) : null;
  if (pick && decide(db, ticket, round, pick)) { if (tracker?.comment) await answerToTracker(db, `${ANSWER_OWED}${ticket}:${round}`, tracker); return; }
  if (q?.round !== round || !db.addEntry({ ticket, kind: 'note', round, key: `qp:${ticket}:${round}`, body: { posted: 'asked' } })) return;
  const text = questionText(ticket, round, q.body, base, holdsOf(db, ticket, round, { live: true }), q.body.page?.id ? pageName(db, ticket, q.body.page) : undefined);
  await Promise.allSettled([
    toTracker(db, ticket, round, { tracker, base }),
    chat?.post?.(`${ticket}: ${text}`),
  ]);
}

// The tracker post is owed while the question is open and no qt: entry records that it landed (a failed post, or a crash before it,
// leaves none, so repost posts it again; the stable key keeps a retry from posting twice). After PUSH_TRIES failures, or at once for a
// stop of the outbound screen (a retry cannot change it), one alarm says why the post is owed.
async function toTracker(db, ticket, round, { tracker, base = '' }) {
  if (!tracker?.comment) return;
  try {
    await tracker.comment(ticket, questionText(ticket, round, db.openQuestion(ticket).body, base, holdsOf(db, ticket, round, { live: true }), db.openQuestion(ticket).body.page?.id ? pageName(db, ticket, db.openQuestion(ticket).body.page) : undefined), `q:${ticket}:${round}`);
    db.addEntry({ ticket, kind: 'note', round, body: { posted: 'tracker' }, key: `qt:${ticket}:${round}` });
    db.clearAlarm(`question:${ticket}:${round}`);
  } catch (e) {
    // A request the tracker refuses (an argument error) is final: a retry sends the same request. Mark it settled, raise one alarm, stop.
    if (refusedRequest(e) && !e?.blocked) {
      db.addEntry({ ticket, kind: 'note', round, body: { posted: 'refused' }, key: `qt:${ticket}:${round}` });
      db.alarm({ key: `question:${ticket}:${round}`, ticket, text: `question ${round} is not posted to the tracker: the tracker refused it and it is not sent again: ${String(e?.message ?? e).slice(0, 300)}`, ...raised(e, 'question') });
      return;
    }
    const tries = db.alarm({ key: `qf:${ticket}:${round}` });
    if (tries >= PUSH_TRIES || e?.blocked || e?.kind === 'refused')
      db.alarm({ key: `question:${ticket}:${round}`, ticket, text: `question ${round} is not posted to the tracker${e?.blocked || e?.kind === 'refused' ? '' : ` after ${tries} tries`}: ${String(e?.message ?? e).slice(0, 300)}`, ...raised(e, 'question') });
  }
}

// skip: a ticket whose question is not posted now (one behind a stop sign); it is posted once the sign is off.
export async function repost(db, adapters, { base = '', skip = () => false } = {}) {
  if (!adapters?.tracker?.comment) return;
  for (const ticket of db.openQuestionIds()) {
    if (skip(ticket)) continue;
    const round = db.openQuestion(ticket)?.round;
    // A ticket that ended (closed or cancelled) owes its question no post: its alarm is out of date.
    if (round && CLOSED_TICKET.includes(db.ticket(ticket)?.intent)) { db.clearAlarm(`question:${ticket}:${round}`); db.clearAlarm(`qf:${ticket}:${round}`); continue; }
    if (round && !db.keyed(`qt:${ticket}:${round}`).length) await toTracker(db, ticket, round, { tracker: adapters.tracker, base });
  }
  for (const owed of db.kvKeys(ANSWER_OWED)) await answerToTracker(db, owed, adapters.tracker);
  for (const owed of db.kvKeys('retry-post:')) await retryToTracker(db, owed, adapters.tracker);
}

// The note that a failure question closed because the engine retries by rule (src/retry-close.mjs): one comment on the ticket, kept until it lands.
async function retryToTracker(db, owed, tracker) {
  const [ticket, round] = [owed.slice('retry-post:'.length, owed.lastIndexOf(':')), Number(owed.slice(owed.lastIndexOf(':') + 1))], t = db.ticket(ticket);
  if (!t || t.intent === 'cancelled' || db.offTracker(t)) return db.kvDelete(owed);
  try { await tracker.comment(ticket, `Question ${round} on ${ticket} is closed: the engine retries this by rule now. The step runs again.`, `retry-close:${ticket}:${round}`); db.kvDelete(owed); } catch (e) { if (refusedRequest(e)) db.kvDelete(owed); }
}

// Every answer (the app, chat, the API) goes to the tracker ticket as a comment under its question, as a record (owner, 2026-12-10:
// answers live in the engine; the tracker is never read for one). answer() marks it owed in its own transaction; repost sends it at the
// next tick and drops the mark when it lands, so a failed post or a restart sends it again and the stable key posts it once. The answer
// takes effect when it is stored: the post never holds it. After PUSH_TRIES failures, or at once for a stop of the outbound screen, one alarm.
// A cancelled ticket, or a draft with no tracker issue, is sent nothing. A request the tracker refuses (a 4xx or a validation
// error: a retry sends the same request) is final: the mark drops and one alarm says so (live: 2,000 tries at one every 10 s).
const ANSWER_OWED = 'answer-post:';
// The raise's own words for a refused call or a fault: a refusal is the owner's, a short fault is a wait (src/alarm-classes.mjs).
const raised = (e, call) => (e?.blocked || e?.kind === 'refused' || refusedRequest(e) ? { refused: { call, status: Number(e?.status) || 0 } } : { error: e });
const refusedRequest = e => { const s = Number(e?.status); return (s >= 400 && s < 500 && s !== 401 && s !== 429) || /validation error/i.test(String(e?.message ?? e)); };
async function answerToTracker(db, owed, tracker) {
  const [ticket, round] = [owed.slice(ANSWER_OWED.length, owed.lastIndexOf(':')), Number(owed.slice(owed.lastIndexOf(':') + 1))];
  const a = db.keyed(`a:${ticket}:${round}`).find(e => e.key === `a:${ticket}:${round}`);
  const t = db.ticket(ticket);
  if (!a || t?.intent === 'cancelled' || db.offTracker(t)) {
    db.kvDelete(owed); db.clearAlarm(`answer:${ticket}:${round}`); db.clearAlarm(`af:${ticket}:${round}`);
    return;
  }
  const said = (b => [b.choice, b.text].filter(Boolean).join(': '))(a.body ?? {});
  const d = a.body?.note === DECIDED && db.keyed(`decided:${ticket}:${round}`).find(e => e.key === `decided:${ticket}:${round}`)?.body;
  const text = d ? `The engine settled question ${round} on ${ticket} without asking you: ${d.question}\nIt took: ${d.choice}. ${d.why}`
    : `Answer to question ${round} on ${ticket}: ${said || '(no words)'}${a.body?.via === 'command' ? ' (sent with outcome-factory answer)' : ''}`;
  try {
    await tracker.comment(ticket, text, `a:${ticket}:${round}`);
    db.kvDelete(owed);
    db.clearAlarm(`answer:${ticket}:${round}`); db.clearAlarm(`af:${ticket}:${round}`);
  } catch (e) {
    if (refusedRequest(e)) {
      db.kvDelete(owed); db.clearAlarm(`af:${ticket}:${round}`);
      db.alarm({ key: `answer:${ticket}:${round}`, ticket, text: `the answer to question ${round} is not posted to the tracker: the tracker refused it and it is not sent again: ${String(e?.message ?? e).slice(0, 300)}`, ...raised(e, 'answer') });
      return;
    }
    const tries = db.alarm({ key: `af:${ticket}:${round}` });
    if (tries >= PUSH_TRIES || e?.blocked || e?.kind === 'refused')
      db.alarm({ key: `answer:${ticket}:${round}`, ticket, text: `the answer to question ${round} is not posted to the tracker${e?.blocked || e?.kind === 'refused' ? '' : ` after ${tries} tries`}: ${String(e?.message ?? e).slice(0, 300)}`, ...raised(e, 'answer') });
  }
}

// The engine's port when its address is its own machine's (the page opens there, with no token); null when the engine has no such address.
function pagePort(base) {
  try { const u = new URL(base); return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) ? u.port : null; } catch { return null; }
}

function questionText(ticket, round, { page = null, text, body = null, choices = [], suggestion = null, evidence = null, attachments = [], commands = null, class: cls }, base = '', holds = [], name = undefined) {
  return [`Question ${round} on ${ticket}: ${text}`, body ?? '',
    holds.length > 1 ? `Holds: ${holds.join(', ')}` : '',
    choices.length ? `Choices: ${choices.map(c => (c.description ? `${c.label} (${c.description})` : c.label)).join(' / ')}` : '',
    ...commandsOf({ commands }).map(c => `Command to run:\n\`\`\`\n${c}\n\`\`\``),
    cls ? `Class: ${cls}` : '',
    suggestion ? `Suggested: ${suggestion}` : '',
    ...[evidence ?? []].flat().map(e => `Evidence: ${e}`),
    page?.id && pagePort(base) !== null ? `Page: ${pageUrl(page, pagePort(base), name)}` : '',
    ...attachments.map(a => `${a.name ?? 'Attachment'}: ${documentUrl(a, base)}`),
    'Answer in the app.'].filter(Boolean).join('\n');
}

// Words that merely contain a choice name none: the answer's `choice` or its whole text must be the label. The one place this is read.
export function choiceOf(question, a) {
  const labels = (question?.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label)).filter(Boolean);
  const find = v => labels.find(l => l.toLowerCase() === String(v ?? '').toLowerCase().trim());
  return (a?.choice ? find(a.choice) : null) ?? find(a?.text ?? a?.note) ?? null;
}

// ---- The owner's words are never lost --------------------------------------------------------------------------------
// The words of an answer beside the choices: what is left of it once every offered label is taken out. '' when it only named choices.
const labelled = label => new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(label)}(?![\\p{L}\\p{N}])`, 'giu');
// Take every offered label out of a text, the longest first: the labels found, and what is left.
export function takeLabels(question, text) {
  const labels = (question?.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label)).filter(Boolean).sort((x, y) => y.length - x.length);
  const found = [];
  const rest = labels.reduce((t, l) => { const next = t.replace(labelled(l), ' '); if (next !== t) found.push(l); return next; }, text);
  return { found, rest };
}
export function wordsOf(question, a) {
  const said = [a?.choice && choiceOf(question, { choice: a.choice }) ? null : a?.choice, a?.text].map(v => String(v ?? '').trim()).filter(Boolean).join(' ');
  return /[\p{L}\p{N}]/u.test(takeLabels(question, said).rest) ? said : '';
}

// ---- Words beside a pick are read before the pick counts -----------------------------------------------------------------------
// A pick with "show it on the real page" is a change request, not the pick's go (two tickets ended done on one). The words are read
// once by a one-turn model call and the reading is kept; no reading means not approved.
const REFUSAL = /^(?:no\b|not\b|do not|don't|never|skip|none|reject|leave|keep the (?:current|old|present)\b)/i;
// A refusal that decides: the work is not wanted. "Skip", "Not now" and the like decide nothing and leave the ticket open.
export const DECLINES = /^(?!.*\b(?:now|yet|later|skip|sure)\b)(?:no\b(?!\s+(?:idea|opinion|preference|answer|rush))|do not\b|don't\b|never\b|reject|keep the (?:current|old|present)\b|leave (?:it|the)\b)/i;
// A choice with a picture of its own names a look ("No border"), so it is never a refusal.
export const refuses = (q, label, words = REFUSAL) => words.test(label) && !pictured({ choices: (q?.choices ?? []).filter(c => c?.label === label) });
// The picked choices that name a look: those with a picture of their own. "Neither" or "Show me more" names none.
export const looksOf = (q, labels) => labels.filter(l => pictured({ choices: (q?.choices ?? []).filter(c => c?.label === l) }));
// The looks that free words name, with or without the verb of the label: "approve look A" names "Build look A".
export const looksNamed = (q, words) => looksOf(q, (q?.choices ?? []).map(c => c?.label).filter(Boolean)).filter(l => {
  const bare = l.replace(/^(?:build|take|use|pick|choose|approve)\s+/i, '');
  return labelled(bare.length > 2 ? bare : l).test(words);
});
export const readKey = (ticket, round) => `look-read:${ticket}:${round}`;
const readingOf = (db, ticket, key) => db.entries(ticket, 'note').find(e => e.key === key)?.body?.read?.verdict ?? null;
// The words of an answer that still ask for something: none once they were read as agreement.
export const askedWords = (db, ticket, round, question, a) => readingOf(db, ticket, readKey(ticket, round)) === 'go' ? '' : wordsOf(question, a);

const READ = { go: 'as agreement with no change', change: 'as a change request', none: 'as deciding nothing' };
// 'go' (the words only agree), 'change' or 'none' (they decide nothing). A reply that is none of these is 'change', and is not kept.
// A call that fails is an outage: the step waits and reads again.
export async function readWords(db, ticket, key, { question, picked = [], words }, complete) {
  const kept = readingOf(db, ticket, key);
  if (kept) return kept;
  let said = '';
  try {
    said = String(await complete?.([`The owner was asked about how something looks: ${JSON.stringify(question ?? '')}`,
      `Picked: ${JSON.stringify(picked)}. Written by the owner: ${JSON.stringify(words)}`,
      'Reply with one word. GO: they agree, or remark on something else, and ask for no change. CHANGE: they ask for anything to be different, added, fixed, checked or shown again, or they doubt the look. NONE: they decide nothing (skip, later, not sure).'].join('\n'), {}) ?? '');
  } catch (e) { throw Object.assign(e, { kind: 'transient' }); }
  const verdict = /^\W*(go|change|none)\W*$/i.exec(said)?.[1].toLowerCase();
  if (!verdict) return 'change';
  db.addEntry({ ticket, kind: 'note', key, body: { text: `The owner's words were read ${READ[verdict]}: ${words.slice(0, 500)}`, read: { verdict } } });
  return verdict;
}

// A question about a look: it shows one. A brand call with nothing to see (a name) is not one. The merge question has its own reader (src/steps.mjs ownerYes).
const isLook = q => !q.picks && !q.screen && !q.cap && !!(pictured(q) || q.page || q.changes || (q.class === 'brand' && picturesOf(q).length));
export const lastLook = (db, id) => {
  const questions = db.entries(id, 'question');
  return db.entries(id, 'answer').map(a => {
    const asked = questions.findLast(x => x.round === a.round)?.body;
    return { a, q: asked && { ...asked, ...(db.questionView?.(id, a.round) ?? {}), need: asked.need, approval: asked.approval } };
  }).filter(({ q }) => q && (q.approval || isLook(q))).at(-1) ?? null;
};
// The words of the last look answer are read now, so the sync readers below know whether they agree.
export async function readLookWords(db, id, complete) {
  const last = lastLook(db, id);
  if (!last || last.q.approval) return;
  const { a, q } = last, words = wordsOf(q, a.body);
  if (words) await readWords(db, id, readKey(id, a.round), { question: q.text, picked: takeLabels(q, a.body?.choice ?? '').found, words }, complete);
}
// What the owner wrote to the engine on this ticket. A tracker comment instructs nothing (it is stored unread), so it is not one.
export const wroteOn = (db, id) => db.saidEntries(id).filter(e => e.key?.startsWith(`n:${id}:`) && (e.kind === 'instruction' || (e.kind === 'note' && e.body?.read)));
// ---- A review's pick is asked once ----------------------------------------------------------------
// One review for his look is several tickets: its highest ticket with the role owner-review, and everything under it.
function reviewOf(db, ticket) {
  let root = ticket;
  for (const seen = new Set([ticket.id]); ;) {
    const up = root.parent && !seen.has(root.parent) ? db.ticket(root.parent) : null;
    if (!up?.roles?.includes('owner-review')) break;
    seen.add(up.id); root = up;
  }
  const ids = [root.id];
  for (let i = 0; i < ids.length; i++) ids.push(...db.children(ids[i]).map(c => c.id).filter(c => !ids.includes(c)));
  return ids;
}

// The pick he already made on another ticket of this ticket's review: { ticket, said }, or null (a ticket's own repeats are
// settledFaults' and pickedYes' business). It is his latest decision there that was a pick
// of the offered choices. A later answer with words of its own asked for something else, so a new pick may follow it.
export function pickedBefore(db, id, { own = false } = {}) {
  const t = db.ticket(id);
  if (!t?.roles?.includes('owner-review') || t.roles.includes('audit-pick')) return null;
  const decided = reviewOf(db, t).flatMap(ticket => {
    const questions = db.entries(ticket, 'question');
    return db.entries(ticket, 'answer').flatMap(a => {
      const q = questions.findLast(x => x.round === a.round)?.body;
      if (!q || q.screen || q.approval || q.cap) return [];
      const shown = { ...q, ...(db.questionView?.(ticket, a.round) ?? {}) };
      if (wordsOf(shown, a.body)) return [{ at: a.at }];
      const { found } = takeLabels(shown, [a.body?.choice, a.body?.text].filter(Boolean).join(' '));
      return found.length && (shown.multi || shown.choices?.length >= 3) ? [{ at: a.at, ticket, said: found.join(', ') }] : [];
    });
  }).sort((x, y) => x.at - y.at).at(-1);
  return decided?.said && (own || decided.ticket !== id) ? { ticket: decided.ticket, said: decided.said } : null;
}

// A question that asks him which fixes, as a list to pick from.
export const asksWhichFixes = q => (q?.multi === true || q?.choices?.length >= 3)
  && /\b(?:which|pick|tick|choose)\b/i.test(q.text ?? '') && /\b(?:fix(?:es)?|changes?|findings?|faults?)\b/i.test(q.text ?? '');

export const pickClosed = (db, ticket, round) => db.entries(ticket, 'note').some(e => e.key === `settled:${ticket}:${round}`);

// An open pick that asks again what he already picked in the same review closes with a note, and its run goes on. No answer is
// written in his name. Safe to run at every start.
export function settleRepicks(db) {
  let settled = 0;
  for (const ticket of db.openQuestionIds()) {
    const q = db.openQuestion(ticket);
    const had = q.body?.picks?.length ? pickedBefore(db, ticket) : null;
    if (!had || !db.runsOf(ticket).some(r => r.state === 'waiting' && db.waitingStep(r.id)?.output?.picks?.round === q.round)) continue;
    db.addEntry({ ticket, kind: 'note', round: q.round, key: `settled:${ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: you already picked on ${had.ticket} (${had.said}).` } });
    db.refreshStage(ticket);
    settled++;
  }
  return settled;
}
export function settleUnneeded(db, ids = null) {
  const it = settleUnneededSteps(db, ids);
  for (let r = it.next(); ; r = it.next()) if (r.done) return r.value;
}

// The owner closed, cancelled or parked a ticket in the tracker: its open question closes with a note (no answer is written in his
// name) and the stage is read again, whatever the order of the ask and his move. A parked ticket's waiting run is withdrawn and the
// park lifts its earlier end, so it reads new; a later failure or ask raises a new question. The tracker showing back a Done or
// Canceled that the engine pushed itself is no change of his (see ownEnd). True when a question closed.
const SHOWN = { closed: 'done', cancelled: 'stopped' };
// The engine pushed this Done or Canceled itself: the stage the ticket showed when the question was asked (its last stage entry at or
// before the ask, a wait aside: the ask writes one) is that status, and a run's end wrote it (the first stage entry after a run ended
// done, or failed or stopped). A Canceled his own read wrote (no run ended just before it) is his move, even when the ask came after it.
function ownEnd(db, ticket, intent, q) {
  const stages = db.entries(ticket, 'stage');
  const i = stages.findLastIndex(e => e.at <= q.at && e.body?.stage !== 'waiting');
  if (stages[i]?.body.stage !== SHOWN[intent]) return false;
  const ends = intent === 'closed' ? ['done'] : ['failed', 'cancelled'];
  return db.runsOf(ticket).some(r => ends.includes(r.state) && r.ended != null && r.ended <= stages[i].at && !stages.slice(0, i).some(e => e.at >= r.ended));
}
// The cause to store on a run cancelled because the tracker stopped its ticket (a read, so the cancel is the engine's own act): a close is
// `ended`; a Canceled the engine pushed itself is `ended` too; a Canceled a person made is `person`, with the action recorded as an
// entry (key person:<run>) so the stop count can find it. Written once for a run.
export function trackerCause(db, run, intent) {
  if (intent !== 'cancelled' || ownEnd(db, run.ticket, intent, { at: Infinity })) return 'ended';
  db.addEntry({ ticket: run.ticket, kind: 'person', key: `person:${run.id}`, body: { text: 'A person cancelled the ticket in the tracker, so its run was stopped.', run: run.id, source: 'tracker' } });
  return 'person';
}
const MOVED = { closed: 'closed', cancelled: 'cancelled', held: 'parked' };
// Why a question can change nothing any more: the run that asked it ended, and the ticket is done or a run of the same job that
// started after it finished. A question its run still waits on, or that no run asked, stays open. Null when it stays.
export const asksRound = (o, round) => o?.asked === round || o?.picks?.round === round || o?.picks?.repoAsk?.round === round;
function overAsk(db, t, q) {
  const runs = db.runsOf(t.id);
  if (runs.some(r => OPEN_RUN.includes(r.state) && asksRound(db.waitingStep(r.id)?.output, q.round))) return null;
  const asker = runs.findLast(r => !OPEN_RUN.includes(r.state) && r.started <= q.at && db.runSteps(r.id).some(s => asksRound(s.output, q.round)));
  if (!asker) return null;
  if (stageOf(t, { ...stageFacts(db.raw, [t.id]).get(t.id), asked: false }) === 'done') return 'the ticket is done'; // its stage without this question
  return runs.some(r => r.job === asker.job && r.state === 'done' && r.started >= asker.started) ? 'a newer run of this step finished' : null;
}
// The tickets with a run that ended, kept in the read view until a run changes.
const endedRunTickets = db => {
  const read = () => new Set(db.runTickets({ ended: true }));
  return db.viewMemo ? db.viewMemo('endedRunTickets', ['runs'], read) : read();
};
// ---- A question lives only while its answer matters (OSS-4698) ---------------------------------------------------------
// Every ask gives `need`: a kind, and the ids that say what must stay true for the answer to matter. No flag is stored: `needEnded`
// reads the steps, blockers and tickets as they are now.
//   step: a failed or blocked step of the ticket ({ step: '<runbook>/<step>' }); holds while the ticket is open and no run of it has
//     passed, been sent back, redone or dropped that step since the ask. A run only withdrawn (order, pause, heat, a stop sign, age)
//     leaves the step as it was, so the need holds and the next run of the step waits on the same question.
//   blocker ({ blocker }), parked ({ tickets }), repository, stream, budget, billing: as each rule of src/unstick.mjs,
//     src/actions-budget.mjs and src/runner.mjs says.
//   ticket: only the ticket staying open (approvals, picks, the outbound screen, watcher findings). A step's own question never takes it.
export const NEEDS = ['step', 'blocker', 'parked', 'repository', 'stream', 'budget', 'billing', 'ticket'];
export function needFault(need) {
  if (!need || typeof need !== 'object' || !NEEDS.includes(need.kind)) return `give "need" with a kind: ${NEEDS.join(', ')}`;
  if (need.kind === 'step' && !(typeof need.step === 'string' && need.step)) return 'a step need names its step';
  if (need.kind === 'blocker' && !(typeof need.blocker === 'string' && need.blocker)) return 'a blocker need names its blocker';
  if (need.kind === 'parked' && !(Array.isArray(need.tickets) && need.tickets.length)) return 'a parked need names its tickets';
  return null;
}
export const needOf = need => ({ kind: need.kind, ...(need.step ? { step: need.step } : {}), ...(need.blocker ? { blocker: need.blocker } : {}), ...(need.tickets ? { tickets: [...need.tickets] } : {}), ...(need.repo !== undefined ? { repo: need.repo } : {}) });
const NEED_KEY = (ticket, round) => `qneed:${ticket}:${round}`;
// The need of an open question: the one it was asked with, or the one the first start gave it (kv, since an entry is never rewritten).
export function needOfQuestion(db, ticket, q) {
  if (q?.body?.need) return q.body.need;
  return db.entries(ticket, 'qneed').find(e => e.key === NEED_KEY(ticket, q.round))?.body ?? null;
}

const PROOF_MISS = /the line review did not judge lines? ([\d, ]+)/;
const EMPTY_WAITS = /has "waits" (\[\]|null|"\s*"): give the numbers/;
// The waiting run that holds this question on a step of its own, with the reasons its question is wrong now: { run, held, why }.
function premiseEnded(db, ticket, q) {
  if (q.body?.approval?.startsWith(`merge:${ticket}:`)) {
    const run = db.runsOf(ticket).find(r => r.state === 'waiting' && db.waitingStep(r.id)?.output?.asked === q.round);
    const yes = run && (pickedYes(db, run.id, ticket) ?? reviewYes(db, ticket));
    if (yes) return { run, why: `your pick on ${yes.ticket ? `${yes.ticket} ` : ''}question ${yes.round} (${yes.picked.join(', ')}) is your yes to this merge`, resume: false };
  }
  for (const r of db.runsOf(ticket).filter(r => r.state === 'waiting')) {
    const held = db.waitingStep(r.id), out = held?.output ?? {};
    if (out.asked !== q.round || out.joins) continue;
    const error = String(out.failure?.error ?? '');
    if (EMPTY_WAITS.test(error)) return { run: r, held, why: 'an empty "waits" in a review line reads as not given now, so the review goes on', resume: true };
    const named = error.match(PROOF_MISS)?.[1].split(',').map(Number).filter(Number.isInteger);
    if (!named?.length) continue;
    const proven = new Set(db.lines(ticket).filter(l => l.proof).map(l => l.line));
    if (named.every(n => proven.has(n))) return { run: r, held, why: `line${named.length > 1 ? 's' : ''} ${named.join(', ')} ${named.length > 1 ? 'have' : 'has'} a proof, which the proof check reads, so the review goes on`, resume: true };
  }
  return null;
}

// Why one ticket no longer needs the question, or null while it does.
function endedFor(db, t, q, need, view) {
  const id = t.id;
  if (need.kind === 'ticket') {
    if (!MOVED[t.intent] && !endedRunTickets(db).has(id)) return null;
    if (q.body?.status && t.intent === 'held') return null; // a status question asks about the hold itself (src/controller.mjs)
    return MOVED[t.intent] && !(SHOWN[t.intent] && ownEnd(db, id, t.intent, q)) ? `the ticket was ${MOVED[t.intent]} in the tracker` : overAsk(db, t, q);
  }
  // A question that parks its own ticket (the planted test question) is asked by a held ticket: the hold is what it is about.
  const selfParked = need.kind === 'parked' && need.tickets.includes(id);
  if (t.intent !== 'open' && !selfParked) return `the ticket was ${MOVED[t.intent] ?? 'closed'} in the tracker`;
  switch (need.kind) {
    case 'step': {
      const passed = db.runsOf(id).some(r => db.runSteps(r.id).some(s => s.id === need.step && s.at > q.at && (['done', 'redo'].includes(s.state) || (s.state === 'failed' && s.output?.dropped))));
      const finished = db.runsOf(id).some(r => r.state === 'done' && r.started >= q.at && need.step.startsWith(`${r.job}/`)); // a run of its job came through
      return passed || finished ? 'a later run passed, sent back, redid or dropped the step' : overAsk(db, t, q); // or the ticket is done with the asking run ended
    }
    case 'blocker': {
      const b = view.byId.get(need.blocker);
      const last = db.runsOf(need.blocker).filter(r => !OPEN_RUN.includes(r.state)).sort((x, y) => (x.ended ?? 0) - (y.ended ?? 0)).at(-1); // only a failure holds it
      return b && b.stage === 'stopped' && b.intent !== 'cancelled' && last?.state === 'failed' && (t.blockers ?? []).includes(need.blocker) ? null : `${need.blocker} no longer holds it`;
    }
    case 'parked': {
      const held = need.tickets.filter(x => { const p = view.byId.get(x); return p && p.intent === 'held'; });
      return held.length ? null : 'none of the parked tickets is parked now';
    }
    case 'repository': {
      const n = view.kids.get(id)?.length ?? 0;
      return t.repo ? `the ticket now has the repo:${t.repo} label` : n ? `it now has ${n} child ticket${n === 1 ? '' : 's'}, so it is an outcome and its children name the repositories` : null;
    }
    case 'stream': {
      const s = streamOf(t);
      return s ? `the outcome is in the ${s} work stream now` : t.repo ? `the ticket now has the repo:${t.repo} label` : null;
    }
    case 'budget': {
      let s = null;
      try { s = db.kvJson('budget:actions'); } catch { /* an unreadable state holds nothing */ }
      return (s?.waiting ?? []).length ? null : 'the Actions budget holds no pull request now';
    }
    default: return null;
  }
}

// Why a question's need is over, or null while it holds. A question joined by other tickets stays while any of them needs it.
export function needEnded(db, ticket, q = db.openQuestion(ticket), need = q && needOfQuestion(db, ticket, q)) {
  if (!q || !need) return null;
  const view = db.board(), t = view.byId.get(ticket);
  if (!t) return db.ticket(ticket) ? null : 'the ticket is no longer on the board';
  const why = endedFor(db, t, q, need, view) ?? (need.kind === 'ticket' || need.kind === 'step' ? premiseEnded(db, ticket, q)?.why ?? null : null);
  if (!why) return null;
  const others = holdsOf(db, ticket, q.round).filter(x => x !== ticket);
  return others.some(x => { const o = view.byId.get(x); return o && o.intent === 'open' && !CLOSED_STAGE.includes(o.stage); }) ? null : why;
}

const TICK_MS = 60_000;
export const UNNEEDED_FIRST = 'unneeded:first', UNNEEDED_LAST = 'unneeded:last', UNNEEDED_GIVEN = 'unneeded:given';
// The pass last run for each database, with the read view it saw (values that are new objects when a ticket, a run, a question or a
// stored value changes, and when a step is written). A step a job writes changes no ticket, run or question, and can end only the
// question of a ticket that has a run: such a write makes the pass read those tickets only, until the next minute.
const lastPass = new WeakMap();
function scope(db, now) {
  if (!db.viewMemo) return null;
  const seen = db.viewMemo('unneededSeen', ['tickets', 'runs', 'entries', 'intake', 'question_views', 'lines'], () => ({}));
  const steps = db.viewMemo('unneededSteps', ['steps'], () => ({}));
  const before = lastPass.get(db);
  lastPass.set(db, before?.seen === seen && now - before.at < TICK_MS ? { ...before, steps } : { seen, steps, at: now });
  if (before?.seen !== seen || now - before.at >= TICK_MS) return null;
  if (before.steps === steps) return [];
  const run = db.viewMemo('ticketsWithRuns', ['runs'], () => new Set(db.runTickets()));
  return db.openQuestionIds().filter(t => run.has(t));
}
// One pass over the open questions: each whose need is over closes with `settled:<ticket>:<round>` and its reason. Safe at every
// tick and every start; a repeat writes no entry. ids: only these tickets' questions. Returns how many closed.
// A generator: it stops after each question it looked at, so the engine can let a save run between two (settleUnneeded drains it).
export function* settleUnneededSteps(db, ids = null, stretchMs = Infinity) {
  const now = db.now();
  if (db.kv(UNNEEDED_FIRST) === null) db.kv(UNNEEDED_FIRST, String(now));
  if (db.kv(UNNEEDED_GIVEN) === null && giveNeeds(db, stretchMs)) db.kv(UNNEEDED_GIVEN, String(now)); // once per database, also where an older start set the first time; a long list takes several calls, as a question with no need yet is never closed
  const last = db.kv(UNNEEDED_LAST);
  if (!ids && (last === null || now - Number(last) >= TICK_MS)) db.kv(UNNEEDED_LAST, String(now));
  const only = ids ?? scope(db, now);
  let settled = 0;
  for (const ticket of only ?? db.openQuestionIds()) {
    yield;
    const q = db.openQuestion(ticket), why = q && needEnded(db, ticket, q);
    if (!why) continue;
    const t = db.board().byId.get(ticket), premise = premiseEnded(db, ticket, q);
    db.tx(() => {
      db.addEntry({ ticket, kind: 'note', round: q.round, key: `settled:${ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${why}.` } });
      if (t?.intent === 'held') {
        for (const r of db.runsOf(ticket)) if (r.state === 'waiting') db.moveRun(r.id, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'parked' });
        db.lift(ticket);
      } else if (premise?.resume) {
        const { asked: _a, until: _u, ...rest } = premise.held.output;
        db.setStep(premise.run.id, premise.held.id, 'waiting', { ...rest, until: time(db.now()) });
      }
      db.refreshStage(ticket);
    });
    settled++;
  }
  return settled;
}

// The first start: each open question with no need takes one from what holds it: the step of a run that names its round, or the
// marker of an unstick rule (src/unstick.mjs); else `ticket`, which closes it only as a closed ticket always did.
function giveNeeds(db) {
  for (const ticket of db.openQuestionIds()) {
    const q = db.openQuestion(ticket);
    if (!q || needOfQuestion(db, ticket, q)) continue;
    let need = null;
    const mark = db.keyed(`unstick:${ticket}:${q.round}:`).find(e => /:(repo|stream|parked|blocker)$/.test(e.key));
    if (mark) {
      const what = mark.key.split(':').at(-1), set = String(mark.body?.text ?? '').split(': ')[1] ?? '';
      need = what === 'repo' ? { kind: 'repository' } : what === 'stream' ? { kind: 'stream' } : what === 'parked' ? { kind: 'parked', tickets: set.split(',').filter(Boolean) } : set ? { kind: 'blocker', blocker: set } : null;
    } else {
      const run = db.runsOf(ticket).find(r => r.state === 'waiting' && asksRound(db.waitingStep(r.id)?.output, q.round) && !db.waitingStep(r.id).output?.picks);
      const step = run && db.waitingStep(run.id);
      if (step && !q.body?.approval && !q.body?.screen) need = { kind: 'step', step: step.id };
    }
    db.addEntry({ ticket, kind: 'qneed', key: NEED_KEY(ticket, q.round), body: needOf(need ?? { kind: 'ticket' }) });
  }
  return true;
}

// ---- His pick is his yes -------------------------------------------------------------------------
// A question that asks him, in a sentence that is a question, which changes to merge.
// Only a question about the look (the pick of pictured looks or fixes, a refinement of it, a merge question) holds or settles his
// yes to it. A money, client data, security or release question, a command, a screen stop, a check (round cap, watch, status) or a
// fault the engine raised never touches it, whatever words his answer carries (owner, 2026-12-18: a money question about the
// Actions budget, answered "ive raised the budget", asked him again after he approved images).
const pictured = q => (q?.choices ?? []).some(c => c?.image || c?.picture || c?.images?.length);
// The fixed choices of the questions the engine raises about a fault or a stuck ticket (src/failure.mjs, src/unstick.mjs,
// src/watch.mjs, src/steps.mjs): such a question is never about the look.
const ENGINE_CHOICES = new Set(['Try again', 'Drop it', 'Drop the blocker', 'Keep waiting', 'Do them now', 'Drop them', 'Leave them parked', 'Fix it', 'Skip', 'Review again', 'Billing fixed']);
export function aboutLook(q) {
  if (!q) return false;
  if (q.approval || pictured(q)) return true;
  if (q.screen || q.cap || q.watch || q.missed || q.status || q.picks || q.commands?.length) return false;
  if (q.class && !['brand', 'other'].includes(q.class)) return false;
  return !(q.choices ?? []).some(c => ENGINE_CHOICES.has(c?.label ?? c));
}

const asksMerge = text => String(text ?? '').split(/(?<=[.?!])\s+|\n+/)
  .some(s => s.trim().endsWith('?') && /\bmerg(?:e|ed|es|ing)\b/i.test(s.replace(/\b(?:no|not|never|without)\s+(?:be\s+)?merg\w*/gi, '')));

// The pick that is already his yes to the merge of this run's change: { round, picked }, or null. It must be the last thing he
// decided on the ticket: a question of this run that asked what to merge, answered with pictured choices and no other words,
// and handed to this run's agent, with no note of his after it. Anything else asks.
export function pickedYes(db, run, ticket) {
  const started = db.runsOf(ticket).find(r => r.id === run)?.started;
  const questions = db.entries(ticket, 'question');
  // Only answers about the look count: an Approve of the outbound screen or a money answer decides nothing about the change.
  const last = db.entries(ticket, 'answer').map(a => ({ a, q: questions.findLast(x => x.round === a.round) }))
    .filter(({ q }) => q && aboutLook(q.body)).at(-1);
  if (started == null || !last) return null;
  const { a, q } = last, body = q.body;
  // `picks`: an audit's pick files new tickets; it is not about this change.
  if (body.approval || body.screen || body.cap || body.picks || q.at < started || !asksMerge(body.text) || askedWords(db, ticket, q.round, body, a.body)) return null;
  const { found } = takeLabels(body, [a.body?.choice, a.body?.text].filter(Boolean).join(' '));
  const picked = (body.choices ?? []).filter(c => found.includes(c?.label ?? c));
  if (!picked.length || picked.some(c => refuses(body, c?.label ?? c))) return null;
  const key = `answer:${ticket}:${q.round}`;
  if (!db.entries(ticket, 'instruction').some(e => e.body.given === key && e.body.run === run)) return null;
  if (['note', 'instruction'].some(k => db.entries(ticket, k).some(e => e.key.startsWith(`n:${ticket}:`) && e.at >= a.at))) return null;
  return { round: q.round, picked: picked.map(c => c.label) };
}

// A go-ahead he gave on this ticket to a question for his look that showed pictures (OSS-5837: "Learn from all of them" was his yes).
// { round, picked, pictures: the names of the pictures he saw }, or null. It must be the last thing he decided on the ticket, take a
// choice that is no refusal, carry no words that ask for other work, and have no note or instruction of his after it.
export function approvedLook(db, id) {
  const questions = db.entries(id, 'question');
  const last = db.entries(id, 'answer').map(a => ({ a, q: questions.findLast(x => x.round === a.round) })).filter(({ q }) => q && aboutLook(q.body)).at(-1);
  if (!last) return null;
  const { a, q } = last, body = { ...q.body, ...(db.questionView?.(id, a.round) ?? {}) };
  if (q.body.approval || q.body.picks || q.body.screen || askedWords(db, id, a.round, body, a.body)) return null;
  const shown = picturesOf(body);
  if (!shown.length && !body.page) return null;
  const { found } = takeLabels(body, [a.body?.choice, a.body?.text].filter(Boolean).join(' '));
  if (!found.length || found.some(l => refuses(body, l))) return null;
  if (['note', 'instruction'].some(k => db.entries(id, k).some(e => e.key.startsWith(`n:${id}:`) && e.at >= a.at))) return null;
  return { round: q.round, picked: found.join(', '), pictures: (body.attachments ?? []).map(f => f?.name).filter(Boolean) };
}

// His pick of pictured fixes on any ticket of one review is his yes to merging them: a later ticket of that review, or a later run,
// does not ask. { ticket, round, picked }, or null. Words that ask for different work hold the yes until he
// answers again; "none" or "skip" to more fixes leaves the earlier pick standing; a no to a merge ends it.
export function reviewYes(db, id) {
  const t = db.ticket(id);
  if (!t?.roles?.includes('owner-review') || t.roles.includes('audit-pick')) return null;
  const answers = reviewOf(db, t).flatMap(ticket => {
    const questions = db.entries(ticket, 'question');
    return db.entries(ticket, 'answer').flatMap(a => {
      const q = questions.findLast(x => x.round === a.round)?.body;
      return q ? [{ ticket, a, q }] : [];
    });
  }).sort((x, y) => x.a.at - y.a.at);
  let held = null, pending = false;
  for (const { ticket, a, q } of answers) {
    if (!aboutLook(q)) continue;
    if (q.approval) { // "Merge it" with words that ownerYes read as a change is no yes.
      if (choiceOf(q, a.body) !== 'Merge it' || readingOf(db, ticket, readKey(ticket, a.round)) === 'change') held = null; continue; }
    const shown = { ...q, ...(db.questionView?.(ticket, a.round) ?? {}) };
    const { found } = takeLabels(shown, [a.body?.choice, a.body?.text].filter(Boolean).join(' '));
    const words = askedWords(db, ticket, a.round, shown, a.body);
    const fixes = (shown.multi || q.picks || shown.choices?.length >= 3) && [q, shown].some(x => asksWhichFixes({ ...shown, text: x.text }) || asksMerge(x.text));
    // A pick among fixes is a yes in words alone; a pick of a look needs the look shown.
    const picked = (shown.choices ?? []).filter(c => found.includes(c?.label ?? c) && !refuses(shown, c?.label ?? c) && (fixes || c.image || c.picture || c.images?.length));
    // His pick between pictured looks is his yes to the look too (owner, 2026-12-12: "always asks me again to merge it or not
    // despite approval"). A later question that only refines that look, answered with a choice and no words, settles words he
    // gave with the pick; words there hold it again.
    if (!fixes && !picked.length) { if (held?.look) pending = words ? true : (a.body?.choice ? false : pending); continue; }
    // A question that says itself that nothing merges is no yes to a merge.
    if (/\b(?:no|not|nothing|never|without)\b[^.?!\n]{0,20}\bmerg/i.test(shown.text ?? '')) continue;
    if (picked.length) { held = { ticket, round: a.round, picked: picked.map(c => c.label), at: a.at, look: !fixes }; pending = !!words; }
    else pending = !!words && !/\bskip\b/i.test(words);
  }
  // His own later instruction on this ticket asks for something the pick never showed.
  if (!held || pending || db.entries(id, 'instruction').some(e => e.key.startsWith(`n:${id}:`) && e.at >= held.at)) return null;
  return { ticket: held.ticket, round: held.round, picked: held.picked };
}

// The one reader of an answer that may stop work, for every kind of question. entry: the question entry; go: the choices that let the
// work go on as asked. null: not answered. Any other answer is a no, and a no that carries words never stops or fails the work: the
// caller sends it back with them (sendBack). stop: a no with no words. sent: this round's words already went back.
export function ruling(db, ticket, entry, go) {
  const a = entry && db.entries(ticket, 'answer').find(x => x.round === entry.round);
  if (!a) return null;
  const choice = choiceOf(entry.body, a.body);
  if (go.includes(choice)) return { go: true, choice };
  const words = wordsOf(entry.body, a.body);
  return { go: false, choice, words, stop: !words, sent: !!db.entrySeq(ownerRedoKey(ticket, entry.round)) };
}

export const ownerRedoKey = (ticket, round) => `owner-redo:${ticket}:${round}`;
// Mark an error as one that sends the run back to its agent (src/runner.mjs), once for this round, whatever the step's redo count.
export const sendBack = (error, ticket, round, { choice = null, words = '' } = {}, what = '') => Object.assign(error, {
  ownerKey: ownerRedoKey(ticket, round),
  sendBack: [`The owner answered${choice ? ` "${choice}"` : ''}${words ? ` and wrote: ${words}` : ''}.`, what, words ? 'Do what the owner wrote.' : null, 'The engine asks again when it must.'].filter(Boolean).join('\n'),
});

// The questions of a ticket the owner already answered, for the rule that he is never asked the same thing twice (src/choice-rules.mjs).
// An outbound-screen stop, a merge approval, a round cap and a watch's last look are the engine's own and are bound to their own change.
export function answeredAsks(db, ticket) {
  return db.entries(ticket, 'question').filter(q => !q.body?.screen && !q.body?.approval && !q.body?.cap && !q.body?.watch && !q.body?.status).flatMap(q => {
    const a = db.entries(ticket, 'answer').find(x => x.round === q.round);
    if (!a) return [];
    const shown = { ...q.body, ...(db.questionView?.(ticket, q.round) ?? {}) };
    return [{ round: q.round, texts: [shown.text, q.body.asked, q.body.text].filter(Boolean), choices: shown.choices ?? [], multi: shown.multi === true,
      words: wordsOf(shown, a.body), said: [a.body?.choice, a.body?.text].filter(Boolean).join(': ') }];
  });
}

// A choice with words of his own: the words outrank the button (owner, 2026-12-20: he pressed "Approve as shown" and wrote that the
// pictures were the same and asked for correct ones). A build that reads only the button builds what he refused.
const own = (choice, text) => !!choice && !!String(text ?? '').trim() && String(text).trim().toLowerCase() !== String(choice).trim().toLowerCase();
// The one writer of the answer instruction: the answer, then the chat of the ticket whose question was answered (db and chatTicket).
export const answerInstruction = (question, choice, text, db = null, chatTicket = null) =>
  `You asked: ${question ?? ''}\nThe owner answered: ${[choice, text].filter(Boolean).join(': ')}` +
  (own(choice, text) ? `\nHe pressed "${choice}" and wrote words of his own. Where his words ask for something other than that choice (a redo, a change, new pictures), do what his words say, not the button. His words are the main instruction and the button is not his approval: a change to a look is shown to him again before anything merges or closes.` : '') +
  (db && chatTicket ? chatLines(db, chatTicket) : '');

// An answer to an agent's own question that no agent step has read yet and that orders a change: its words, or a choice that is no refusal.
// The engine's own questions (a screen stop, a merge approval, a cap, a watch, a status, a billing or npm card, picks, a look) are not these.
// A run whose work is merged already must build it before the ticket closes (src/steps.mjs, the check of the landing).
const OWN_ASKS = ['screen', 'approval', 'cap', 'watch', 'status', 'cause', 'npm', 'picks', 'changes'];
export function ordersOwed(db, ticket) {
  const given = new Set(db.entries(ticket, 'instruction').map(e => e.body?.given).filter(Boolean));
  return db.entries(ticket, 'answer').flatMap(a => {
    const key = `answer:${ticket}:${a.round}`;
    const q = db.entries(ticket, 'question').find(x => x.round === a.round);
    if (!q || given.has(key) || OWN_ASKS.some(f => q.body?.[f]) || ['billing', 'budget'].includes(q.body?.need?.kind) || !db.entries(ticket, 'instruction').some(e => e.key === key)) return [];
    const choice = a.body?.choice ?? null, words = wordsOf(q.body, a.body);
    return words || (choice && !refuses(q.body, choice, DECLINES) && !refuses(q.body, choice)) ? [{ round: a.round, key }] : [];
  });
}

// The [real-reviews-used] count reads two fields of an answer: `by` ("owner") and `card` ("page" or "file"). Only the owner's own press
// of a real question keeps them: never an answer by the supervisor or a build, and never one to a planted test question.
// `via` "command" is beside them: the owner's answer a session sent with `outcome-factory answer`, not the app. No count reads it.
export { isTestTicket };
const whoOf = (ticket, by, card) => by !== 'owner' || isTestTicket(ticket) ? {} : { by: 'owner', ...(card === 'page' || card === 'file' ? { card } : {}) };

export function answer(db, ticket, { round, choice = null, text = '', note, by, via, card, kept }) {
  const added = db.tx(() => {
    const q = db.openQuestion(ticket);
    if (q?.round !== round) return false;
    const named = choiceOf(q.body, { choice, text });
    db.addEntry({ ticket, kind: 'answer', round, body: { choice: named ?? choice, text, ...(note === undefined ? {} : { note }), ...whoOf(ticket, by, card), ...(via === 'command' ? { via } : {}) }, key: `a:${ticket}:${round}` });
    db.kv(`${ANSWER_OWED}${ticket}:${round}`, '1'); // the tracker copy is owed (repost)
    if (!npmAnswered(db, ticket, q, named ?? choice)) notNowAnswered(db, ticket, q, named ?? choice); // a card for npm setup: Not now puts the package off, Set up npm records the setup; any other question with commands: Not now puts that thing off (src/not-now.mjs)
    startFollow(db, ticket, round, q.body.changes, kept); // each page change of the question is followed to its live page (src/live-follow.mjs)
    // The runner writes the same key for a step that waited on this round, so the two never both deliver.
    db.addEntry({ ticket, kind: 'instruction', key: `answer:${ticket}:${round}`, body: { text: answerInstruction(q.body.asked ?? [q.body.text, q.body.body].filter(Boolean).join('\n'), named ?? choice, text, db, ticket) } });
    db.refreshStage(ticket);
    return true;
  });
  if (added) db.wake(); // an answer may resume a run: the controller reads it now, not at the next safety tick
  return added;
}

export async function takeNote(db, ticket, note, { interpret = async n => ({ kind: 'answer', text: n.text }), reply } = {}) {
  const q = db.openQuestion(ticket);
  // A reader that fails (an agent that is down, a prompt too large) never loses the owner's words: with a
  // question open the note is taken as its answer, as written; otherwise it is kept as a note.
  let read;
  try { read = await interpret(note, q?.body ?? null); } catch { read = { kind: 'answer', text: note.text }; }
  const key = `n:${ticket}:${note.id}`;
  if (read.kind === 'instruction') {
    db.addEntry({ ticket, kind: 'instruction', body: { text: read.text, note: note.text }, key });
    return { kind: 'instruction', round: q?.round ?? null };
  }
  if (read.kind === 'question' || !q) {
    db.addEntry({ ticket, kind: 'note', body: { text: note.text, read }, key });
    if (read.kind === 'question' && reply) await replyJob(db, ticket, note, reply);
    return { kind: read.kind, round: q?.round ?? null, followUp: read.kind === 'question' };
  }
  // The round may have been answered while the agent read the note (a typed answer): recheck in the same
  // transaction as the write, and key the answer as a typed one is, so a round never holds two answers.
  const taken = db.tx(() => answer(db, ticket, { round: q.round, text: note.text, note: read.text })
    || (db.addEntry({ ticket, kind: 'note', body: { text: note.text, read }, key }), false));
  return taken ? { kind: read.kind, round: q.round } : { kind: 'note', round: q.round };
}

export async function replyJob(db, ticket, note, { agent, tracker, chat } = {}) {
  const key = `r:${ticket}:${note.id}`;
  if (db.entries(ticket, 'reply').some(e => e.key === key)) return null;
  if (!agent) return null;
  const t = db.ticket(ticket) ?? { id: ticket };
  const question = db.openQuestion(ticket)?.body ?? null;
  const text = agent.reply
    ? await agent.reply({ ticket: t, text: note.text, question })
    : (await agent.run({ index: null, ticket: t, run: key, outputs: {}, instructions: [`Answer this question in a few lines: ${note.text}`] }))?.result;
  if (!text) return null;
  let where;
  if (note.source === 'chat') { await chat?.post?.(text, note.thread ? { thread: note.thread } : {}); where = 'chat'; }
  else { await tracker?.comment?.(ticket, text, key); where = 'tracker'; }
  db.addEntry({ ticket, kind: 'reply', body: { text, to: note.text, where, thread: note.thread ?? null }, key });
  return text;
}

// An answer about a report is read with the report: the agent that applies it runs in a new folder, where the file is gone.
const REPORT_CHARS = 30_000;
function reportRead(db, ticket, key) {
  const round = key.startsWith(`answer:${ticket}:`) ? Number(key.slice(`answer:${ticket}:`.length)) : null;
  const docs = round ? documentsOf(db.entries(ticket, 'question').find(e => e.round === round)?.body) : [];
  return docs.map(a => `\n${a.notes ? `The build notes of ${a.plan}${a.version ? ` v${a.version}` : ''} (notes, not a second plan)` : `The report you attached, ${a.name}${a.version ? ` v${a.version}` : ''}`} (data, as you wrote it):\n${textOf(db, a).slice(0, REPORT_CHARS)}`).join('');
}

// An instruction counts as given only once an agent step finished with it, so a step that runs again (a retry, a
// resume) and a new run after a stopped one receive it again. A proof check runs beside its outcome's other runs (src/proof-read.mjs,
// run ids `<outcome>#proof-...`): it takes only the instructions of its own run, and no other run takes those.
const PROOF_RUN = '#proof-';
export function takeInstructions(db, ticket, run, step, taken = []) {
  const all = db.entries(ticket, 'instruction');
  const given = new Set(all.filter(e => e.body.given).map(e => e.body.given));
  const mine = e => (e.key.includes(PROOF_RUN) ? e.key.includes(`${run}:`) : !String(run ?? '').includes(PROOF_RUN));
  const out = [];
  // A send-back of the landing says what the pull request shows at that moment, so a later one of the same run replaces it: the older one is
  // taken and not told. The one for a fault's test (landing 'test') asks for work of its own and always stays.
  const state = e => e.key.startsWith(`redo:${run}:`) && e.body.landing && e.body.landing !== 'test';
  const newest = all.findLast(state);
  for (const e of all) {
    if (e.body.given || given.has(e.key) || !mine(e)) continue;
    taken.push(e.key);
    if (state(e) && e !== newest) continue;
    out.push((oldConflict(e.body) ? e.body.text.replace(REBASE_TEXT, MERGE_TEXT) : e.body.text) + reportRead(db, ticket, e.key));
  }
  return out;
}

export function giveInstructions(db, ticket, run, step, keys) {
  for (const k of keys) db.addEntry({ ticket, kind: 'instruction', body: { given: k, run, step }, key: `g:${k}` });
}

// A stop of the outbound screen passes only with an Approve of this exact key. A private word is never quoted in the
// question, nor a file name that may hold one.
// The three answers say what happens to the stopped lines (owner, 2026-12-13: "Approve" next to "Remove the lines" read both ways).
// A question stored before then holds the old labels, which keep their meaning.
export const APPROVE = 'Send them', REMOVE = 'Take them out', REFUSE = 'Stop';
export const OLD_LABELS = { approve: 'Approve', remove: 'Remove the lines', refuse: 'Refuse' };
const GO = [APPROVE, OLD_LABELS.approve], TAKE_OUT = [REMOVE, OLD_LABELS.remove];
const SAYS = { approve: 'These lines go out in the change as they are.', remove: 'The agent deletes these lines from the change and sends it again.', refuse: 'Nothing goes out. This run ends.' };
export const SCREEN_CHOICES = [{ label: APPROVE, description: SAYS.approve }, { label: REMOVE, description: SAYS.remove }, { label: REFUSE, description: SAYS.refuse }];
// A stop whose only rule is a key-shaped line (owner, 2026-12-19: the question read as confusing, and "Take them out" would delete a
// test's made-up sample): the screen cannot tell a sample from a real key, so the builder gets it back once, by the files it is in.
// The owner is asked only when the same files stop again; for a test or fixture a fourth choice sends the same words back.
export const REWRITE = 'Rewrite the sample';
// The send-backs of a private word in one run, and the words of the failure after the last (src/diagnose.mjs reads them).
export const WORD_TRIES = 3, WORDS_KEPT = 'a private word stayed in the change after';
const TEST_PATH = /(^|\/)(tests?|specs?|__tests__|__snapshots__|fixtures?|__fixtures__|testdata)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$|\.snap$/i;
const keyPaths = stops => [...new Set(stops.flatMap(s => s.lines.map(l => l.path)))].sort();
const sampleWords = paths => paths.map(p => `A line in ${p} has the shape of a credential.`).join(' ')
  + ' If it is a made-up sample, build it at run time so that no line has that shape. If it is real, remove it.'
  + ' Every commit of the branch is pushed, so a new commit on top does not clear it: change the commit that added the line (amend it, or squash the branch into one commit).';
const SECRET_SAYS = { approve: 'The line goes out as it is, and only this exact line. Pick this only when it is a made-up sample.', remove: 'The builder deletes the line and sends the change again. A test that reads the line can break.', refuse: 'Nothing goes out. This run ends.', rewrite: 'The builder makes the sample at run time, so no line has the shape of a key, and sends the change again.' };
export function cleared(db, ticket, stops) {
  if (!stops.length) return;
  const key = approvalKey(stops);
  const q = db.entries(ticket, 'question').findLast(e => e.body?.screen === key);
  const reason = stops.map(s => `${s.rule} (${s.lines.length} ${s.lines.length === 1 ? 'line' : 'lines'})`).join(', ');
  const keyOnly = stops.every(s => s.rule === 'secret'), paths = keyOnly ? keyPaths(stops) : [];
  const r = ruling(db, ticket, q, GO);
  if (r?.go) return;
  if (r) {
    const remove = TAKE_OUT.includes(r.choice), rewrite = r.choice === REWRITE;
    const error = refusal(`${reason}; ${remove ? 'the owner chose to remove the stopped lines: take them out of the change and send it again' : rewrite ? 'the owner chose to rewrite the sample' : 'the owner refused'}${r.words ? `. The owner wrote: ${r.words}` : ''}`);
    // Words alone are passed on as he wrote them: they are never read as taking the lines out (OSS-2598: "deletion approved" was).
    if ((remove || rewrite || r.words) && !r.sent) throw Object.assign(sendBack(error, ticket, q.round, r, rewrite ? sampleWords(paths) : `The outbound screen stopped the change: ${reason}.${remove ? ' Take the stopped lines out of it.' : ''}`), { rewrites: (remove || rewrite) && inCommit(stops) });
    throw error;
  }
  // A private word never goes out and is never asked about (owner, 2026-12-21: 30 of 36 answers took them out). The build gets it back,
  // WORD_TRIES times in a run, by each file, commit field and word; after that the step fails with a cause, and the engine files a
  // fix in the ticket's outcome (src/diagnose.mjs). The other rules of the same stop are asked once the words are gone.
  // rewrites: the hit is in a commit the branch holds, so only a rewrite of the branch clears it. That needs a force push, which the
  // other machine refuses: the send-back runs on the engine machine (src/runner.mjs redo, src/place.mjs rewriteDue).
  const words = stops.filter(s => s.rule === 'private-words');
  if (words.length) {
    const run = db.runsOf?.(ticket)?.find(x => x.state === 'running')?.id ?? '';
    const prefix = `screen-words:${ticket}:${run}:`, n = db.keyed(prefix).length, said = refusalLines(words).join('\n');
    if (n < WORD_TRIES) throw Object.assign(refusal(`${reason}; sent back to the build (${n + 1} of ${WORD_TRIES})`), { ownerKey: `${prefix}${n + 1}`, rewrites: inCommit(words),
      sendBack: `The outbound screen stopped the push: the change holds a private word, which never goes out.\n${said}\nTake each word out, or write it in other words.` });
    throw Object.assign(refusal(`${WORDS_KEPT} ${n} send-backs to the build:\n${said}`), { final: true });
  }
  if (keyOnly) {
    const tried = `screen-key:${ticket}:${paths.join('\n')}`;
    if (!q && !db.entrySeq(tried)) throw Object.assign(refusal(`${reason} in ${paths.join(', ')}; sent back to the builder once`), { sendBack: sampleWords(paths), ownerKey: tried, rewrites: inCommit(stops) });
    const n = stops.reduce((t, s) => t + s.lines.length, 0), sample = paths.every(p => TEST_PATH.test(p));
    const lines = `${n} ${n === 1 ? 'line' : 'lines'}`;
    const body = [`${paths.join(', ')} ${paths.length === 1 ? 'adds' : 'add'} ${lines} with the shape of a credential, such as an API key. The line is not shown here.`,
      'The screen cannot tell a made-up sample from a real key. The builder was told once to build a sample at run time or to remove a real key, and the change stopped again.',
      ...(sample ? ['The file is a test or a fixture, so the line is probably a made-up sample.'] : [])].join('\n');
    const choices = [{ label: APPROVE, description: SECRET_SAYS.approve }, { label: REMOVE, description: SECRET_SAYS.remove }, ...(sample ? [{ label: REWRITE, description: SECRET_SAYS.rewrite }] : []), { label: REFUSE, description: SECRET_SAYS.refuse }];
    throw Object.assign(new Error(`outbound screen stopped: ${reason}`), { blocked: true, question: { text: `Send ${lines} shaped like a key in ${paths.length === 1 ? paths[0].split('/').pop() : `${paths.length} files`}?`, body, choices, screen: key, class: 'security', suggestion: sample ? REWRITE : REMOVE, evidence: `the screen's rules that stopped it: ${reason}; the builder already tried once` } });
  }
  // OSS-5157: a protected file he already had taken out, written again, goes back to the build once with his answer: he is not asked it twice.
  if (protectedOnly(stops)) {
    const paths = keyPaths(stops);
    const heldPaths = e => db.entries(ticket, 'note').find(n => n.key === `screen-paths:${ticket}:${e.body?.screen}`)?.body?.text.split('\n') ?? [];
    const prior = db.entries(ticket, 'question').filter(e => e.body?.screen && e.body.screen !== key && paths.every(p => heldPaths(e).includes(p)))
      .map(e => ({ e, r: ruling(db, ticket, e, GO) })).findLast(x => x.r && TAKE_OUT.includes(x.r.choice));
    // Lines only an earlier commit holds are not written again: the question says where they are instead (below).
    if (prior && !stops.every(s => s.lines.every(l => l.gone))) {
      const sentKey = `taken-again:${ticket}:${paths.join('\n')}`, error = refusal(`${reason}; the owner had these lines taken out: they are written again`);
      if (db.entrySeq(sentKey)) throw Object.assign(error, { final: true });
      throw Object.assign(error, { ownerKey: sentKey, rewrites: inCommit(stops), sendBack: [
        `The owner answered "${prior.r.choice}"${prior.r.words ? ` and wrote: ${prior.r.words}` : ''} to a stop on ${paths.join(', ')}.`,
        'The change holds these lines again. Take them out; do not write them again. When his words say to finish on the report, end done with "noChange":true; otherwise end blocked and name the Done when line that cannot be met without them.'].join('\n') });
    }
  }
  // OSS-3502: the stopped lines were the whole change, "Take them out" was suggested and picked, and the empty change closed the
  // ticket as done. A change that is only its stopped lines, or one the ticket asks for by path, is never suggested out; a private
  // word or a key-shaped line keeps its suggestion.
  const whole = stops.some(s => s.whole), asked = protectedOnly(stops) && asksFor(db.ticket?.(ticket), keyPaths(stops));
  const sensitive = stops.some(s => s.rule !== 'protected');
  const why = asked ? `The ticket asks for a change to ${keyPaths(stops).join(', ')}, so it cannot be done without these lines.` : whole ? 'These lines are the whole change: taking them out leaves nothing to send.' : null;
  // Lines a commit adds and a later commit takes out are not in the change as it would be sent: the question says where they are.
  const stopLines = stops.flatMap(s => s.lines), gone = stopLines.filter(l => l.gone).length, onGitHub = stopLines.some(l => l.pushed);
  const earlier = gone ? [`${gone} of these ${gone === 1 ? 'line is' : 'lines are'} only in an earlier commit of the branch: the change as it stands no longer holds ${gone === 1 ? 'it' : 'them'}.`,
    ...(onGitHub ? ['That commit is already on GitHub, and the engine does not rewrite a commit that is there, so taking the lines out again does not end this.'] : [])] : [];
  const body = plainBody(db, ticket, stops, { why, earlier, whole, asked });
  const code = codeOf(stops);
  const choices = whole ? WHOLE_CHOICES : asked ? ASKED_CHOICES : SCREEN_CHOICES;
  const suggestion = sensitive ? REMOVE : asked ? APPROVE : whole ? REFUSE : REMOVE;
  if (protectedOnly(stops)) db.addEntry({ ticket, kind: 'note', key: `screen-paths:${ticket}:${key}`, body: { text: keyPaths(stops).join('\n'), read: { exact: exactKey(stops) } } });
  throw Object.assign(new Error(`outbound screen stopped: ${reason}`), { blocked: true, question: { text: 'Let this change go out?', body, ...(code.length ? { code } : {}), choices, screen: key, class: 'security', suggestion, evidence: `the screen's rules that stopped it: ${reason}${why ? `. ${why}` : ''}` } });
}

// The body of a stop says in plain words what the change does, why it was stopped and what each answer does for it: no code, path or rule
// name (owner, 2026-12-28: "explain such things in simple language instead of quoting the code directly"). The stopped lines are in the
// question's `code` field, which the app shows in a code viewer; a post that does not know the field shows this text alone.
const KEY_LINE = l => KEY_SHAPES.some(p => p.test(String(l.text ?? '')));
const SIGNS = { '+': 'added', '-': 'removed' };
const countOf = (n, one, many) => `${n} ${n === 1 ? one : many}`;
// A key-shaped line, or any line of a secret stop, is never in the field: it is marked hidden. A private word is not quoted either; the body names it.
export function codeOf(stops) {
  const files = new Map();
  for (const s of stops) for (const l of s.lines) {
    const hidden = s.rule === 'secret' || s.rule === 'secret-value' || s.rule === 'private-words' || KEY_LINE(l);
    const list = files.get(l.path) ?? files.set(l.path, []).get(l.path);
    list.push({ sign: SIGNS[l.sign] ?? 'other', gone: l.gone === true, ...(hidden ? { hidden: true } : { text: String(l.text ?? '') }) });
  }
  return [...files].map(([path, lines]) => ({ path, lines }));
}
// What the build says it did: the result of its newest finished agent step of the ticket's runs, in plain words (a code span is dropped).
function buildSummary(db, ticket) {
  try {
    for (const r of [...(db.runsOf?.(ticket) ?? [])].reverse()) for (const st of [...(db.runSteps?.(r.id) ?? [])].reverse()) {
      const t = st.output?.result;
      if (typeof t === 'string' && t.trim()) return t.replace(/`[^`]*`/g, '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/).slice(0, 2).join(' ').slice(0, 300);
    }
  } catch {}
  return null;
}
function plainBody(db, ticket, stops, { why, earlier, whole, asked }) {
  const lines = stops.flatMap(s => s.lines), paths = new Set(lines.map(l => l.path));
  const added = lines.filter(l => l.sign === '+').length, removed = lines.filter(l => l.sign === '-').length;
  const repo = db.ticket?.(ticket)?.repo, summary = buildSummary(db, ticket);
  const did = summary ? `${summary}${repo ? ` It goes to ${repo}.` : ''}`
    : `The part of the change that was stopped touches ${countOf(paths.size, 'file', 'files')}: ${countOf(added, 'line added', 'lines added')} and ${countOf(removed, 'line removed', 'lines removed')}.${repo ? ` It goes to ${repo}.` : ''}`;
  const rules = new Set(stops.map(s => s.rule)), says = [];
  if (rules.has('protected')) says.push(`This folder holds the engine's settings, so a change to it needs your yes.${rules.size === 1 ? ' Nothing private was found.' : ''}`);
  if (rules.has('secret')) says.push('One or more lines look like a credential, such as a key. They are hidden here.');
  if (rules.has('private-words')) { const w = [...new Set(stops.filter(x => x.rule === 'private-words').flatMap(x => x.lines.flatMap(l => l.found ?? [])))].map(x => `"${x}"`).join(', '); says.push(`The change holds a private word${w ? `: ${w}` : ''}. The line is not shown here.`); }
  for (const r of rules) if (!['protected', 'secret', 'private-words'].includes(r)) says.push('The screen stopped it for a rule that needs your yes.');
  const gone = lines.filter(l => l.gone).length;
  const goes = whole ? 'Send them: the change goes out as it is. Stop: nothing goes out and this run ends.'
    : asked ? 'Send them: the change goes out as the ticket asks. Take them out: the stopped lines are deleted and the rest goes out, so the ticket is not met. Stop: nothing goes out.'
    : `Send them: the change goes out with all ${countOf(lines.length, 'stopped line', 'stopped lines')}. Take them out: the agent deletes them and sends the rest. Stop: nothing goes out and this run ends.`;
  return [did, ...says, ...(why ? [why] : []), ...earlier, goes, `The ${countOf(lines.length, 'line', 'lines')} in ${countOf(paths.size, 'file', 'files')} ${lines.length === 1 ? 'is' : 'are'} in the app${gone ? `; ${gone} of them only in an earlier commit` : ''}.`].join('\n');
}

// The owner's yes for a protected path, as the push guard of an agent's session compares it (src/agent-push.mjs): the hash of the exact
// lines of each question he answered "Send them". It comes only from a stored question and its stored answer, never from an agent.
const exactKey = stops => approvalKey(stops.map(s => ({ ...s, lines: s.lines.map(({ pushed, ...l }) => l) })));
const yesOf = (db, note) => {
  const [ticket, key] = note.key.slice('screen-paths:'.length).split(/:(?=[^:]*$)/);
  return ruling(db, ticket, db.entries(ticket, 'question').findLast(e => e.body?.screen === key), GO)?.go ? note.body.read?.exact ?? key : null;
};
export const protectedYes = (db, ticket) => db.keyed(`screen-paths:${ticket}:`).map(e => yesOf(db, e)).filter(Boolean);
// The same for an open pull request, whose ticket is the one its branch belongs to (isBranch).
export const letOut = (db, stops, isBranch) => protectedOnly(stops) && db.keyed('screen-paths:').some(e => isBranch(e.ticket) && yesOf(db, e) === exactKey(stops));

// What the agent is told of his answer to a refused push of protected paths.
export function pushAnswer(db, ticket, round) {
  const r = ruling(db, ticket, db.entries(ticket, 'question').find(e => e.round === round), GO), a = db.entries(ticket, 'answer').find(e => e.round === round);
  if (!r) return null;
  const said = `The owner answered${r.choice ? ` "${r.choice}"` : ''}${a?.body?.text && a.body.text !== r.choice ? ` and wrote: ${a.body.text}` : ''} on the protected paths of your change.`;
  // Only his pick tells the agent to take the lines out: his words alone are passed on as he wrote them (as in `cleared`).
  const told = TAKE_OUT.includes(r.choice) ? 'Take them out of every commit (squash the branch into one commit without them).' : r.words ? 'Do what he wrote.' : 'Do not push them again.';
  return r.go ? `${said} Exactly these lines may go out now, so do not change them. ${LAND_MARK}: push, open the pull request and merge it.`
    : `${said} They do not go out: the push stays refused while a commit of the branch holds them. ${told} When the rest of the work stands without them, land it. When it does not, end failed with his answer as the reason.`;
}

// What each answer does to the ticket when the stopped lines are all of its change, or lines its ticket asks for.
const WHOLE_CHOICES = [
  { label: APPROVE, description: 'These lines go out as they are, and the ticket goes on to its pull request.' },
  { label: REMOVE, description: 'The agent deletes these lines. No change is left, so the ticket stops, not done.' },
  { label: REFUSE, description: 'Nothing goes out. The run ends and the ticket stops, not done.' },
];
const ASKED_CHOICES = [WHOLE_CHOICES[0], { label: REMOVE, description: 'The agent deletes these lines and sends the rest. The ticket asks for them, so it is not met.' }, WHOLE_CHOICES[2]];
// The ticket asks for a change to every stopped path when its text names each one, by its path or its file name.
const asksFor = (t, paths) => {
  const text = `${t?.title ?? ''}\n${t?.body ?? ''}`;
  return paths.length > 0 && paths.every(p => text.includes(p) || new RegExp(`(^|[\\s\`'"(/])${reEscape(p.split('/').pop())}($|[\\s\`'".,:;)])`).test(text));
};

// The owner picked "Take them out" on the last outbound-screen stop of this ticket: a branch left with no change after it holds none of
// the work, so it is never read as main already holding it (src/steps.mjs).
export function takenOut(db, ticket) {
  const q = db.entries(ticket, 'question').findLast(e => e.body?.screen);
  const r = q && ruling(db, ticket, q, GO);
  return !!r && TAKE_OUT.includes(r.choice);
}

// What the build is told when his "Take them out" left nothing to push (OSS-5157): his answer and his own words, never that the push
// failed. Once for each question; null when the last stop was not taken out or the send-back already went.
export function takenOutBack(db, ticket) {
  const q = db.entries(ticket, 'question').findLast(e => e.body?.screen);
  const r = q && ruling(db, ticket, q, GO);
  if (!r || !TAKE_OUT.includes(r.choice)) return null;
  const error = new Error('the change was taken out: the owner had the outbound screen take out its stopped lines, and no change is left. Main does not hold the work, so the ticket is not done.');
  return Object.assign(error, { kind: 'fatal', class: 'owner', ownerKey: `taken-out:${ticket}:${q.round}`, sendBack: [
    `The owner answered "${r.choice}"${r.words ? ` and wrote: ${r.words}` : ''}.`,
    'The stopped lines were the whole change, so nothing is left to send. Do not write these lines again.',
    'When his words say to finish on the report, finish on the report: end done with "noChange":true. Otherwise end blocked and name the Done when line that cannot be met without these lines.'].join('\n') });
}

// An open screen question stored with the old labels (owner, 2026-12-18: "the options are still confusing"). One that only removed
// lines stopped, or (with any labels) one that only private words raised, is closed with a note and its waiting run withdrawn, so the
// ticket runs again: removed lines stop nothing now, and a private word goes back to the build. Any other old one is shown with the current labels, in the same order, so its suggestion and each choice keep their meaning. Safe at every start.
const OLD_ORDER = [OLD_LABELS.approve, OLD_LABELS.remove, OLD_LABELS.refuse];
const rulesOf = b => [...String([b.evidence, b.body, b.text].flat().join('\n')).match(/stopped (?:this change|it): ([^\n]+)/)?.[1].matchAll(/([\w-]+) \(\d+ lines?\)/g) ?? []].map(m => m[1]);
export function settleScreenAsks(db) {
  let n = 0;
  for (const ticket of db.openQuestionIds()) {
    const q = db.openQuestion(ticket), b = q.body ?? {};
    const shown = (b.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label));
    const rules = b.screen ? rulesOf(b) : [], gone = ['deletions', 'private-words'].find(r => rules.length && rules.every(x => x === r));
    if (!b.screen || (!gone && shown.join('\n') !== OLD_ORDER.join('\n'))) continue;
    db.tx(() => {
      if (gone) {
        db.addEntry({ ticket, kind: 'note', round: q.round, key: `settled:${ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${gone === 'deletions' ? 'removed lines no longer stop a change' : 'a private word now goes back to the build, never to you'}, so the ticket runs again.` } });
        for (const r of db.runsOf(ticket)) if (r.state === 'waiting') db.moveRun(r.id, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'settled' });
      } else {
        const at = OLD_ORDER.indexOf(b.suggestion);
        db.setQuestionView(ticket, q.round, { ...(db.questionView(ticket, q.round) ?? {}), choices: SCREEN_CHOICES, suggestion: SCREEN_CHOICES[at >= 0 ? at : 1].label });
      }
      db.refreshStage(ticket);
    });
    n++;
  }
  return n;
}

// Rewrite an open, unanswered question in plain words, in place (owner, 2026-12-09: the audit choices were "human unreadable").
// { round, text, choices }: the choices keep their order and count, so each still maps to the same pick key; the picks' labels follow
// the new labels, so an answer by the new label (or the old slug) resolves. The entry as it was asked stays; the reader's view
// (question_views) holds the new wording, and a note entry records what it replaced. Throws { status, message } for a refusal.
export function rewriteQuestion(db, ticket, { round, text, body, choices, suggestion, evidence, commands, multi } = {}) {
  const refuse = (status, message) => Object.assign(new Error(message), { status });
  const label = c => (typeof c === 'string' ? c : c?.label);
  return db.tx(() => {
    const asked = db.entries(ticket, 'question').find(e => e.round === round);
    if (!asked) throw refuse(409, 'no question in that round');
    if (db.entries(ticket, 'answer').some(e => e.round === round)) throw refuse(409, 'the question is answered');
    const open = db.openQuestion(ticket);
    if (!open || open.round !== round) throw refuse(409, 'that round is not the open question');
    if (typeof text !== 'string' || !text.trim()) throw refuse(400, 'text is the new wording of the question');
    const old = open.body.choices ?? [];
    // A question with picks keeps its count, so each choice still maps to its pick. One with none may be asked again item by item.
    const fixed = (open.body.picks ?? []).length > 0;
    if (!Array.isArray(choices) || !choices.length || (fixed && choices.length !== old.length)) throw refuse(400, `choices must keep the count (${old.length})`);
    const next = choices.map(c => ({ label: String(label(c) ?? '').trim(), ...(typeof c?.description === 'string' && c.description.trim() ? { description: c.description.trim() } : {}), ...(typeof c?.image === 'string' && c.image ? { image: c.image } : {}), ...(Array.isArray(c?.images) && c.images.length ? { images: c.images.filter(x => typeof x?.image === 'string' && x.image).slice(0, 20).map(x => ({ label: String(x.label ?? '').trim().slice(0, 80), image: x.image })) } : {}) }));
    if (next.some(c => !c.label)) throw refuse(400, 'every choice needs a label');
    if (new Set(next.map(c => c.label.toLowerCase())).size !== next.length) throw refuse(400, 'choice labels must differ');
    const picks = (open.body.picks ?? []).map((p, i) => ({ ...p, label: next[i].label }));
    const was = label(old.find(c => label(c) === open.body.suggestion)) ?? null;
    const at = was === null ? -1 : old.findIndex(c => label(c) === was);
    const sug = typeof suggestion === 'string' && suggestion.trim() ? suggestion.trim() : at >= 0 ? next[at].label : open.body.suggestion;
    const ev = Array.isArray(evidence) && evidence.length ? evidence.map(String) : picks.length ? picks.map(p => `${p.label}: ${p.text ?? ''}`.trim()) : open.body.evidence;
    const cmds = Array.isArray(commands) ? commandsOf({ commands }) : commandsOf({ commands: open.body.commands });
    const plain = cmds.length ? plainTitle(text, cmds) : text.trim();
    if (!plain) throw refuse(400, 'text must say in plain words what to do, without the command');
    // A long new wording is split like an agent's question: a whole short title, and the rest in the body. Never cut.
    const { text: title, body: detail } = titled({ text: plain, body: typeof body === 'string' && body.trim() ? body.trim().slice(0, QUESTION_CHARS) : undefined });
    const faults = choiceFaults({ text: title, choices: next, multi: typeof multi === 'boolean' ? multi : open.body.multi === true, report: documentsOf(open.body).length > 0 });
    if (faults.length) throw refuse(400, `the question is refused: ${faults.join('; ')}`);
    db.setQuestionView(ticket, round, { ...(db.questionView(ticket, round) ?? {}), text: title, ...(detail ? { body: detail } : {}), ...(cmds.length ? { commands: cmds } : {}), choices: next, suggestion: sug, evidence: ev, ...(typeof multi === 'boolean' ? { multi } : {}), ...(picks.length ? { picks } : {}) });
    db.addEntry({ ticket, kind: 'note', key: `q-rewrite:${ticket}:${round}:${db.now()}`, body: { text: `The question of round ${round} was written again in plain words. It first read: ${String(open.body.text ?? '').replace(/\s+/g, ' ').slice(0, 300)}` } });
    db.refreshStage?.(ticket);
    return { ticket, round, choices: next.length };
  });
}
