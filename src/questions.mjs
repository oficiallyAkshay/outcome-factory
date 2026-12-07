// Questions over many rounds. A note is read for what it asks, never matched to the offered choices.
// No timers: a question stays open until a note answers it.
import { openQuestion } from './router.mjs';

export function ask(db, ticket, { text, choices = [], suggestion = null }) {
  const round = db.entries(ticket, 'question').length + 1;
  db.addEntry({ ticket, kind: 'question', round, body: { text, choices, suggestion }, key: `q:${ticket}:${round}` });
  db.setStage(ticket, 'waiting');
  return round;
}

// interpret(note, question) -> { kind: 'answer' | 'question' | 'instruction', text }
// The agent adapter supplies it; a plain fallback treats every note as an answer.
export async function takeNote(db, ticket, note, { interpret = async n => ({ kind: 'answer', text: n.text }) } = {}) {
  const q = openQuestion(db, ticket);
  const read = await interpret(note, q?.body ?? null);
  const key = `n:${ticket}:${note.id}`;
  if (read.kind === 'question' || !q) {
    db.addEntry({ ticket, kind: 'note', body: { text: note.text, read }, key });
    return { kind: read.kind, round: q?.round ?? null, followUp: read.kind === 'question' };
  }
  db.addEntry({ ticket, kind: 'answer', round: q.round, body: { text: read.text, note: note.text }, key });
  if (db.ticket(ticket).stage === 'waiting') db.setStage(ticket, 'ready');
  return { kind: read.kind, round: q.round };
}
