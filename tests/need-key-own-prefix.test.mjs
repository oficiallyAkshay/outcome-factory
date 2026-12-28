// A question's need lives under its own entry kind, so the start's sweep of old need rows (src/old-marks.mjs) neither deletes it nor logs it as a ticket's need.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { settleUnneeded, needOfQuestion } from '../src/questions.mjs';
import { NEED_LOG } from '../src/needs.mjs';
import { dropOldMarks } from '../src/old-marks.mjs';

test('needOfQuestion survives a needs sweep and no needlog key names a ticket:round id', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  db.upsertTicket({ id: 'K-1', source: 'local', title: 'K-1', job: 'build', repo: 'web' });
  db.addEntry({ ticket: 'K-1', kind: 'question', round: 1, key: 'q:K-1:1', body: { text: 'Which way?', choices: [{ label: 'A' }], suggestion: 'A', evidence: ['e'], class: 'other' } });
  settleUnneeded(db);
  const q = db.openQuestion('K-1');
  assert.deepEqual(needOfQuestion(db, 'K-1', q), { kind: 'ticket' });
  dropOldMarks(db);
  assert.deepEqual(needOfQuestion(db, 'K-1', q), { kind: 'ticket' });
  assert.deepEqual(db.kvKeys(NEED_LOG).filter(k => /:\d+$/.test(k)), []);
  assert.equal(db.kvKeys('need:').length, 0);
});
