// The command cards ship off. `cards.commands` in the settings file (read live, on each call, never kept) turns them on.
// Off, or a card that cannot draw, leaves the question in today's form: its text and its `commands` list, answered as before.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { commandsOf } from './questions.mjs';

// Reads the file now, so a change made while a run waits takes effect at once. A file that cannot be read is off.
export function commandCardsOn(file) {
  try { return JSON.parse(readFileSync(resolve(file), 'utf8')).cards?.commands === true; } catch { return false; }
}

// How a question shows: `{ form: 'card', card }` or `{ form: 'today' }`. A draw that throws gives today's form and a fault
// with one key for the question, so it is filed once, with its cause.
export function questionForm(q, { on, draw }) {
  if (!on || !commandsOf(q).length) return { form: 'today' };
  try { return { form: 'card', card: draw(q) }; } catch (e) {
    return { form: 'today', fault: { key: `command-card:${q.ticket}:${q.round}`, cause: String(e?.message ?? e) } };
  }
}
