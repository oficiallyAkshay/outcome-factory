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

// A branch that took in main holds replayed copies of main's commits (other ids): their protected lines are main's own text.
const replayHub = (diff, baseFiles) => ({ ...hubWith(diff), baseLines: async ({ paths }) => Object.fromEntries(paths.map(p => [p, baseFiles[p] ? new Set(baseFiles[p]) : null])) });
const replayed = [diffOf('deploy/main.conf', ['+m = 1', '+m = 2', '-gone = 0']), diffOf('deploy/own.conf', ['+own = 1'])].join('\n');
const mainHolds = { 'deploy/main.conf': ['m = 1', 'm = 2', ''], 'deploy/own.conf': ['base'] };

test('outbound-screen-protected-lines-main-holds-are-not-asked', async () => {
  const hub = replayHub(replayed, mainHolds);
  const e = await stopOf(push(hub, { protected: ['deploy/**'] }));
  assert.match(e.question.body, /deploy\/own\.conf \+own = 1/);
  assert.doesNotMatch(e.question.body, /main\.conf/);
  // Only main's lines: nothing is asked.
  const quiet = replayHub(diffOf('deploy/main.conf', ['+m = 1', '-gone = 0']), mainHolds);
  await push(quiet, { protected: ['deploy/**'] });
  assert.deepEqual(quiet.pushed, ['of/T-1']);
});

test('outbound-screen-private-word-in-a-replayed-commit-still-stops', async () => {
  const hub = replayHub(diffOf('deploy/main.conf', ['+m = 1 hushword']), { 'deploy/main.conf': ['m = 1 hushword'] });
  const e = await stopOf(push(hub, { protected: ['deploy/**'], wordsFile: wordsFile('hushword') }));
  assert.match(String(e.message + (e.question?.body ?? '')), /hushword|private/);
  assert.deepEqual(hub.pushed, []);
});

test('outbound-screen-an-approved-protected-change-is-not-asked-again-when-main-moved', async () => {
  const db = open(':memory:');
  const own = diffOf('deploy/own.conf', ['+own = 1']);
  const first = await stopOf(push(replayHub(own, mainHolds), { protected: ['deploy/**'] }, { db }));
  assert.equal(first.blocked, true);
  // The owner approves round 1 (the runner records the question under the screen's key; here it is written as it does).
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'question', round: 1, key: 'q1', body: { ...first.question, screen: first.question.screen } });
  db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, key: 'a1', body: { choice: 'Send them' } });
  // Main moved: its commit is replayed onto the branch, the branch's own line is the same.
  const hub = replayHub([diffOf('deploy/main.conf', ['+m = 1', '+m = 2']), own].join('\n'), mainHolds);
  await push(hub, { protected: ['deploy/**'] }, { db });
  assert.deepEqual(hub.pushed, ['of/T-1']);
});
