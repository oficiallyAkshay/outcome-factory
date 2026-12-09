// Questions over many rounds. A note is read for what it asks, never matched to the offered choices.
// No timers: a question stays open until a note answers it. A ticket has at most one open question.
import { openQuestion } from './router.mjs';
import { approvalKey, refusal } from './screen.mjs';
import { PUSH_TRIES } from './policy.mjs';

// The owner's classes: what a stop or a question touches. An install's config may give its own list; a class
// outside the list is 'other'.
export const CLASSES = ['money', 'client data', 'brand', 'security', 'release', 'other'];
export const classOf = (c, classes = CLASSES) => (classes.includes(c) ? c : 'other');

// Record a question: text, choices ({ label, description? }; a plain string is a label), the owner's class, a
// suggestion (the recommendation), evidence (a line or a list of lines) and attachments ({ hash, name, type }: blobs
// in the kernel, never inline). A bare ask, with no recommendation or no evidence, is refused. While one is open, a
// new ask adds nothing and returns the open round.
// cap: the question an outcome asks at its review round cap; its answer starts the round count again.
// screen: the approval key of an outbound screen stop (src/screen.mjs); its answer approves those lines only.
export function ask(db, ticket, { text, choices = [], suggestion = null, evidence = null, attachments = [], cap = false, screen = null, class: cls, classes }) {
  const typed = choices.map(c => (typeof c === 'string' ? { label: c } : c));
  // The open-question check and the new question are one transaction: two asks at once make one question.
  return db.tx(() => {
    const open = openQuestion(db, ticket);
    if (open) return open.round;
    if (!suggestion || !(Array.isArray(evidence) ? evidence.length : evidence))
      throw Object.assign(new Error('a question needs a recommendation and its evidence'), { kind: 'fatal' });
    const round = db.entries(ticket, 'question').length + 1;
    db.addEntry({ ticket, kind: 'question', round, body: { text, choices: typed, class: classOf(cls, classes), suggestion, evidence, attachments, ...(cap ? { cap: true } : {}), ...(screen ? { screen } : {}) }, key: `q:${ticket}:${round}` });
    db.refreshStage(ticket);
    return round;
  });
}

// Ask and post: a new question goes to the tracker (a comment) and to chat. An open question is not posted again.
// One channel that fails does not stop the other. base: the engine's address, which attachment links point at.
// The tracker post is owed while the question is open and no qt: entry records the landed comment (repost reads that).
export async function raise(db, ticket, q, { tracker, chat } = {}, { base = '', classes } = {}) {
  const before = openQuestion(db, ticket);
  const round = ask(db, ticket, { classes, ...q });
  if (before) return round;
  const text = questionText(ticket, round, openQuestion(db, ticket).body, base);
  await Promise.allSettled([
    toTracker(db, ticket, round, { tracker, base }),
    chat?.post?.(`${ticket}: ${text}`),
  ]);
  return round;
}

// Post a question to the tracker under its stable key, then record that it landed (qt:). A failed post, and a crash
// before the post, leave the question open with no qt: entry, so repost posts it again; the key keeps a retry from
// posting twice. Each failure is counted in entries (qf:); after PUSH_TRIES of them, or at once for a stop of the outbound
// screen (a retry cannot change it), one alarm on the ticket says why the post is owed. A post that lands clears it.
async function toTracker(db, ticket, round, { tracker, base = '' }) {
  if (!tracker?.comment) return;
  try {
    await tracker.comment(ticket, questionText(ticket, round, openQuestion(db, ticket).body, base), `q:${ticket}:${round}`);
    db.addEntry({ ticket, kind: 'note', round, body: { posted: 'tracker' }, key: `qt:${ticket}:${round}` });
    db.clearAlarm(`question:${ticket}:${round}`);
  } catch (e) {
    const tries = db.keyed(`qf:${ticket}:${round}:`).length + 1;
    if (tries <= PUSH_TRIES) db.addEntry({ ticket, kind: 'note', round, body: { unpushed: 'question', error: String(e?.message ?? e) }, key: `qf:${ticket}:${round}:${tries}` });
    if (tries >= PUSH_TRIES || e?.blocked || e?.kind === 'refused')
      db.alarm({ key: `question:${ticket}:${round}`, ticket, text: `question ${round} is not posted to the tracker${e?.blocked || e?.kind === 'refused' ? '' : ` after ${tries} tries`}: ${String(e?.message ?? e).slice(0, 300)}` });
  }
}

// Post again each open question whose tracker post has not landed.
export async function repost(db, adapters, { base = '' } = {}) {
  if (!adapters?.tracker?.comment) return;
  for (const ticket of db.openQuestionIds()) {
    const round = openQuestion(db, ticket)?.round;
    if (round && !db.keyed(`qt:${ticket}:${round}`).length) await toTracker(db, ticket, round, { tracker: adapters.tracker, base });
  }
}

function questionText(ticket, round, { text, choices = [], suggestion = null, evidence = null, attachments = [], class: cls }, base = '') {
  return [`Question ${round} on ${ticket}: ${text}`,
    choices.length ? `Choices: ${choices.map(c => (c.description ? `${c.label} (${c.description})` : c.label)).join(' / ')}` : '',
    cls ? `Class: ${cls}` : '',
    suggestion ? `Suggested: ${suggestion}` : '',
    ...[evidence ?? []].flat().map(e => `Evidence: ${e}`),
    ...attachments.map(a => `${a.name ?? 'Attachment'}: ${base}/api/blobs/${a.hash}`),
    'Reply in your own words.'].filter(Boolean).join('\n');
}

