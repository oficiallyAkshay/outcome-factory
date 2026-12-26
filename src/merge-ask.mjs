// The body of the question "Merge it?": what changes, on which page or screen, and what he sees different (OSS-5837).
// A body that is only the ticket's title tells him nothing, so the engine refuses to post it and asks the agent for the words.
const WORDS = 20;
const norm = t => String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const firstSentence = t => {
  const s = String(t ?? '').replace(/`/g, '').split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).find(Boolean) ?? '';
  const w = s.split(/\s+/).filter(Boolean);
  return w.length > WORDS ? `${w.slice(0, WORDS).join(' ')}…` : s;
};
const sentence = t => (/[.!?…]$/.test(t) ? t : `${t}.`);

// The words an agent's outputs give: its result line (what changed) and its note (what a user sees).
export function changeWords(outputs, title) {
  const outs = Object.values(outputs ?? {}).filter(o => o && typeof o === 'object');
  const pick = key => outs.map(o => firstSentence(o[key])).find(s => s && norm(s) !== norm(title)) ?? '';
  const change = pick('result') || pick('note') || pick('title');
  const sees = [pick('note'), pick('picture')].find(s => s && norm(s) !== norm(change)) ?? '';
  return { change, sees };
}

// n: the number of its pull request, or null while it has none.
// { body, faults }: faults is empty when the body names the page, the change and (when given) what he sees.
export function mergeBody({ title, files = [], pages = [], outputs, n }) {
  const { change, sees } = changeWords(outputs, title);
  const shown = [...new Set(pages.map(f => String(f).split('/').pop()))].slice(0, 3);
  const faults = [!change && 'it does not say in words what changes (its title alone is no answer)'].filter(Boolean);
  const where = shown.length ? shown.join(', ') : 'the screens in the pictures';
  const body = [`${n === null || n === undefined ? 'This work' : `Pull request ${n}`} changes ${where}.`, change && `What changes: ${sentence(change)}`, `What you see different: ${sentence(sees || 'the pictures show the new look')}`].filter(Boolean).join('\n');
  return { body, faults };
}

export const MERGE_ASK_BACK = faults => `The merge question for the owner was refused: ${faults.join('; ')}. Give "result" as one plain sentence on what changes, which page or screen, and "note" as one plain sentence on what the owner sees different. Send the whole RESULT line again.`;
