// What a blocked agent's question is about, as a key that does not change with its words, and the rule that a choice naming an action
// names what performs it. A run asked the owner six times, on three tickets, for a signed-in browser that his answer "set up the
// browser, then retry" never set up: each ask had other words, so the check that refuses a repeat on unchanged state (src/db.mjs,
// addEntry) saw a new state, and the answer was only a retry.
import { browserCause } from './signed-in-browser.mjs';
import { answeredAsks } from './questions.mjs';

// The recognisers of a cause, each given the question and returning a key or null. A new missing thing is a new entry.
const CAUSES = [
  q => browserCause(q),
  // Any machine fact the engine hands a run as an OF_<THING>_ERROR variable, with the reason it gives.
  ({ text = '', body = '', evidence = null }) => {
    const m = /\bOF_([A-Z]+)_ERROR:\s*([^\n]{1,200})/.exec([text, body, ...[].concat(evidence ?? [])].map(String).join('\n'));
    return m ? `${m[1].toLowerCase()}: ${m[2].replace(/\s+/g, ' ').trim().toLowerCase()}` : null;
  },
];
export const causeOf = q => { for (const f of CAUSES) { const c = f(q ?? {}); if (c) return c; } return null; };

export const causeKey = (ticket, round) => `ask-cause:${ticket}:${round}`;

// The round of the ticket's last answered question when it was asked for this same cause and his answer was a choice with no words:
// he granted it, and what it named has not changed, so asking again adds nothing. Words of his own are new information: no repeat.
export function grantedRound(db, ticket, cause) {
  if (!cause) return null;
  const last = answeredAsks(db, ticket).at(-1);
  return last && !last.words && db.kv(causeKey(ticket, last.round)) === cause ? last.round : null;
}

// A choice whose label names an action must name what does it: a step the engine runs, or a hand step the question spells out.
const ACTION = /^\s*(?:set\s*up|setup|attach|start|turn\s+on|switch\s+on|enable|install|configure|connect|launch|sign\s+in|log\s+in)\b/i;
const ENGINE_RUNS = /\b(?:the\s+engine|this\s+run|a\s+(?:fix\s+)?ticket)\b[^.;]{0,80}\b(?:runs?|files?|sets?\s+up|starts?|attach(?:es)?|turns?\s+on|enables?|installs?|configures?|connects?|launch(?:es)?|does)\b/i;
const HAND_STEP = /\byou\s+(?:open|run|type|click|sign|install|log|set|start|turn|attach|connect|enter|press|do|launch|switch)\b/i;
export function unperformed({ choices = [], commands = null } = {}) {
  const hand = (commands ?? []).length > 0;
  return (choices ?? []).map(c => (typeof c === 'string' ? { label: c } : c)).filter(c => c?.label && ACTION.test(c.label)
    && !hand && !ENGINE_RUNS.test(String(c.description ?? '')) && !HAND_STEP.test(String(c.description ?? ''))).map(c => c.label);
}
export const askUnperformed = (text, labels) => `The engine did not show the owner your question (${String(text ?? '').slice(0, 1500)}): the choice ${labels.map(l => `"${l}"`).join(', ')} names an action, and nothing performs it, so picking it only runs the ticket again. `
  + 'Say in its description what does it: a step the engine runs ("The engine files a fix ticket that sets it up"), or a hand step of the owner that you spell out in "commands" (what he types or clicks). '
  + 'A choice with neither is not a choice. Ask again with that, or end blocked without the choice.';
