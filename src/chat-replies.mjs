// `questions check chat-replies` (docs/reference/questions.md): one number, the newest real chat messages in a row that got a reply.
// It reads the chat entries and the engine log, and changes nothing. A planted question is left out (src/chat-presses.mjs).
import { isPlanted } from './chat-presses.mjs';
import { REPLY_MS } from './question-chat.mjs';

export const SLOW_MS = 30_000; // a reply later than this adds nothing
export const WINDOW = 10; // one failure among this many newest messages is allowed; a second one resets the count
const ERROR_LINE = /^(\S+) question-chat error (\S+) (\S+) /;

// Every real owner message with how it ended, oldest first: { ticket, id, at, verdict, why }.
// verdict: good, slow (replied after SLOW_MS: adds nothing), failed (a named failure), wait (younger than REPLY_MS, no end yet),
// lost (no reply and no failure mark after REPLY_MS: resets) or misplaced (its reply sits on another question: resets).
export function readMessages(db, now) {
  const tickets = [...new Set(db.entriesAfter(0, { kind: 'chat' }).map(e => e.ticket))].filter(t => !isPlanted(t));
  const rows = tickets.flatMap(t => db.entries(t, 'chat').map(e => ({ ...e, ticket: t })));
  const out = [];
  for (const m of rows.filter(e => e.body.from === 'owner')) {
    const ends = rows.filter(e => e.body.from === 'agent' && e.body.to === m.key);
    const reply = ends.find(e => !e.body.failed && String(e.body.text ?? '').trim());
    const base = { ticket: m.ticket, id: m.key, at: m.at, failed: ends.some(e => e.body.failed) };
    if (reply && (reply.ticket !== m.ticket || (reply.round ?? null) !== (m.round ?? null))) out.push({ ...base, verdict: 'misplaced', why: `its reply is on ${reply.ticket} round ${reply.round ?? '-'}, not on its own question` });
    else if (reply) out.push({ ...base, verdict: reply.at - m.at > SLOW_MS ? 'slow' : 'good', why: '' });
    else if (base.failed) out.push({ ...base, verdict: 'failed', why: 'the reply failed' });
    else out.push({ ...base, verdict: now - m.at > REPLY_MS ? 'lost' : 'wait', why: 'no reply and no failure mark after 90 seconds' });
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

// { count, why }. A failure adds nothing and resets nothing, unless another failure is among the newest WINDOW messages: then it resets.
// A lost or misplaced message resets. After that, the log: an error line of the reply agent or a chat route that is newer than the oldest
// counted message and that no message shows as a named failure resets the count to 0. `why` has one line for each reset cause.
export function chatReplies(db, logText, now = db.now()) {
  const msgs = readMessages(db, now);
  let count = 0, start = null;
  const why = [], seen = [];
  for (const m of msgs) {
    const stamp = `${new Date(m.at).toISOString()} ${m.ticket} ${m.id}`;
    if (m.verdict === 'good') { if (!count) start = m.at; count++; }
    else if (m.verdict === 'failed') {
      if (seen.slice(-(WINDOW - 1)).includes('failed')) { count = 0; why.push(`${stamp}: a second failure among the newest ${WINDOW} messages`); }
    } else if (m.verdict === 'lost' || m.verdict === 'misplaced') { count = 0; why.push(`${stamp}: ${m.why}`); }
    if (m.verdict !== 'wait') seen.push(m.verdict === 'failed' ? 'failed' : 'ok');
  }
  const named = new Set(msgs.filter(m => m.failed).map(m => m.id));
  for (const line of String(logText ?? '').split('\n')) {
    const x = ERROR_LINE.exec(line);
    if (!x || (x[3] !== '-' && named.has(x[3]))) continue;
    if (count && Date.parse(x[1]) > start) { count = 0; why.push(`log: ${line.slice(0, 200)}`); }
  }
  return { count, why };
}
