// The ended states of a run, the open states of a run and the closed states of a ticket are listed in src/stage.mjs only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPEN_RUN, ENDED_RUN, FINISHED_RUN, CLOSED_TICKET, CLOSED_STAGE, ticketOver } from '../src/stage.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dirs = ['src', 'bin', 'adapters'];
// proof-typed.mjs stays a leaf the kernel loads, so it cannot import stage.mjs: its one closed-ticket test is the single exception.
const LEAF = new Set(['src/proof-typed.mjs']);
const files = (d, out = []) => {
  for (const e of readdirSync(join(root, d), { withFileTypes: true })) {
    if (e.isDirectory()) files(join(d, e.name), out);
    else if (e.name.endsWith('.mjs')) out.push(join(d, e.name));
  }
  return out;
};
const lists = [['OPEN_RUN', OPEN_RUN], ['ENDED_RUN', ENDED_RUN], ['FINISHED_RUN', FINISHED_RUN], ['CLOSED_TICKET', CLOSED_TICKET], ['CLOSED_STAGE', CLOSED_STAGE]];
// Every array literal of quoted words, and every quoted word list inside SQL text, read as a set.
const literals = text => [
  ...[...text.matchAll(/\[\s*((?:'[a-z]+'\s*,\s*)+'[a-z]+')\s*\]/g)].map(m => m[1]),
  ...[...text.matchAll(/\(\s*((?:'[a-z]+'\s*,\s*)+'[a-z]+')\s*\)/g)].map(m => m[1]),
].map(s => new Set([...s.matchAll(/'([a-z]+)'/g)].map(m => m[1])));
const same = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

test('only src/stage.mjs lists the run states and the closed states of a ticket', () => {
  const found = [];
  for (const f of dirs.flatMap(d => files(d))) {
    if (f === 'src/stage.mjs' || LEAF.has(f)) continue;
    for (const lit of literals(readFileSync(join(root, f), 'utf8'))) for (const [name, list] of lists) if (same(lit, new Set(list))) found.push(`${f}: ${name}`);
  }
  assert.deepEqual(found, []);
});

test('the lists hold the values', () => {
  assert.deepEqual([...ENDED_RUN].sort(), ['cancelled', 'done', 'failed', 'superseded']);
  assert.deepEqual([...FINISHED_RUN].sort(), ['cancelled', 'done', 'failed']);
  assert.equal(OPEN_RUN.length, 4);
  assert.deepEqual(CLOSED_TICKET, ['closed', 'cancelled']);
  assert.deepEqual(CLOSED_STAGE, ['done', 'stopped']);
});

test('ticketOver reads a missing ticket, a closed intent and a closed stage', () => {
  assert.equal(ticketOver(null), true);
  assert.equal(ticketOver({ intent: 'closed', stage: 'ready' }), true);
  assert.equal(ticketOver({ intent: 'cancelled' }), true);
  assert.equal(ticketOver({ intent: 'open', stage: 'done' }), true);
  assert.equal(ticketOver({ intent: 'open', stage: 'stopped' }), true);
  assert.equal(ticketOver({ intent: 'open', stage: 'running' }), false);
});
