// The owner's decision that a line needs no proof stays with the line's key: a reworded title or detail, or a shifted number, keeps it.
// It goes only when the line is gone from the text or a proof is saved on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { writeProofs } from '../src/proof-write.mjs';

const T0 = Date.UTC(2026, 11, 24, 0);
const proof = { target: { comparison: '>=', number: 3, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'three reads in a row' }, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' }, readOn: 'anywhere' };
const body = lines => `## Done when\n${lines.map(l => `- ${l}`).join('\n')}`;

function world(lines) {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: body(lines) });
  return db;
}
const reword = (db, lines) => db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: body(lines) });
const byKey = (db, k) => db.lines('G').find(l => l.key === k);

test('rewording a line keeps the owner decision under its key', () => {
  const db = world(['The desk reads 3 posts [desk-reads]', 'Ship the editor [editor]']);
  writeProofs(db, 'G', [{ line: 1, proof }]);
  db.removeProof('G', 1, { by: 'owner', reason: 'only my yes meets it', pick: false });
  const before = byKey(db, 'desk-reads').removed;
  reword(db, ['The desk shows three posts every hour [desk-reads]', 'Ship the editor [editor]']);
  const l = byKey(db, 'desk-reads');
  assert.equal(l.text, 'The desk shows three posts every hour');
  assert.equal(l.proof ?? null, null);
  assert.deepEqual(l.removed, before);
  assert.equal(l.removed.pick, false);
});

test('the decision follows the key when an earlier line is deleted', () => {
  const db = world(['First thing [first]', 'The desk reads 3 posts [desk-reads]']);
  writeProofs(db, 'G', [{ line: 2, proof }]);
  db.removeProof('G', 2, { by: 'owner', reason: 'only my yes meets it' });
  reword(db, ['The desk shows posts [desk-reads]']);
  const l = db.lines('G');
  assert.equal(l.length, 1);
  assert.equal(l[0].line, 1);
  assert.equal(l[0].removed.reason, 'only my yes meets it');
});

test('a line whose key is gone keeps no decision', () => {
  const db = world(['The desk reads 3 posts [desk-reads]']);
  writeProofs(db, 'G', [{ line: 1, proof }]);
  db.removeProof('G', 1, { by: 'owner', reason: 'only my yes meets it' });
  reword(db, ['A different line [other]']);
  assert.equal(db.lines('G')[0].removed ?? null, null);
  reword(db, ['The desk reads 3 posts [desk-reads]']);
  assert.equal(byKey(db, 'desk-reads').removed ?? null, null);
});

test('saving a proof on the line drops the decision', () => {
  const db = world(['The desk reads 3 posts [desk-reads]']);
  writeProofs(db, 'G', [{ line: 1, proof }]);
  db.removeProof('G', 1, { by: 'owner', reason: 'only my yes meets it' });
  writeProofs(db, 'G', [{ line: 1, proof }]);
  assert.equal(db.lines('G')[0].removed ?? null, null);
});
