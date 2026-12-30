// changeAt (src/old-waits.mjs) reads only the rows that can count, and answers as a scan of every entry of the ticket does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fromOwner } from '../src/inputs.mjs';
import { changeAt, CLOSED } from '../src/old-waits.mjs';

const scan = (db, id) => {
  let at = db.ticket(id)?.opened ?? 0;
  for (const e of db.entries(id)) if ((fromOwner(e) || String(e.key ?? '').startsWith('oldwait:closed:')) && e.at > at) at = e.at;
  return at;
};

const CASES = [
  ['an answer of the owner', { kind: 'answer', round: 1, key: 'a1', body: { choice: 'Red' } }, true],
  ['an answer the engine decided', { kind: 'answer', round: 2, key: 'a2', body: { choice: 'Red', note: 'decided by the engine' } }, false],
  ['an answer at a budget hold', { kind: 'answer', round: 3, key: 'a3', body: { choice: 'Red', note: 'Budget hold' } }, false],
  ['a note he typed', { kind: 'note', key: 'n:1', body: { text: 'x' } }, true],
  ['a note of the engine', { kind: 'note', key: 'settled:T-1:1', body: { text: 'x' } }, false],
  ['a closing note', { kind: 'note', key: CLOSED('r1'), body: { text: 'x' } }, true],
  ['an instruction he typed', { kind: 'instruction', key: 'n:2', body: { text: 'x' } }, true],
  ['an instruction of the engine', { kind: 'instruction', key: 'i:1', body: { text: 'x' } }, false],
  ['a question', { kind: 'question', round: 4, key: 'q4', body: { text: 'Which?', class: 'owner', choices: [{ label: 'Red', description: 'red' }], suggestion: 'Red', evidence: 'x' } }, false],
  ['saved work', { kind: 'saved', key: 'saved:r1:1', body: { run: 'r1', whole: true } }, false],
];

test('the latest change is the same as a scan of every entry, over each kind', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build' });
  db.upsertTicket({ id: 'T-2', source: 'local', job: 'build' });
  assert.equal(changeAt(db, 'T-1'), scan(db, 'T-1'));
  let want = 0;
  for (const [name, e, counts] of CASES) {
    t += 10;
    db.addEntry({ ticket: 'T-1', ...e });
    assert.equal(db.entries('T-1').filter(x => x.key === e.key).length, 1, `${name} is stored`);
    if (counts) want = t;
    assert.equal(changeAt(db, 'T-1'), want, name);
    assert.equal(changeAt(db, 'T-1'), scan(db, 'T-1'), name);
  }
  t += 10;
  db.addEntry({ ticket: 'T-2', kind: 'note', key: 'n:3', body: { text: 'x' } });
  assert.equal(changeAt(db, 'T-1'), want, 'another ticket does not count');
  t += 10;
  db.upsertTicket({ id: 'T-1', source: 'local', intent: 'closed' });
  db.upsertTicket({ id: 'T-1', source: 'local', intent: 'open' });
  assert.equal(changeAt(db, 'T-1'), t, 'a reopen after every entry wins');
  assert.equal(changeAt(db, 'T-1'), scan(db, 'T-1'));
});
