// The choice rules and the picture rules act on the same question, so they are tested together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { ask } from '../src/questions.mjs';
import { loadConfig } from '../src/config.mjs';
import { local } from '../adapters/tracker/local.mjs';

const METERS = { thermal: { file: 'verdict', maxAgeSec: 60 }, units: { command: ['units'], everySec: 120 }, credit: { command: ['credit'] } };
const RUNBOOK = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };

async function build(...questions) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look at the page', job: 'build', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const dir = mkdtempSync(join(tmpdir(), 'of-both-'));
  for (const f of ['a.png', 'b.png', 'pair-1.png', 'pair-2.png']) writeFileSync(join(dir, f), 'same bytes');
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => {
    heard.push(instructions.join('\n'));
    const { files = [], ...q } = questions[Math.min(heard.length, questions.length) - 1];
    throw Object.assign(new Error('blocked'), { blocked: true, question: { suggestion: 'Header', evidence: ['e'], ...q, files: files.map(f => join(dir, f)) } });
  } };
  const result = await runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, heard, result };
}
const choice = (label, more = {}) => ({ label, description: `The page changes: ${label}.`, ...more });
const NONE = { label: 'Fix none', description: 'The page stays as it is.' };

test('loose pairs and missing pictures go back in one send-back, not two', async () => {
  const { db, heard } = await build({ text: 'Which fixes do you want?', multi: true, choices: [choice('Header'), choice('Footer')], files: ['pair-1.png', 'pair-2.png'] });
  assert.equal(heard.length, 2);
  assert.match(heard[1], /2 before and after pairs/);
  assert.match(heard[1], /Your choices were: .*Header.*Footer/);
  assert.equal(db.entries('A', 'question').length, 1);
});

test('a choice that picks no thing needs no picture, and attached files with the same bytes both stay', async () => {
  const { db, heard } = await build({ text: 'Which fixes do you want?', multi: true, choices: [choice('Header', { image: 'a.png' }), choice('Footer', { image: 'b.png' }), NONE], files: ['a.png', 'b.png'] });
  assert.equal(heard.length, 1);
  const q = db.openQuestion('A').body;
  assert.deepEqual(q.attachments.map(a => a.name), ['a.png', 'b.png']);
  assert.deepEqual(q.choices.map(c => c.image), ['a.png', 'b.png', undefined]);
});

test('a question that is bundled after a picture send-back gets the choice rules, then reaches the owner', async () => {
  const bare = { text: 'Which fixes do you want?', multi: true, choices: [choice('Header'), choice('Footer')] };
  const bundled = { ...bare, choices: ['Fix all 2', 'Fix none'] };
  const good = { ...bare, choices: [choice('Header', { image: 'a.png' }), choice('Footer', { image: 'b.png' })] };
  const { db, heard } = await build(bare, bundled, good);
  assert.equal(heard.length, 3);
  assert.match(heard[2], /bundles several things/);
  assert.equal(db.entries('A', 'question').length, 1);
});

test('a picture address over the limit is left out, never a failed run', async () => {
  const { db, result } = await build({ text: 'Which fix?', choices: [choice('Header', { image: `data:image/png;base64,${'A'.repeat(1_600_000)}` })] });
  assert.equal(result.state, 'waiting');
  assert.equal(db.openQuestion('A').body.choices[0].image, undefined);
});

test('a question with an approval, a pictured choice, multi and picks is stored', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', job: 'build', intent: 'open' });
  ask(db, 'A', { need: { kind: 'ticket' }, text: 'Merge it?', suggestion: 'Yes', evidence: ['e'], approval: 'pr:1', multi: true,
    choices: [{ label: 'Yes', description: 'It goes live.', image: 'data:image/png;base64,AA', visible: true }],
    picks: [{ key: 'k', label: 'Yes', title: 't', text: 'x', image: 'a'.repeat(64), picture: { hash: 'a'.repeat(64), name: 'a.png', type: 'image/png' } }] });
  const q = db.openQuestion('A').body;
  assert.equal(q.approval, 'pr:1');
  assert.equal(q.multi, true);
  assert.equal(q.picks.length, 1);
  assert.deepEqual(Object.keys(q.choices[0]), ['label', 'description', 'image']);
});

test('a config with meters and filing.apart loads', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-meters-config-')), 'outcome-factory.json');
  const template = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
  writeFileSync(file, JSON.stringify({ ...template, meters: METERS, filing: { apart: { 'A-1': 'CI findings are fixed' } } }));
  assert.ok(loadConfig(file));
});
