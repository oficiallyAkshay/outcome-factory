// A question that asks the owner to run commands carries them as a `commands` list, one entry each, never joined with &&; its title is a plain
// sentence without the command (owner, 2026-12-09: OSS-1941's npm dist-tag line sat inside the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, rewriteQuestion, commandsOf } from '../src/questions.mjs';

const mk = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 's', job: 'build', intent: 'open' }); return db; };

test('commandsOf keeps a list as it is; a single `command` string is no longer read', () => {
  assert.deepEqual(commandsOf({ commands: ['npm dist-tag add a@1 latest', 'npm dist-tag ls a'] }), ['npm dist-tag add a@1 latest', 'npm dist-tag ls a']);
  assert.deepEqual(commandsOf({ command: 'npm dist-tag add a@1 latest && npm dist-tag ls a' }), []);
});

test('ask stores the commands as a list and takes them out of the title', () => {
  const db = mk();
  const round = ask(db, 'T-1', { need: { kind: 'ticket' }, text: 'Run `npm dist-tag add a@1 latest` and `npm dist-tag ls a` to point latest at 1.', commands: ['npm dist-tag add a@1 latest', 'npm dist-tag ls a'], suggestion: 'I will run the commands', evidence: ['npm shows latest at 0'], choices: ['I will run the commands'] });
  const q = db.openQuestion('T-1').body;
  assert.equal(round, 1);
  assert.deepEqual(q.commands, ['npm dist-tag add a@1 latest', 'npm dist-tag ls a']);
  assert.ok(!q.commands.some(c => /&&/.test(c)));
  assert.doesNotMatch(q.text, /npm dist-tag/);
  assert.match(q.text, /to point latest at 1/);
});

test('rewriting an open question gives it a commands list and a plain title, and does not answer it', () => {
  const db = mk();
  ask(db, 'T-1', { need: { kind: 'ticket' }, text: 'Run npm dist-tag add a@1 latest && npm dist-tag ls a', commands: ['npm dist-tag add a@1 latest', 'npm dist-tag ls a'], suggestion: 'Run them', evidence: ['e'], choices: ['I will run the commands'] });
  rewriteQuestion(db, 'T-1', { round: 1, text: 'Point the latest tag at version 1. Run these commands in a terminal.', choices: ['I will run the commands'], commands: ['npm dist-tag add a@1 latest', 'npm dist-tag ls a'] });
  const v = db.questionView('T-1', 1);
  assert.deepEqual(v.commands, ['npm dist-tag add a@1 latest', 'npm dist-tag ls a']);
  assert.equal(v.text, 'Point the latest tag at version 1. Run these commands in a terminal.');
  assert.equal(db.entries('T-1', 'answer').length, 0);
});
