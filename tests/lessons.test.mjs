// Lessons: the kernel's lesson store, its routes, the planner and review keep, the run package, import and the learning pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';

test('the lesson store keeps one row per text, adds each new source, and refuses an unknown status', () => {
  const db = open();
  const id = db.keepLesson({ text: 'Run the tests  before a push', source: 'run-1' });
  assert.equal(db.keepLesson({ text: 'run the tests before a push', source: 'run-2' }), id, 'the same text (case and spaces aside) is the same lesson');
  const [l] = db.lessons();
  assert.deepEqual({ ...l, at: 0 }, { id, text: 'Run the tests  before a push', scope: 'all', status: 'proposed', runs: ['run-1', 'run-2'], at: 0 });
  assert.equal(db.setLesson(id, 'kept').status, 'kept');
  assert.equal(db.keepLesson({ text: 'Run the tests before a push', source: 'run-2' }), id);
  assert.equal(db.lessons()[0].status, 'kept', 'a lesson proposed again keeps its status');
  assert.throws(() => db.setLesson(id, 'maybe'));
  assert.equal(db.setLesson('nope', 'kept'), null);
  db.keepLesson({ text: 'Name the repository in each ticket', scope: 'repo:web' });
  assert.deepEqual(db.lessons({ scope: 'repo:web' }).map(l => l.text), ['Name the repository in each ticket']);
  assert.deepEqual(db.lessons({ status: 'kept' }).map(l => l.id), [id]);
});

test('a run reads the kept lessons of its scope: all, its repository and its board', () => {
  const db = open();
  const keep = (text, scope) => db.setLesson(db.keepLesson({ text, scope }), 'kept');
  keep('Everywhere', 'all'); keep('In web', 'repo:web'); keep('In api', 'repo:api'); keep('On board A', 'board:A');
  db.keepLesson({ text: 'Only proposed' });
  db.setLesson(db.keepLesson({ text: 'Retired one' }), 'retired');
  assert.deepEqual(db.lessonsFor({ repo: 'web', team: 'A' }).map(l => l.text).sort(), ['Everywhere', 'In web', 'On board A']);
  assert.deepEqual(db.lessonsFor({ source: 'local' }).map(l => l.text), ['Everywhere']);
});
