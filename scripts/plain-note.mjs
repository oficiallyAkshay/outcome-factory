// The checkable rules of docs/plain-writing.md, run by the gate on a pull request's note (scripts/pr-kind.mjs).
// Each failure names the rule it breaks, by its number and name in the guide.
import { leaksIn, leakWords } from './leak-scan.mjs';

export const MAX_WORDS = 25;
export const JARGON = ['utilize', 'utilise', 'leverage', 'facilitate', 'enable', 'empower', 'streamline', 'seamless', 'seamlessly',
  'robust', 'holistic', 'synergy', 'paradigm', 'cutting-edge', 'best-in-class', 'world-class', 'e.g.', 'i.e.', 'etc.'];
// "is opened", "was given", "are being sent": a form of "be" then a past participle (regular, or a common irregular one).
const PASSIVE = /\b(?:is|are|was|were|be|been|being)\s+(?:\w+ed|given|made|done|sent|shown|taken|written|built|kept|found|run|set|held|known|seen)\b/i;

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const jargonIn = text => JARGON.filter(w => new RegExp(`(?<![\\w-])${escape(w)}(?![\\w-])`, 'i').test(text));
// Sentences: text ending in . ! or ? and followed by space and more text. A dot inside a word or number (v1.2, a.gif)
// ends nothing; the abbreviations in the jargon list are masked first, so their own rule names them.
const sentences = text => text.replace(/\b(?:e\.g|i\.e|etc)\./gi, 'x').split(/(?<=[.!?])\s+(?=\S)/).filter(s => s.trim());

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
  return faults;
}
