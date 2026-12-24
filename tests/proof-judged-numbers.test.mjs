// `outcome-factory proof audit --judged-numbers` (src/proof-check.mjs judgedNumbers): the one number of old proofs that still need an
// agent. Each of its three parts has a case on stored rows, and the flag prints the total alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { writeReasons } from '../src/proof-write.mjs';
import { noteLook } from '../src/proof-look.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';
import { judgedNumbers } from '../src/proof-check.mjs';

const trig = { type: 'clock', every: 5, unit: 'minutes' };
const num = { comparison: '<', number: 3, unit: 'count' };
const judged = (target, extra = {}) => ({ target, window: null, trigger: trig, source: { type: 'judged-text', text: 'the page', question: 'Is it fine?' }, readOn: 'anywhere', ...extra });
const typed = source => ({ target: 'yes', window: null, trigger: trig, source, readOn: 'anywhere' });
const cmd = { target: num, window: null, trigger: trig, source: { type: 'command', command: 'echo 2', read: 'the number' }, readOn: ENGINE_MACHINE };

function board(proofs, titles = proofs.map((_, i) => `Line ${i + 1}`)) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: `## Done when\n${titles.map(t => `- ${t}`).join('\n')}` });
  proofs.forEach((p, i) => db.setTypedProof('G', i + 1, p));
  return db;
}
const line = (db, n) => db.lines('G').find(l => l.line === n);

test('still: judged text with a number target, or a typed source with no selector code can run, unless its reason names the missing ability', () => {
  const db = board([judged(num), judged(num), typed({ type: 'web-page', url: 'https://example.test/' }), typed({ type: 'board-query', query: 'x', select: 'nonsense' }), judged('yes', { measure: 'one yes' })]);
  assert.deepEqual(judgedNumbers(db), { still: 4, converted: 0, judged: 0, total: 4 });
  writeReasons(db, 'G', [{ line: 1, reason: 'Code has no selector for this page.' }, { line: 2, reason: 'Merged code shows it.' }], ['Line 1', 'Line 2']);
  assert.equal(judgedNumbers(db).still, 3, 'a reason that names the source type excepts the line; one that names nothing does not');
});

test('converted: code reads the line, but no code reading equals the last agent reading', () => {
  const db = board([cmd, cmd, cmd]);
  for (const n of [1, 2, 3]) db.addCheckIns('G', n, [{ value: 2, made: 1000, saw: 'two' }]);
  assert.equal(judgedNumbers(db).converted, 3, 'no code reading yet');
  noteLook(db, 'G', line(db, 1), { at: 1 }, 'echo 2');
  db.addCheckIns('G', 1, [{ value: 2, made: 2000 }]);
  noteLook(db, 'G', line(db, 2), { at: 1 }, 'echo 2');
  db.addCheckIns('G', 2, [{ value: 5, made: 2000 }]);
  assert.equal(judgedNumbers(db).converted, 2, 'line 1 matches; line 2 differs; line 3 has none');
});

test('judged: a judged proof that stays with no named evidence; a closed line counts for none', () => {
  const db = board([judged('yes'), judged('yes', { measure: 'pages that load' }), judged('yes')]);
  db.judgeLines('G', null, [{ line: 3, state: 'not met', value: null, evidence: 'x' }]);
  assert.deepEqual(judgedNumbers(db), { still: 0, converted: 0, judged: 1, total: 1 });
});
