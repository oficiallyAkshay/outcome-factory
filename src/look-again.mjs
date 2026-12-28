// A build whose one open part is that something still runs (a long job, a deploy, a backup) does not close Done with that part
// filed as a new ticket: its run waits and looks again later, and a waiting run holds no slot (src/router.mjs workingRuns counts
// running runs only). Live, 2026-12-22: a ticket that watched a job of about 10 hours ended done with "the job still runs" open; the
// engine closed it and filed that part as a new ticket, and nine minutes later that ticket did the same. Each pass took a slot and an
// agent, and the outcome showed a done ticket for work that was not done.
// The build says so with "waitsFor": "look-again" and "lookIn" (minutes to the next look). A build that names such a part as left
// undone is asked for that wait once; when it names the part again, the engine sets the wait itself, longer at each look.
import { time, backoff } from './until.mjs';

export const LOOK = 'look-again';
export const LOOK_MIN_MS = 60_000, LOOK_MAX_MS = 24 * 3600_000, LOOK_BASE_MS = 30 * 60_000;
// A look at work the run started in the background on its own machine keeps that machine for at most this long.
export const BACKGROUND_MAX_MS = 2 * 3600_000;

// The time to the next look: the build's own minutes, kept between a minute and a day; without them, 30 minutes at the first look
// and twice that at each next one, up to a day.
export const lookMs = (minutes, n) => (Number.isFinite(minutes) && minutes > 0
  ? Math.min(LOOK_MAX_MS, Math.max(LOOK_MIN_MS, Math.round(minutes * 60_000))) : backoff(n, LOOK_BASE_MS, LOOK_MAX_MS));
export const lookUntil = (db, ms) => time(db.now() + ms);

// The instruction the resumed agent reads at the look.
// A look after the merge (src/runner.mjs lookAfterMerge) says the change is merged, and how a fault found then goes out.
export const lookCame = l => l.lost ? `The machine that held your background work was lost before look ${l.n}, so that work ended and its output is gone${l.reason ? ` (${l.reason})` : ''}. Only the files committed on your branch came along: run git status and git log to see which. Start the work again where it needs to be, run it in the foreground when it fits in the step, and end done when it is finished.` : `${l.merged ? 'Your change is merged. ' : ''}It is time for look ${l.n}: you waited for what still ran${l.reason ? ` (${l.reason})` : ''}. Look at it now. When it has ended, finish the work and end done.${l.merged ? ' When what you see is wrong, start from the newest main (git fetch origin, then git reset --hard origin/main: your commits are on main), commit the fix and end done: it goes out as a second change on this ticket.' : ''} When it still runs, end with "status":"waiting", "waitsFor":"${LOOK}", "lookIn": the minutes until the next look and "watches": what it watches, as {"type":"ticket","id":".."}, {"type":"pull-request","repo":"..","number":..}, {"type":"release","tool":".."} or {"type":"process","pid":..}; when only time must pass and none of those ends the wait, {"type":"time","at":<the end time, within 24 hours, as a date or milliseconds>} with the reason in "result".`;

// A wait for time alone, on a ticket whose Done when line has a proof: the proof reads a number over time, so the ticket's own wait
// repeats it (live, 2026-12-23: a merged fix waited 720 minutes for "over 12 hours", and the proof's count started again after it).
export const timeOnly = (db, ticket, watch) => {
  if (watch?.thing?.type !== 'time' || !ticket?.parent) return false;
  const have = db.lines(ticket.parent);
  return [].concat(ticket.line ?? []).some(n => have.find(l => l.line === n)?.proof);
};
export const TIME_BACK = `You ended with a wait for time to pass, and this ticket's Done when line has a proof, which reads a number over time. Waiting here repeats the proof's own check and holds the line. When all that is left is to read a number over time, end done: the proof reads it. When real work is left to do, send the same wait again and it stands. Send the whole RESULT line again.`;

