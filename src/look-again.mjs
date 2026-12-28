// A ticket closes when its work merges: it never waits to look again at what still runs (a long job, a deploy, a number read over
// time). The Done when line's proof reads what is left, on its own clock, and the engine wakes that proof once when the ticket closes
// (src/proof-schedule.mjs). Live, 2026-12-23: a merged fix waited 720 minutes for "over 12 hours", and the proof's count started
// again after it; a look-again held a line that its proof already read.
// A build that still ends with "waitsFor": "look-again" ends its step done with its reason as the result (src/runner.mjs).
export const LOOK = 'look-again';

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
