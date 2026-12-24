// The owner took the stopped lines out and nothing is left: the build gets his answer, never "the push failed" (OSS-5157).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, cleared, takenOutBack, SCREEN_CHOICES, REMOVE } from '../src/questions.mjs';
import { approvalKey } from '../src/screen.mjs';

const stopsOf = (path, text = 'x') => [{ rule: 'protected', whole: true, lines: [{ path, sign: '+', text }] }];
const setup = (stops, words) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'S', source: 's', title: 'Other work', intent: 'open' });
  ask(db, 'S', { need: { kind: 'ticket' }, text: 'Let this change go out?', choices: SCREEN_CHOICES, suggestion: REMOVE, evidence: ['e'], screen: approvalKey(stops), });
  db.addEntry({ ticket: 'S', kind: 'note', key: `screen-paths:S:${approvalKey(stops)}`, body: { text: [...new Set(stops.flatMap(s => s.lines.map(l => l.path)))].join('\n') } });
  answer(db, 'S', { round: 1, choice: REMOVE, ...(words ? { text: words } : {}) });
  return db;
};
const caught = (f) => { try { f(); } catch (e) { return e; } return null; };

test('taken out, nothing left: the build gets his words and no push fault', () => {
  const db = setup(stopsOf('lib/guard.mjs'), 'Finish on the report, do not ask again');
  const e = takenOutBack(db, 'S');
  assert.match(e.sendBack, /Take them out/);
  assert.match(e.sendBack, /Finish on the report, do not ask again/);
  assert.match(e.sendBack, /Do not write these lines again/);
  assert.match(e.sendBack, /Done when line/);
  assert.doesNotMatch(e.sendBack, /push (step )?fail/i);
  assert.ok(e.ownerKey);
});

test('a taken-out file written again goes back with his answer and raises no question', () => {
  const db = setup(stopsOf('lib/guard.mjs'), 'Finish on the report');
  const before = db.entries('S', 'question').length;
  const e = caught(() => cleared(db, 'S', stopsOf('lib/guard.mjs', 'y')));
  assert.ok(e.sendBack && !e.blocked && !e.question);
  assert.match(e.sendBack, /Finish on the report/);
  assert.equal(db.entries('S', 'question').length, before);
});

test('a new protected file he never answered about still asks him', () => {
  const db = setup(stopsOf('lib/guard.mjs'));
  const e = caught(() => cleared(db, 'S', stopsOf('lib/other.mjs')));
  assert.equal(e.blocked, true);
  assert.equal(e.question.text, 'Let this change go out?');
});
