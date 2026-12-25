// The checkable rules of docs/plain-writing.md, run by the gate on a pull request's title and note (scripts/pr-kind.mjs).
// Each failure names the rule it breaks, by its number and name in the guide.
import { leaksIn, leakWords } from './leak-scan.mjs';

export const MAX_WORDS = 25;
export const JARGON = ['utilize', 'utilise', 'leverage', 'facilitate', 'enable', 'empower', 'streamline', 'seamless', 'seamlessly',
  'robust', 'holistic', 'synergy', 'paradigm', 'cutting-edge', 'best-in-class', 'world-class', 'e.g.', 'i.e.', 'etc.'];
// "is opened", "was given", "are being sent": a form of "be" then a past participle (regular, or a common irregular one).
const PASSIVE = /\b(?:is|are|was|were|be|been|being)\s+(?:\w+ed|given|made|done|sent|shown|taken|written|built|kept|found|run|set|held|known|seen)\b/i;

// Rule 7, says what changes: words that fit any change. A note made only of these names nothing a user can now do,
// so it is vague ("Improves your workflow."). The outcome review judges the rest of the rule (template/index/review.md).
export const VAGUE = ['a', 'an', 'the', 'your', 'you', 'our', 'its', 'it', 'and', 'or', 'of', 'to', 'for', 'with', 'in', 'on', 'is', 'are',
  'more', 'much', 'lots', 'all', 'some', 'many', 'several', 'various', 'misc', 'minor', 'general', 'overall', 'new', 'now',
  'better', 'easier', 'faster', 'smoother', 'nicer', 'improve', 'improves', 'improved', 'improvement', 'improvements',
  'enhance', 'enhances', 'enhanced', 'enhancement', 'enhancements', 'update', 'updates', 'updated', 'change', 'changes',
  'fix', 'fixes', 'tweak', 'tweaks', 'polish', 'thing', 'things', 'stuff', 'everything', 'something', 'workflow', 'workflows',
  'experience', 'usability', 'quality', 'performance', 'productivity', 'life', 'work', 'make', 'makes', 'help', 'helps',
  'support', 'way', 'ways', 'user', 'users', 'app', 'tool', 'product', 'system'];
