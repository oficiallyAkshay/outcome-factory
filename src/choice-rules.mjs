// The owner decides on each thing by itself (owner, 2026-12-09, said twice: "Which of the eight faults do you want fixed? Fix all 8 /
// Fix the numbers I name / Fix none" is a critical error). One choice for each thing, `multi`, and each choice says its impact.
// The agent contract asked for this and agents ignored it, so the engine refuses the question and asks the agent again.
import { reEscape } from './text.mjs';

const WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const NUM = `(?:\\d{1,3}|${WORDS.join('|')})`;
const FOUND = 'faults?|findings?|defects?|bugs?|issues?|problems?'; // what a review finds: each one is a thing to decide on
const OTHER = 'fixes|changes|things|items|suggestions|recommendations'; // a thing to decide on only when the question asks "which"
const BETWEEN = '(?:(?!(?:of|in|to|on|for|and|or|times)\\b)[\\w-]+\\s+){0,4}?';
const VERB = '(?:fix|keep|file|apply|do|take|accept|approve|address|change|repair|include|build|ship)';

const BUNDLES = [
  // "Fix all 8", "Keep all eight faults" (not "Keep all 90 days of logs")
  new RegExp(`(?:^|\\b${VERB}\\s+)all\\s+(?:of\\s+)?(?:(?:the|these|those)\\s+)?${NUM}(?:\\s+${BETWEEN}(?:${FOUND}|${OTHER})\\b|\\s*(?:$|[,.;:!()]))`, 'i'),
  new RegExp(`\\b${VERB}\\s+(?:all\\s+(?:of\\s+)?(?:them|these|those)|all\\s+(?:(?:the|these|those)\\s+)?(?:${FOUND})|them\\s+all)\\b`, 'i'),
  // "the numbers I name": the owner types the list that the choices should be
  /\b(?:numbers|ones|items|faults|findings)\s+(?:that\s+)?i\s+(?:will\s+)?(?:name|list|type|give|specify|choose|pick|say|tell)\b/i,
  /\bi(?:'ll| will)\s+(?:name|list|type)\s+(?:the\s+|which\s+)?(?:numbers|ones)\b/i,
];
// A bare "Fix all" is a bundle when there is something else to pick beside it.
const BARE = new RegExp(`^(?:yes,?\\s+)?(?:${VERB}\\s+(?:all|everything|some|only some)|all(?:\\s+of\\s+(?:them|these))?)[.!]?$`, 'i');
// "None of these", "Fix none", "Something else": no thing of its own.
const NO_THING = /^(?:(?:fix|keep|file|change|do)\s+)?(?:none(?:\s+of\s+(?:these|them))?|nothing|neither|something else|other)[.!]?$/i;

export const isThing = c => !NO_THING.test(String(c?.label ?? '').trim());

// The count of findings a question asks the owner to decide among, or null. A count that is only told ("This fixes 3 bugs. Merge it?")
// asks nothing about them.
function countAsked(text, labels) {
  const t = String(text ?? '').replace(/\s+/g, ' ');
  const counted = new RegExp(`(?<![\\w#.-])(${NUM})\\s+${BETWEEN}(${FOUND}|${OTHER})\\b`, 'gi');
  const asks = t.split(/(?<=[.?!])\s+/).filter(s => s.endsWith('?'));
  for (const m of t.matchAll(counted)) {
    const n = Number(m[1]) || WORDS.indexOf(m[1].toLowerCase()) + 2;
    if (n < 2) continue;
    const phrase = reEscape(m[0]);
    const found = new RegExp(`^(?:${FOUND})$`, 'i').test(m[2]);
    const which = new RegExp(`\\bwhich\\s+(?:ones?\\s+)?(?:of\\s+)?(?:(?:the|these|those)\\s+)?${phrase}`, 'i').test(t)
      || new RegExp(`\\bwhich\\s+(?:of\\s+(?:them|these|those)\\b|(?:${FOUND})\\b)`, 'i').test(t);
    const them = found && (asks.some(s => new RegExp(`\\b(?:fix|file|apply|address|correct|repair|keep)\\s+(?:all\\s+)?(?:of\\s+)?(?:them|these|those|(?:(?:the|these|those)\\s+)?${phrase})\\b`, 'i').test(s)
      || /\b(?:them|these|those)\s+(?:fixed|filed)\b/i.test(s)) || labels.some(l => /^(?:yes,?\s+)?(?:fix|keep)\s+(?:all|none|some|them)\b/i.test(l)));
    if (which || them) return { n, noun: m[2], found };
  }
  return null;
}

// Why a question may not reach the owner, as sentences the agent can act on; [] when it may.
// strict: the question comes from an agent (a blocked RESULT, a review). Then a choice given as an object, or any choice of a `multi`
// question, needs its description too; only a pair of plain words ("Yes" / "No") goes without.
// report: the question carries a report and its choices are ways to apply it, so in a pick of one "Build everything" is one way.
export function choiceFaults({ text, choices = [], multi = false, report = false } = {}, { strict = false } = {}) {
  const list = (choices ?? []).map(c => (typeof c === 'string' ? { label: c, bare: true } : c)).filter(c => typeof c?.label === 'string');
  const labels = list.map(c => c.label.trim());
  const things = list.filter(isThing);
  const faults = [];
  const bundled = labels.filter(l => BUNDLES.some(p => p.test(l)) || (labels.length > 1 && BARE.test(l) && !(report && !multi)));
  if (bundled.length) faults.push(`the choice ${bundled.map(l => `"${l}"`).join(', ')} bundles several things into one: give one choice for each thing and set "multi": true`);
  const asked = countAsked(text, labels);
  if (asked && things.length < asked.n) faults.push(`the question names ${asked.n} ${asked.noun} and offers ${things.length} choice${things.length === 1 ? '' : 's'} for them: give one choice for each of the ${asked.n} and set "multi": true`);
  else if (asked?.found && !multi && !/\b(?:first|next)\b/i.test(text)) faults.push(`the owner may pick several of the ${asked.n} ${asked.noun}: set "multi": true`);
  if (things.length >= 3 || (strict && (multi || list.some(c => !c.bare)))) {
    const plain = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const silent = things.filter(c => !plain(c.description) || plain(c.description) === plain(c.label));
    if (silent.length) faults.push(`${silent.map(c => `"${c.label}"`).join(', ')} ${silent.length === 1 ? 'has' : 'have'} no "description" of its impact (what picking it changes for the owner)`);
  }
  return faults;
}

// The before and after pairs among the attached pictures, by file name: the name without its before/after word and its width.
const PICTURE = /\.(?:png|jpe?g|gif|webp)$/i;
export function pairsIn(names = []) {
  const marked = names.map(n => String(n).toLowerCase()).filter(n => PICTURE.test(n) && /(?<![a-z])(?:before|after|pair)(?![a-z])/.test(n));
  return new Set(marked.map(n => n.replace(PICTURE, '').replace(/(?<![a-z0-9])(?:before|after|pair|390|768|1280|1440|1500)(?![a-z0-9])/g, '').replace(/[^a-z0-9]+/g, ' ').trim())).size;
}

// Several pairs shown loose (owner, 2026-12-09: "Each individual before-after pair should be a individually selectable multoption").
// One pair is the picture of one decision and may stay as it is.
export function pairFaults({ choices = [], multi = false } = {}, names = []) {
  const n = pairsIn(names);
  if (n < 2) return [];
  const pictured = (choices ?? []).filter(c => c?.image || c?.images?.length).length;
  if (multi && pictured >= 2) return [];
  return [`you attached ${n} before and after pairs, and ${pictured < 2 ? 'the choices do not carry them' : 'the owner cannot tick several'}: give one choice for each pair, name that pair's picture file in its "image", and set "multi": true`];
}

// What the agent reads when its question is refused.
export const askAgain = (text, faults) => `The engine refused your question (${String(text ?? '').slice(0, 1500)}): ${faults.join('; ')}. `
  + 'Ask it again. Each thing the owner can decide on is its own choice {"label","description","image"}: the description says the impact of picking it, "image" is the file name of its picture in "attachments" (before and after side by side) when it can be seen, and "multi": true lets him tick several. Never one choice for all of them, and never a choice that asks him to type which ones.';

// ---- Settled asks ----------------------------------------------------------------------------------------------------
// The owner is never asked what no answer can change, nor the same thing twice (owner, 2026-12-09: "May the engine push" came three
// times in a row after he had picked every fix). An agent run pushes its own branches and posts by itself; the pull request and the
// merge are the engine's. So no question asks leave for one of these acts, or asks the owner to do it.
const ASKS = '(?:may|can|could|shall|should|will|would)\\s+(?:the\\s+engine|this\\s+(?:run|build|agent)|you|i|we)';
const REF = '(?:(?:[\\w-]+\\s+){0,4}?(?:(?:review|of)\\/[\\w./-]+|branch(?:es)?\\b|commits?\\b)|(?:it|them)\\b)';
const ACT = `(?:push\\s+${REF}|open\\s+(?:a|the)\\s+(?:pull\\s+request|pr)\\b|merge\\s+(?:it|them|this\\s+(?:change|branch|pull\\s+request)|(?:the\\s+)?(?:branch|pull\\s+request|pr)\\b|[^?]{0,60}?\\b(?:into|to)\\s+main\\b)|post\\s+(?:[^?]{0,80}?\\b(?:pictures|pick\\s+table|comment|report)\\b|(?:it|them)\\s+on\\s+the\\s+ticket))`;
const OWNED = [
  new RegExp(`\\b${ASKS}\\s+(?:\\w+\\s+){0,2}?${ACT}`, 'i'),
  new RegExp(`\\b(?:allow|permission\\s+to|let\\s+(?:me|the\\s+engine|this\\s+run))\\b[^?]{0,40}?\\b${ACT}`, 'i'),
  /\b(?:may|should|can)\b[^?]{0,80}?\bbe\s+(?:pushed|merged\s+(?:into|to)\s+main)\b/i,
  /\bdo\s+you\s+want\b[^?]{0,80}?\bpushed\b/i,
  /\bgit\s+push\b[^\n`]*?\b(?:review|of)\//i,
];

// A choice without its number ("Finding 1: x", "Fix 1: x" and "1. x" are one thing).
const thing = c => String((typeof c === 'string' ? c : c?.label) ?? '').toLowerCase().replace(/^\s*(?:(?:finding|fix|option|change|item)\s*)?#?\d+\s*[.):-]\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const thingsOf = choices => (choices ?? []).map(c => (typeof c === 'string' ? { label: c } : c)).filter(c => c?.label && isThing(c)).map(thing);
const choiceLabels = choices => (choices ?? []).map(c => plainText(typeof c === 'string' ? c : c?.label)).filter(Boolean);
const plainText = t => String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Why an agent's question is settled before it is asked, as sentences the agent can act on; [] when it may be asked. answered: the
// ticket's answered questions (src/questions.mjs, answeredAsks). An answer with words of its own changed something, so a question
// after it is a new one.
export function settledFaults({ text, choices = [], multi = false, commands = null } = {}, answered = []) {
  const asked = thingsOf(choices);
  const same = answered.findLast(p => {
    if (p.words) return false;
    const had = thingsOf(p.choices);
    if (multi && p.multi && asked.length >= 2 && asked.every(t => had.includes(t))) return true;
    if (p.texts.some(t => plainText(t) === plainText(text)) && asked.every(t => had.includes(t))) return true;
    // The same call asked in new words: his answer already holds one of the choices, whole (live, 2026-12-29: a question about a
    // picture offered "Retry the screenshot" and "Say in the pull request ...", and he had answered with those words).
    const said = plainText(p.said);
    return !p.multi && !multi && choiceLabels(choices).length >= 2 && choiceLabels(choices).some(l => l.length >= 12 && said.includes(l));
  });
  const faults = same ? [`the owner already answered this in round ${same.round}: ${same.said}`] : [];
  // A question that offers two real calls is no bare leave to push: a push named inside it does not settle it.
  const real = choiceLabels(choices).length >= 2 && (choices ?? []).some(c => !OWNED.some(p => p.test(typeof c === 'string' ? c : `${c?.label ?? ''}. ${c?.description ?? ''}`)));
  if (!real && [text, ...(commands ?? [])].some(t => OWNED.some(p => p.test(String(t ?? '')))))
    faults.push(`it asks leave to push, post, open a pull request or merge, which no answer changes${answered.length ? ` (the owner's last answer: ${answered.at(-1).said})` : ''}`);
  return faults;
}

export const askSettled = (text, faults) => `The engine did not show the owner your question (${String(text ?? '').slice(0, 1500)}): ${faults.join('; ')}. `
  + 'Do not ask it again: use what he already said and finish the work. Push your own branch, or the review branch the ticket asks for, yourself. Land the work as your prompt says.';

// A choice that has the engine act on the run's branch ("The engine resets the branch", "Let the engine force-push the clean
// commit"). An answer is stored and handed to the build as words: no code resets, rewrites or force-pushes a branch for it. So the
// engine never takes such a choice by itself (src/questions.mjs settleChoice), and the build gets the question back once with what
// the engine does do (src/runner.mjs): at its push it sets a private author or committer to its own identity, and a build that must
// rewrite its branch runs on the engine machine, where its push with a lease can land.
const BRANCH_ACT = '(?:re-?sets?|re-?writes?|re-?authors?|rebases?|squash(?:es)?|amends?|force[- ]?push(?:es)?|cleans?|repairs?|re-?creates?|replaces?|deletes?|drops?)';
const BRANCH = '(?:branch(?:es)?|commits?|history|authors?|committers?)';
const ENGINE_ACTS = [
  new RegExp(`\\bengine(?:\\s+machine)?\\s+(?:(?:will|can|could|should|must|may|then|now|itself|to)\\s+){0,3}${BRANCH_ACT}\\b[^.;?]{0,80}?\\b${BRANCH}\\b`, 'i'),
  new RegExp(`\\b(?:let|have|ask|make|wait\\s+for)\\s+the\\s+engine\\s+(?:to\\s+)?${BRANCH_ACT}\\b`, 'i'),
  new RegExp(`\\b${BRANCH}\\b[^.;?]{0,60}?\\b(?:re-?set|re-?written|re-?authored|rebased|squashed|amended|force[- ]?pushed|cleaned|repaired|re-?created|replaced)\\s+by\\s+the\\s+engine\\b`, 'i'),
];
export const engineAct = c => ENGINE_ACTS.some(p => p.test(typeof c === 'string' ? c : `${c?.label ?? ''}. ${c?.description ?? ''}`));
export const engineActs = ({ choices = [] } = {}) => (choices ?? []).filter(engineAct).map(c => (typeof c === 'string' ? c : c.label));
// A question of class 'other' whose only call is for the engine to run the step again, or to run a step on the engine machine, is no
// question for the owner (live, 2026-12-29: "Run `outcome-factory faults --reports` on the engine machine", "Can the engine run this
// ticket again", "Retry the merge later"; the owner answered one: "This is a machine step, not a question for the owner"). The call is
// the suggestion, or, with no suggestion, every choice. The runner ends such a question as a failed step (src/runner.mjs), which the
// retry rule runs again and counts as a stepfail entry (src/step-fails.mjs).
// The call must open with the run again, so "Set up the browser, then retry" (a different cause, src/ask-cause.mjs) is not read as one.
const START = '^\\W*(?:(?:let|have|ask|wait\\s+for)\\s+the\\s+engine\\s+(?:to\\s+)?|can\\s+the\\s+engine\\s+)?';
const MACHINE_STEP = [
  new RegExp(`${START}(?:re-?runs?|retry|retries)\\b`, 'i'),
  new RegExp(`${START}(?:run|runs|try|start|restart|check|read)\\b[^.;?]{0,60}?\\bagain\\b`, 'i'),
  /\b(?:on|from|at|by)\s+the\s+engine(?:'s)?\s+(?:machine|mac|host)\b/i,
  /\bengine\s+machine\b/i,
];
const callText = c => (typeof c === 'string' ? c : `${c?.label ?? ''}. ${c?.description ?? ''}`);
export const machineStep = c => MACHINE_STEP.some(p => p.test(callText(c)));
export function machineStepAsk({ suggestion, choices = [] } = {}) {
  const said = String(suggestion ?? '').trim();
  if (said) return machineStep(said);
  const list = (choices ?? []).filter(c => c && (typeof c === 'string' || c.label));
  return list.length > 0 && list.every(machineStep);
}
export const MACHINE_BACK = 'The engine does not show the owner a question whose only call is a run again or a step on the engine machine. '
  + 'Do the work this machine can do, commit and push it, and end done. A last look at the live engine (a window drawn on its answers, a measured height) goes in "leftOut" as {"part":"<one yes or no question: where to look and what must be there>","state":"live"}: the engine makes it after the merge. '
  + 'When the work cannot go on without a thing this machine lacks, end blocked with "needs" naming it, never a question.';
export const askEngineAct = (text, labels) => `The engine did not show the owner your question (${String(text ?? '').slice(0, 1500)}): the choice ${labels.map(l => `"${l}"`).join(', ')} asks the engine to act on the branch, and no answer makes the engine do that. `
  + 'At its own push the engine already sets the author and committer of your commits to its identity when those are the only private words, so do not ask for that. '
  + 'Any other rewrite is your work, and this step now runs on the engine machine, where it can be done: change the commit that holds the fault (git commit --amend, or git reset --soft to the base and one clean commit) and end done. '
  + 'Ask again only for a call that is the owner\'s, with no choice that has the engine reset, rewrite or force-push a branch.';

// A question that carries a report or a plan offers what to do with it (owner, 2026-12-09: "it should suggest options on what to do with
// the report"): 2 or more ways, each with its effort and its impact.
export function reportFaults({ choices = [] } = {}, documents = 0) {
  if (!documents) return [];
  const list = (choices ?? []).filter(c => typeof c !== 'string' && c?.label && String(c.description ?? '').trim());
  return list.length >= 2 && list.length === choices.length ? [] : ['the question carries a report and does not offer 2 to 4 ways to apply it, each {"label","description"} with its effort and its impact in the description, one of them "Keep the report, build nothing"'];
}

// A choice that only promises a fact the run lacks ("The file is at this path; use it", "I will give the path of the file"): the
// fact is in no field of the choice, so taking it for the owner settles nothing and the run asks again (live, 2026-12-24, two rounds).
// The engine never takes such a choice by itself (src/questions.mjs settleChoice); with no other choice left, he is asked.
const FACT = '(?:path|value|address|url|link|id|number|name|location|folder|file|key|date|figure|answer)';
const PROMISES_FACT = [
  new RegExp(`\\bi\\s*(?:will|can|'ll|am going to)\\s+(?:give|provide|send|supply|share|tell|name|paste|upload|enter|type|write|attach)\\b[^.;?]{0,40}?\\b${FACT}\\b`, 'i'),
  new RegExp(`\\b(?:is|are|lives?)\\s+(?:at|in|on|under)\\s+(?:this|that|the following|the above)\\s+${FACT}\\b`, 'i'),
  new RegExp(`\\b(?:use|take)\\s+(?:this|that|the following|the above)\\s+${FACT}\\b`, 'i'),
];
export const promisesFact = c => PROMISES_FACT.some(p => p.test(typeof c === 'string' ? c : `${c?.label ?? ''}. ${c?.description ?? ''}`));

// A question that asks to skip, bypass or turn off a commit check, a push check, a hook or a key scan is the owner's alone: only his own
// words allow a skipped git hook (live, 2026-12-25: the engine answered two such questions itself). The engine never decides one,
// whatever class the run gave it (src/questions.mjs settleChoice), and the run gets it back once with SKIP_BACK (src/runner.mjs).
const GUARD = '(?:checks?|hooks?|scans?|gates?|screens?|verif\\w*|pre-?(?:commit|push))';
const SKIP = '(?:skip(?:s|ped|ping)?|bypass(?:es|ed|ing)?|disabl(?:e|es|ed|ing)|turn(?:ed|ing)?\\s+off|switch(?:ed|ing)?\\s+off|ignor(?:e|es|ed|ing)|overrid(?:e|es|den|ing)|waive[sd]?|suppress(?:es|ed|ing)?)';
const SKIPS_CHECK = [
  new RegExp(`\\b${SKIP}\\b[^.;?]{0,60}?\\b${GUARD}\\b`, 'i'),
  new RegExp(`\\b${GUARD}\\b[^.;?]{0,60}?\\b${SKIP}\\b`, 'i'),
  /--no-verify\b|\bHUSKY\s*=\s*0\b|\bSKIP=/i,
  // "Allow the merge commit; those keys are already on main": the scan is named in the question, the leave to commit in the choice.
  /\b(?:allow|let|permit|accept|approve)\b[^.;?]{0,40}?\b(?:commit|push)\b/i,
];
const SCAN = /\b(?:key|secret|leak|word)\s+(?:scan|check|screen)|\b(?:pre-?(?:commit|push)|hooks?)\b/i;
export function skipsCheck(q = {}) {
  const parts = (c) => (typeof c === 'string' ? c : `${c?.label ?? ''}. ${c?.description ?? ''}`);
  const asked = [q.text, q.body, q.suggestion].filter(Boolean).map(String);
  const picks = (q.choices ?? []).map(parts);
  const all = [...asked, ...picks];
  if (all.some(t => SKIPS_CHECK.slice(0, 3).some(p => p.test(t)))) return true;
  return SCAN.test(all.join('\n')) && all.some(t => SKIPS_CHECK[3].test(t));
}
export const SKIP_BACK = 'The check stays on. Fix what it names. If the finding is false, end with the rule and the file, and the check gets a ticket.';
