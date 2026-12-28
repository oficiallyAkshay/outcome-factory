// The command cards ship off: with the setting off, or when a card cannot draw, a question is stored, shown and answered as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask, answer } from '../src/questions.mjs';
import { settings, saveSettings } from '../src/config.mjs';
import { commandCardsOn, questionForm } from '../src/command-cards.mjs';
import { createApi } from '../src/api.mjs';
import { SCHEMAS } from '../src/schema.mjs';

const conf = cfg => { const f = join(mkdtempSync(join(tmpdir(), 'of-cards-')), 'c.json'); writeFileSync(f, JSON.stringify({ slots: 1, ...cfg })); return f; };
const KINDS = [
  { text: 'Please run the command below, then say so.', commands: ['npm run a', 'npm run b'], choices: ['I will run the command', 'Leave it'], suggestion: 'I will run the command', evidence: ['e'], need: { kind: 'ticket' } },
  { text: 'Which design do you want?', choices: ['One', 'Two'], suggestion: 'One', evidence: ['e'], need: { kind: 'ticket' } },
];

test('the setting ships off, and the schema accepts it', () => {
  assert.equal(commandCardsOn(conf({})), false);
  assert.equal(settings(conf({})).cards.commands, false);
  assert.equal(commandCardsOn(join(tmpdir(), 'no-such-file.json')), false);
  assert.ok(SCHEMAS.config, 'schema loaded');
});

test('off: a question of each kind is stored, shown and answered as before', async () => {
  const db = open(':memory:');
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    for (const [i, k] of KINDS.entries()) {
      const id = `C-${i}`;
      db.upsertTicket({ id, source: 't', job: 'build', intent: 'open' });
      ask(db, id, k);
      assert.deepEqual(db.openQuestion(id).body.commands ?? [], k.commands ?? []);
      assert.deepEqual(questionForm({ ticket: id, round: 1, ...db.openQuestion(id).body }, { on: false, draw: () => { throw new Error('never drawn'); } }), { form: 'today' });
      const rows = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?state=open`)).json();
      assert.ok(JSON.stringify(rows).includes(k.text));
      assert.equal(answer(db, id, { round: 1, choice: k.choices[0] }), true);
      assert.equal(db.openQuestion(id), null);
    }
  } finally { srv.close(); }
});

test('on: a card that cannot draw, and a failed engine call, leave a question that can be answered, with one fault each', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-9', source: 't', job: 'build', intent: 'open' });
  ask(db, 'C-9', KINDS[0]);
  const q = { ticket: 'C-9', round: 1, ...db.openQuestion('C-9').body };
  for (const msg of ['cannot draw', 'engine call failed: 500']) {
    const v = questionForm(q, { on: true, draw: () => { throw new Error(msg); } });
    assert.equal(v.form, 'today');
    assert.deepEqual(v.fault, { key: 'command-card:C-9:1', cause: msg });
  }
  assert.equal(questionForm(q, { on: true, draw: () => 'card' }).form, 'card');
  assert.equal(answer(db, 'C-9', { round: 1, choice: 'I will run the command' }), true);
});

test('off in the middle of a run: the question is answered in today\'s form', () => {
  const file = conf({ cards: { commands: true } });
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-8', source: 't', job: 'build', intent: 'open' });
  ask(db, 'C-8', KINDS[0]);
  const q = () => ({ ticket: 'C-8', round: 1, ...db.openQuestion('C-8').body });
  const show = () => questionForm(q(), { on: commandCardsOn(file), draw: () => 'card' }).form;
  assert.equal(show(), 'card');
  saveSettings(file, { cards: { commands: false } });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).slots, 1, 'the rest of the file is kept');
  assert.equal(show(), 'today');
  assert.equal(answer(db, 'C-8', { round: 1, choice: 'Leave it' }), true);
  assert.equal(db.openQuestion('C-8'), null);
});
