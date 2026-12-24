// The kinds of question the engine stores, read from the code that stores a question (ask in src/questions.mjs). Tests that must
// cover every kind read this list, so a new kind with no case fails them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The fields ask() stores on a question. A field that says how a question is shown is no kind; any other field marks a kind.
const SHOWN = ['multi', 'asked', 'follows', 'body', 'commands', 'cause'];
export const stored = () => {
  const src = readFileSync(new URL('../../src/questions.mjs', import.meta.url), 'utf8');
  const line = src.split('\n').find(l => l.includes("kind: 'question', round, body: {"));
  assert.ok(line, 'ask() stores its question in one line of src/questions.mjs');
  return [...line.matchAll(/\.\.\.\([\w.]+ \? \{ (\w+)/g)].map(m => m[1]);
};
// `plain` is a question with no kind field: an agent's own question.
export const kinds = () => [...stored().filter(f => !SHOWN.includes(f)), 'plain'];
