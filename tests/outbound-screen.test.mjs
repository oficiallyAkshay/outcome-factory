import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, takeNote } from '../src/questions.mjs';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { linear } from '../adapters/tracker/linear.mjs';



// The steps over adapters that carry the engine's outbound screen.
const wire = (adapters, screen, db) => builtins(screened(adapters, { screen, db }), { screen });
const dir = () => mkdtempSync(join(tmpdir(), 'of-screen-'));
const wordsFile = (...w) => { const f = join(dir(), 'words.txt'); writeFileSync(f, ['# private words', ...w].join('\n')); return f; };
const diffOf = (path, lines) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines].join('\n');
// A hub whose branch holds the given diff; pushes are recorded.
const hubWith = (diff, known = []) => {
  const pushed = [];
  return { pushed, diff: async () => diff, named: async h => known.includes(h), push: async a => { pushed.push(a.branch); return a.branch; }, openPr: async () => 'https://github.com/o/r/pull/1' };
};
const push = async (hub, screen = {}, { db = open(':memory:'), branch = 'of/T-1' } = {}) => {
  const { code } = wire({ github: hub }, screen, db);
  return code['github.push']({ db, ticket: { id: 'T-1' }, outputs: {}, step: { branch } });
};
const stopOf = async p => { try { await p; } catch (e) { return e; } assert.fail('the screen let it through'); };

test('outbound-screen-protected-path-stops-the-push', async () => {
  const hub = hubWith([diffOf('deploy/keys.conf', ['+a = 1']), diffOf('src/a.js', ['+x'])].join('\n'));
  const e = await stopOf(push(hub, { protected: ['deploy/**'] }));
  assert.equal(e.blocked, true);
  assert.match(e.question.body, /protected/);
  assert.match(e.question.body, /deploy\/keys\.conf \+a = 1/);
  assert.deepEqual(e.question.choices.map(c => c.label), ['Send them', 'Take them out', 'Stop']);
  assert.deepEqual(e.question.choices.map(c => c.description), ['These lines go out in the change as they are.', 'The agent deletes these lines from the change and sends it again.', 'Nothing goes out. This run ends.']);
  assert.deepEqual(hub.pushed, []);
  // The generic default protects nothing.
  await push(hub);
  assert.deepEqual(hub.pushed, ['of/T-1']);
});

test('a database an older build took to schema 36 opens, keeps its columns and rows, and its questions keep their views', async () => {
  const file = join(dir(), 'old.db');
  const db = open(file);
  db.upsertTicket({ id: 'A-1', title: 'kept', source: 'local', intent: 'open' });
  db.setQuestionView('A-1', 1, { text: 'plain' });
  db.close();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`UPDATE meta SET value='36' WHERE key='version'; ALTER TABLE tickets ADD COLUMN paused INTEGER NOT NULL DEFAULT 0`); // that build's paused flag
  raw.close();
  const again = open(file);
  assert.equal(again.ticket('A-1').title, 'kept');
  assert.deepEqual(again.questionView('A-1', 1), { text: 'plain' });
  assert.equal(again.upsertTicket({ id: 'A-1', source: 'local', signed: true }).signed, true);
  assert.equal(again.raw.prepare('PRAGMA table_info(tickets)').all().some(c => c.name === 'paused'), false);
  again.close();
});
