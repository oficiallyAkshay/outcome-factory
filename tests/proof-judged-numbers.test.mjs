// `outcome-factory proof audit --judged-numbers` (src/proof-check.mjs judgedNumbers): the one number of old proofs that still need an
// agent. Each of its three parts has a case on stored rows, and the flag prints the total alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { writeReasons } from '../src/proof-write.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';
import { judgedNumbers, noEvidence } from '../src/proof-check.mjs';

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
  assert.deepEqual(judgedNumbers(db), { still: 4, converted: 0, judged: 0, reworded: 0, total: 4, rows: judgedNumbers(db).rows });
  writeReasons(db, 'G', [{ line: 1, reason: 'Code has no selector for this page.' }, { line: 2, reason: 'Merged code shows it.' }], ['Line 1', 'Line 2']);
  assert.equal(judgedNumbers(db).still, 3, 'a reason that names the source type excepts the line; one that names nothing does not');
});

test('converted: code reads the line, but no code reading equals the last agent reading', () => {
  const db = board([cmd, cmd, cmd]);
  for (const n of [1, 2, 3]) db.addCheckIns('G', n, [{ value: 2, made: 1000, saw: 'two' }]);
  assert.equal(judgedNumbers(db).converted, 3, 'no code reading yet');
  db.addCheckIns('G', 1, [{ value: 2, made: 2000 }]);
  db.addCheckIns('G', 2, [{ value: 5, made: 2000 }]);
  assert.equal(judgedNumbers(db).converted, 2, 'line 1 matches; line 2 differs; line 3 has none');
});

test('converted: counts only a line an agent read; a line with no agent reading leaves the count whatever its code readings', () => {
  const db = board([cmd, cmd, cmd, cmd, cmd]);
  // line 1: no check-in at all. line 2: only a code reading of an older source, no agent reading.
  db.addCheckIns('G', 2, [{ value: 2, made: 1000, source: 'command echo 1' }]);
  // line 3: an agent reading and no code reading for the current source.
  db.addCheckIns('G', 3, [{ value: 2, made: 1000, saw: 'two' }]);
  // line 4: the code reading differs from the agent reading. line 5: they are equal.
  for (const n of [4, 5]) db.addCheckIns('G', n, [{ value: 2, made: 1000, saw: 'two' }]);
  db.addCheckIns('G', 4, [{ value: 9, made: 2000 }]);
  db.addCheckIns('G', 5, [{ value: 2, made: 2000 }]);
  assert.deepEqual(judgedNumbers(db).rows.map(x => x.line), [3, 4]);
});

test('judged: a judged proof that stays with no named evidence; a closed line counts for none', () => {
  const db = board([judged('yes'), judged('yes', { measure: 'pages that load' }), judged('yes')]);
  db.judgeLines('G', null, [{ line: 3, state: 'not met', value: null, evidence: 'x' }]);
  assert.deepEqual(judgedNumbers(db), { still: 0, converted: 0, judged: 1, reworded: 0, total: 1, rows: [{ outcome: 'G', line: 1, part: 'judged', type: 'judged-text' }] });
});

test('converted: a code reading of any typed source counts by its source, never by the words of a stored method', () => {
  const gh = { type: 'github-query', repo: 'acme/widgets', query: 'open-issues', select: 'count:items' };
  const db = board([typed(gh), typed(gh), cmd, cmd]);
  for (const n of [1, 2, 3, 4]) db.addCheckIns('G', n, [{ value: 2, made: 1000, saw: 'two' }]);
  db.addCheckIns('G', 1, [{ value: 2, made: 2000 }]);
  db.addCheckIns('G', 2, [{ value: 2, made: 2000, source: 'github-query acme/other open-issues count:items' }]);
  db.kv('prooflook:method:G:#3', 'echo 2 --config x.json (run from /tmp)');
  db.addCheckIns('G', 3, [{ value: 2, made: 2000 }]);
  const r = judgedNumbers(db);
  assert.deepEqual(r.rows.map(x => x.line), [2, 4], 'line 1 and the suffixed command line have a code reading of the current source; line 2 read another source');
  assert.deepEqual(r.rows[0], { outcome: 'G', line: 2, part: 'converted', type: 'github-query' });
});

test('no evidence: a judged proof with the target yes and no evidence counts; one with evidence, a number target or a closed line does not', () => {
  const ev = [{ type: 'command', command: 'echo 2', read: 'the number', select: 'number' }];
  const db = board([judged('yes'), judged('yes', { source: { type: 'judged-text', text: 't', question: 'q?', evidence: ev } }), judged(num), cmd, judged('yes')]);
  db.judgeLines('G', null, [{ line: 5, state: 'not met', value: null, evidence: 'x' }]);
  const r = noEvidence(db);
  assert.deepEqual(r.rows, [{ outcome: 'G', line: 1, hold: false }]);
  assert.equal(r.total, 1);
  writeReasons(db, 'G', [{ line: 1, reason: 'No evidence source can show this.' }], ['Line 1']);
  assert.equal(noEvidence(db).total, 0, 'a reason that names the evidence lists it as an exception');
});