export function vagueNote(note) {
  const words = String(note ?? '').toLowerCase().match(/[a-z0-9]+(?:[.'-][a-z0-9]+)*/g) ?? [];
  return words.every(w => VAGUE.includes(w))
    ? 'Rule 7, says what changes: the note could describe any change; name what a user can now do and what it acts on.' : null;
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const jargonIn = text => JARGON.filter(w => new RegExp(`(?<![\\w-])${escape(w)}(?![\\w-])`, 'i').test(text));
// Sentences: text ending in . ! or ? and followed by space and more text. A dot inside a word or number (v1.2, a.gif)
// ends nothing; the abbreviations in the jargon list are masked first, so their own rule names them.
const sentences = text => text.replace(/\b(?:e\.g|i\.e|etc)\./gi, 'x').split(/(?<=[.!?])\s+(?=\S)/).filter(s => s.trim());

// Rule 9, not about What's new: a note about the notes themselves tells a user nothing they can now do.
const ABOUT_NOTES = /\bwhat['’]?s new\b|\brelease notes?\b|\bnotes feed\b/i;
// Rule 11, felt by a user: words of a change only a developer feels (code, a route, the API, a schema, the command line).
// Such a change gets no note; it gets only its changelog entry, a file in docs/changes/.
export const DEVELOPER = /`|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\/api\/|\b(?:API|APIs|endpoint|endpoints|schema|schemas|CLI|SDK|webhook|webhooks|env var|environment variable|refactor|refactors|test suite|unit tests?|stack trace)\b/i;
export const TITLE_WORDS = [2, 6];
const key = s => String(s ?? '').trim().replace(/[.!?:]+$/, '').replace(/\s+/g, ' ').toLowerCase();

// The rules a title breaks, one plain sentence each. taken: the titles already in the notes feed.
export function titleFaults(title, taken = []) {
  const text = String(title ?? '').trim();
  if (!text) return ['Rule 8, a title: the note has no title; add one line "Title: <2 to 6 words on what the user can now do>".'];
  const faults = [];
  const count = text.split(/\s+/).length;
  if (count < TITLE_WORDS[0] || count > TITLE_WORDS[1]) faults.push(`Rule 8, a title: the title has ${count} word${count === 1 ? '' : 's'}; it needs ${TITLE_WORDS[0]} to ${TITLE_WORDS[1]}.`);
  if (ABOUT_NOTES.test(text)) faults.push("Rule 9, not about What's new: the title is about the notes themselves; name what the user can now do.");
  if (taken.some(t => key(t) === key(text))) faults.push(`Rule 10, no repeats: the notes feed already has the title "${text}"; give this note its own title, or leave the note out.`);
  return faults;
}

// The rules a note breaks, one plain sentence each; empty when the note passes.
export function noteFaults(note, words = leakWords()) {
  const text = String(note ?? '').trim();
  const faults = [];
  const n = sentences(text).length;
  if (n > 1) faults.push(`Rule 1, one sentence: the note has ${n} sentences.`);
  const count = text.split(/\s+/).filter(Boolean).length;
  if (count > MAX_WORDS) faults.push(`Rule 2, short sentences: the note has ${count} words; the most is ${MAX_WORDS}.`);
  const passive = PASSIVE.exec(text);
  if (passive) faults.push(`Rule 3, active voice: "${passive[0]}" is passive; say who does it.`);
  const jargon = jargonIn(text);
  if (jargon.length) faults.push(`Rule 5, no jargon: the note uses ${jargon.map(w => `"${w}"`).join(', ')}.`);
  if (leaksIn(text, words).length) faults.push('Rule 6, nothing private: the note holds a word or address the leak scan forbids.');
  const vague = vagueNote(text);
  if (vague) faults.push(vague);
  if (ABOUT_NOTES.test(text)) faults.push("Rule 9, not about What's new: the note is about the notes themselves; name what the user can now do.");
  const dev = DEVELOPER.exec(text);
  if (dev) faults.push(`Rule 11, felt by a user: "${dev[0]}" is a change only a developer feels; give it no note (write "No note: <why>") and give it only its changelog entry, a file in docs/changes/.`);
  return faults;
}

// A note of several sentences cut to its first sentence that passes every rule alone, or null when none does. The engine opens the
// pull request with it once the build's send-backs for the note are spent: a note rule never stops a build (a run broke 4 times
// on a note of 2 sentences, its build sent back twice).
export function mendNote(note, words = leakWords()) {
  const text = String(note ?? '').trim();
  const parts = sentences(text);
  if (parts.length > 1) return parts.map(s => s.trim()).find(s => !noteFaults(s, words).length) ?? null;
  // One sentence of too many words: cut it at its last comma inside the limit, else at the limit, and end it with a full stop.
  const all = text.split(/\s+/).filter(Boolean);
  if (all.length <= MAX_WORDS) return null;
  const head = all.slice(0, MAX_WORDS).join(' ');
  const comma = head.lastIndexOf(',');
  const cut = (comma > head.length / 2 ? head.slice(0, comma) : head).replace(/[\s,;:.!?]+$/, '');
  const cand = `${cut}.`;
  return noteFaults(cand, words).length ? null : cand;
}

// A title of too many words cut to the most the rule allows, or null when it needs no cut or has too few words.
export function mendTitle(title) {
  const all = String(title ?? '').trim().split(/\s+/).filter(Boolean);
  return all.length > TITLE_WORDS[1] ? all.slice(0, TITLE_WORDS[1]).join(' ').replace(/[\s,;:.!?]+$/, '') : null;
}
