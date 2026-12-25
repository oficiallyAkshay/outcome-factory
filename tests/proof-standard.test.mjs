// `proof audit --standard` (src/proof-standard.mjs): each rule has one proof that breaks it and one that keeps it; the pass changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';
import { standardRows, standardLines, breaks, alwaysTrue } from '../src/proof-standard.mjs';

const clock = { type: 'clock', every: 5, unit: 'minutes' };
const num = { comparison: '<', number: 3, unit: 'count' };
const good = (over = {}) => ({ target: num, window: null, trigger: clock, source: { type: 'command', command: 'echo 2', read: 'the number', select: 'number' }, readOn: ENGINE_MACHINE, measure: 'open faults', ...over });
const cmd = command => good({ source: { type: 'command', command, read: 'n', select: 'number' } });

const CASES = {
  'no-measure': [good({ measure: undefined }), good()],
  'always-true-target': [good({ target: { comparison: '>=', number: 0, unit: 'count' } }), good({ target: { comparison: '>=', number: 1, unit: 'count' } })],
  'window-beside-lookback': [{ ...cmd('of faults --hours 24'), window: { count: 2, unit: 'hours', reason: 'must hold' } }, { ...cmd('of faults --hours 24'), window: null }],
  'window-over-6-hours': [good({ window: { count: 7, unit: 'hours', reason: 'must hold' } }), good({ window: { count: 6, unit: 'hours', reason: 'must hold' } })],
  'event-on-code-source': [good({ trigger: { type: 'event', event: 'pr-merged' } }), good()],
  'source-code-cannot-read': [good({ source: { type: 'web-page', url: 'https://example.test/', read: 'x' } }), good({ source: { type: 'web-page', url: 'https://example.test/', read: 'x', select: 'match:ok' } })],
  'adds-counts': [cmd('echo $(of a) + $(of b)'), cmd('of a --count')],
};

for (const [rule, [bad, ok]] of Object.entries(CASES)) {
  test(`${rule}: a proof that breaks it is named, one that keeps it is not`, () => {
    assert.ok(breaks(bad).includes(rule), `breaks: ${breaks(bad)}`);
    assert.ok(!breaks(ok).includes(rule), `keeps: ${breaks(ok)}`);
  });
}

test('a judged-text proof with a number target cannot be read by code', () => {
  const j = { ...good(), source: { type: 'judged-text', text: 't', question: 'q' } };
  assert.ok(breaks(j).includes('source-code-cannot-read'));
  assert.ok(!breaks({ ...j, target: 'yes' }).includes('source-code-cannot-read'));
});

test('alwaysTrue: only a target no value can miss', () => {
  assert.equal(alwaysTrue({ comparison: '<=', number: 100, unit: 'percent' }), true);
  assert.equal(alwaysTrue({ comparison: '<=', number: 100, unit: 'count' }), false);
  assert.equal(alwaysTrue('yes'), false);
});

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- One\n- Two\n- Three' });
  db.setTypedProof('G', 1, good({ measure: undefined, window: { count: 9, unit: 'hours', reason: 'r' } }));
  db.setTypedProof('G', 2, good());
  db.setTypedProof('G', 3, good({ measure: undefined }));
  return db;
}

test('it lists one row for each broken rule of each unmet line, and a met line is left out', () => {
  const db = board();
  assert.deepEqual(standardRows(db).map(r => `${r.line} ${r.rule}`), ['1 no-measure', '1 window-over-6-hours', '3 no-measure']);
  db.judgeLines('G', null, [{ line: 3, state: 'met', value: true, evidence: 'x' }]);
  assert.equal(standardRows(db).filter(r => r.line === 3).length, 0);
  assert.match(standardLines(standardRows(db))[0], /^G\tline 1\tno-measure\tfix: /);
});

test('it reads the live store and changes nothing', () => {
  const db = board();
  const snap = () => JSON.stringify([db.tickets(), db.lines('G')]);
  const before = snap();
  standardRows(db);
  assert.equal(snap(), before);
});

// The filing door (src/proof-write.mjs coverFaults, proofsFaults with standard): a new proof with no measure or an always-true
// target is refused, and a proof that keeps both is taken. A stored proof is never refused for it on an unchanged save.
import { proofsFaults as doorFaults } from '../src/proof-write.mjs';
const DOOR = { measure: 'readers of the page each day', target: { comparison: '>=', number: 10, unit: 'count' }, window: null, trigger: { type: 'clock', every: 6, unit: 'hours' }, source: { type: 'command', command: 'echo 12', read: 'readers', select: 'number' }, readOn: 'engine Mac' };
test('the filing door refuses a proof with no measure and one whose target is always true, and keeps a proof that has both', () => {
  const { measure: _m, ...bare } = DOOR;
  assert.match(doorFaults([{ line: 1, proof: bare }], 1, { standard: true, machines: ['engine Mac'] })[0], /give "measure"/);
  const always = { ...DOOR, target: { comparison: '>=', number: 0, unit: 'count' } };
  assert.match(doorFaults([{ line: 1, proof: always }], 1, { standard: true, machines: ['engine Mac'] })[0], /always true|true for every value/);
  assert.deepEqual(doorFaults([{ line: 1, proof: DOOR }], 1, { standard: true, machines: ['engine Mac'] }), []);
  assert.deepEqual(doorFaults([{ line: 1, proof: bare }], 1), []);
});