// The send-back of a result whose `leftOut` has a part in state running or own (or a new part that copies the ticket).
// `answers`: the rounds of the owner's earlier answers on this ticket, { ticket, round } each. With none, the text is as it was.
// `alone`: the new parts of a ticket under no open outcome: no review reads them, so they are its own.
export const LOOK_BACK = (runs, own, answers = [], alone = []) => [
  runs.length && `Your result names as open only that something still runs: ${runs.map(p => `"${p.slice(0, 300)}"`).join('; ')}. That is no missing part: this ticket waits for it, unless it is only a number read over time on a line with a proof: the proof reads that, so end done.`,
  own.length && `These open parts say the same as this ticket's own Done when: ${own.map(p => `"${p.slice(0, 300)}"`).join('; ')}. They are this ticket itself, so it stays open. Do not wait for your own work: the engine sends you back to it right after the merge, so finish it now when you can.`,
  alone.length && `This ticket is under no open outcome, so no review reads what it leaves open: ${alone.map(p => `"${p.slice(0, 300)}"`).join('; ')}. These parts are its own work: the engine files no ticket for them and this ticket stays open.`,
  answers.length && `The owner answered earlier: ${answers.map(a => `${a.ticket} round ${a.round}`).join(', ')}. A part which one of those answers dropped or skipped is marked "skipped":{"ticket":"..","round":..} on its "leftOut" entry, with that ticket and round, and is never asked again: mark it and end done.`,
  `Build what can be built now. When the rest needs time, end with "status":"waiting", "waitsFor":"${LOOK}", "lookIn": the minutes until it is worth a look again and "watches": what it watches, as {"type":"ticket","id":".."}, {"type":"pull-request","repo":"..","number":..}, {"type":"release","tool":".."} or {"type":"process","pid":..}; when only time must pass and none of those ends the wait, {"type":"time","at":<the end time, within 24 hours, as a date or milliseconds>} with the reason in "result". The engine holds no slot while it waits and starts this ticket again then. Send the whole RESULT line again.`,
].filter(Boolean).join(' ');

// A wait whose reason says the owner must answer (an approval, a yes, a choice) is no wait for time: nothing in time ends it, and no
// question was open, so he saw nothing (live, 2026-12-24: a run waited hours "for owner approval of the 10 remaining pictures"
// and an outcome of about 60 tickets stood still). A time-only wait like that goes back once to end with a question that holds what he
// must judge; when it names none again, the engine opens the question itself from the reason.
// Only a wait for an answer of his counts: his yes, approval, call, choice or pick, or that he must answer, approve, decide or sign in.
// A ruling he already gave (as the owner ruled, the owner said, by the owner's ruling of) is no wait for him.
const ANSWER = 'yes|approval|approve|call|choice|pick|answer|decision|go-ahead|sign-in';
const OWNER = "(?:the )?owner(?:'s)?";
const ASKS = [
  new RegExp(`\\b(?:his|${OWNER}) (?:${ANSWER})\\b`, 'i'),
  new RegExp(`\\b(?:for|until|awaits?|awaiting) ${OWNER}(?: to (?:answer|approve|decide|sign in|pick|choose|say))?\\s*(?:$|[,.;:])`, 'i'),
  new RegExp(`\\b${OWNER} (?:must|has to|have to|needs to|should|will have to|to) (?:still )?(?:answer|approve|decide|sign in|pick|choose|say|give)\\b`, 'i'),
  /\b(?:needs|requires?) (?:the )?owner\b/i,
];
export const namesOwner = reason => ASKS.some(re => re.test(String(reason ?? '')));
export const OWNER_BACK = `You ended with a wait for time to pass, but your reason says the owner must answer. Time never ends that wait, and no question is open, so he sees nothing. End with "status":"blocked" and a question that holds what he must judge (pictures included, as "attachments" and each choice's "image"), with "choices", a "suggestion" and "evidence". When you wait for another ticket's question instead, end waiting with "waitsOn": that ticket. Send the whole RESULT line again.`;
// The question the engine opens from the reason when the run names none.
// The title holds the whole reason, or its first whole clause: never a cut in the middle of one. A reason that cannot be read as
// something to approve gets a plain title that asks for his answer, and the full reason stays in the body.
const APPROVABLE = /\b(?:yes|approval|approve|ok|go-ahead)\b/i;
const titleOf = r => {
  const fits = t => `Do you approve: ${t}?`.length <= 120;
  if (APPROVABLE.test(r) && fits(r)) return `Do you approve: ${r}?`;
  const clause = r.split(/[;:,]| - | — /)[0].trim();
  if (APPROVABLE.test(clause) && fits(clause)) return `Do you approve: ${clause}?`;
  return 'The run waits for your answer. What do you decide?';
};
export const ownerQuestion = (reason, ticketId) => {
  const r = String(reason ?? '').replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '');
  return {
    text: titleOf(r),
    body: `The run of ${ticketId} waits for you: ${r}. Nothing else will end this wait. Answer, and the run goes on.`,
    choices: [{ label: 'Yes, go on', description: 'The run goes on with what it asked you to approve.' }, { label: 'No, hold it', description: 'The run stays stopped until you say what to change.' }],
    suggestion: 'Yes, go on', evidence: [r], class: 'owner', needsOwner: true,
  };
};