// A typed answer: the choice (a label the question offers) and free text, recorded with no agent in between.
// Returns false when that round already has its answer.
// The choice an answer made, read in one place. The API door records it; a typed note (tracker comment, chat
// reply) has none, so its words are matched to the question's choices: the whole text equals a choice, or exactly
// one choice starts a word in it. A negation ("not approved") or two matches decides nothing: null.
export function choiceOf(question, a) {
  if (a?.choice) return a.choice;
  const text = String(a?.text ?? a?.note ?? '').toLowerCase().trim();
  const choices = (question?.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label)).filter(Boolean);
  if (!text || !choices.length) return null;
  const whole = choices.find(c => String(c).toLowerCase() === text);
  if (whole) return whole;
  if (/\b(not|no|never|don'?t|do not|isn'?t|cannot|can'?t)\b/.test(text)) return null;
  const hit = choices.filter(c => new RegExp(`\\b${String(c).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text));
  return hit.length === 1 ? hit[0] : null;
}

export const answerInstruction = (question, choice, text) =>
  `You asked: ${question ?? ''}\nThe owner answered: ${[choice, text].filter(Boolean).join(': ')}`;

export function answer(db, ticket, { round, choice = null, text = '', note }) {
  const added = db.tx(() => {
    if (db.entries(ticket, 'answer').some(a => a.round === round)) return false;
    db.addEntry({ ticket, kind: 'answer', round, body: note === undefined ? { choice, text } : { choice, text, note }, key: `a:${ticket}:${round}` });
    // Every answer reaches an agent once, as an instruction (takeInstructions): the next agent step of any run sees it.
    // The runner writes the same key for a step that waited on this round, so the two never both deliver.
    const q = db.entries(ticket, 'question').find(e => e.round === round);
    db.addEntry({ ticket, kind: 'instruction', key: `answer:${ticket}:${round}`, body: { text: answerInstruction(q?.body?.text, choice, text) } });
    db.refreshStage(ticket);
    return true;
  });
  if (added) db.wake(); // an answer may resume a run: the controller reads it now, not at the next safety tick
  return added;
}

// interpret(note, question) -> { kind: 'answer' | 'question' | 'instruction', text }
// The agent adapter supplies it; a plain fallback treats every note as an answer.
// A note that is a question gets the reply job when `reply` holds the adapters ({ agent, tracker, chat }).
export async function takeNote(db, ticket, note, { interpret = async n => ({ kind: 'answer', text: n.text }), reply } = {}) {
  const q = openQuestion(db, ticket);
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
  const taken = db.tx(() => answer(db, ticket, { round: q.round, choice: choiceOf(q.body, { text: read.text }) ?? choiceOf(q.body, { text: note.text }), text: read.text, note: note.text })
    || (db.addEntry({ ticket, kind: 'note', body: { text: note.text, read }, key }), false));
  return taken ? { kind: read.kind, round: q.round } : { kind: 'note', round: q.round };
}

// The reply job: built in, no runbook. One agent step answers the note, and the reply goes where the note came
// from: chat (in the note's thread) or the tracker (a comment). It runs once per note.
export async function replyJob(db, ticket, note, { agent, tracker, chat } = {}) {
  const key = `r:${ticket}:${note.id}`;
  if (db.entries(ticket, 'reply').some(e => e.key === key)) return null;
  if (!agent) return null;
  const t = db.ticket(ticket) ?? { id: ticket };
  const question = openQuestion(db, ticket)?.body ?? null;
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

// The instructions an agent step receives: every instruction not yet given. An instruction counts as given only
// once an agent step finished with it (giveInstructions): a step that runs again (a retry, a resume) and a new run
// after a stopped one receive it again. `taken` collects the keys the step received.
export function takeInstructions(db, ticket, run, step, taken = []) {
  const all = db.entries(ticket, 'instruction');
  const given = new Set(all.filter(e => e.body.given).map(e => e.body.given));
  const out = [];
  for (const e of all) {
    if (e.body.given || given.has(e.key)) continue;
    taken.push(e.key);
    out.push(e.body.text);
  }
  return out;
}

// Mark the instructions a finished agent step received as given.
export function giveInstructions(db, ticket, run, step, keys) {
  for (const k of keys) db.addEntry({ ticket, kind: 'instruction', body: { given: k, run, step }, key: `g:${k}` });
}

// Let the stops of the outbound screen through only with an approval of this exact key. With none, the run stops with
// a typed question (Approve or Refuse) that carries the key; a Refuse answer is a refusal with the reason. A private
// word is never quoted in the question, nor a file name that may hold one.
const APPROVE = 'Approve', REFUSE = 'Refuse';
export function cleared(db, ticket, stops) {
  if (!stops.length) return;
  const key = approvalKey(stops);
  const q = db.entries(ticket, 'question').find(e => e.body?.screen === key);
  const a = q && db.entries(ticket, 'answer').find(x => x.round === q.round);
  const reason = stops.map(s => `${s.rule} (${s.lines.length} ${s.lines.length === 1 ? 'line' : 'lines'})`).join(', ');
  if (choiceOf(q?.body, a?.body) === APPROVE) return;
  if (a) throw refusal(`${reason}; the owner refused`);
  const quote = s => s.rule === 'private-words' ? s.lines.map(l => (l.sign === 'text' ? `the ${l.path} holds a private word` : 'a changed line or file name holds a private word'))
    : s.rule === 'deletions' ? [`${s.lines.length} removed lines`] : s.lines.map(l => `${l.path} ${l.sign}${l.text}`);
  const text = [`The outbound screen stopped this change: ${reason}.`, ...[...new Set(stops.flatMap(quote))]].join('\n');
  throw Object.assign(new Error(`outbound screen stopped: ${reason}`), { blocked: true, question: { text, choices: [APPROVE, REFUSE], screen: key, class: 'security', suggestion: REFUSE, evidence: `the screen's rules that stopped it: ${reason}` } });
}
