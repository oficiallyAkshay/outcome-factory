// What the engine's tick does with a proof line's state (src/proof-watch.mjs): it marks failed and late lines and files nothing for
// them, since the why step of the proof check explains a red proof (src/proof-why.mjs, tests/proof-why.test.mjs); a Proof row the
// engine cannot read raises one alarm, and the line's mark stays as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines, proofLooks, proofDue, rowFaults } from '../src/proof-watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const DAY = 86_400_000, MIN = 60_000, T0 = Date.UTC(2026, 11, 1, 9);
const PROOF = 'Proof: Hold = 0; 3 days; Sambandh daily report; Clock daily 09:00; Why: the report is made once a day';
const body = (proof = PROOF) => `## Done when\n- Card cache matches Google [cache-matches]\n  ${proof}\n- Ship the parser`;

function world(proof) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Cache goal', body: body(proof) });
  filed(db, 'G');
  const adapters = { tracker: local({ db }) };
  return { db, clock, adapters };
}
const fixes = db => db.children('G').filter(c => /^Fix:/.test(c.title));

test('a failed or late line is marked, and the tick files nothing and asks nothing', async () => {
  const { db, clock, adapters } = world();
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 2, made: T0 + DAY }]);
  clock.now = T0 + DAY + 5 * MIN;
  await proveLines(db, 'G', adapters);
  assert.equal(db.lines('G')[0].mark.state, 'failed', 'the reading that missed marks the line failed');
  assert.match(db.lines('G')[0].mark.reason, /gave 2, not = 0/);
  for (const t of [T0 + 3 * DAY, T0 + 6 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  const late = world();
  late.db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + DAY + 30 * MIN, value: '0', method: 'daily report' }]);
  await proofLooks(late.db, late.adapters);
  late.clock.now = T0 + DAY + 31 * MIN;
  await proofLooks(late.db, late.adapters);
  assert.equal(late.db.lines('G')[0].mark.state, 'late', 'no reading in time marks the line late');
  for (const w of [db, late.db]) {
    assert.equal(fixes(w).length, 0, 'no fix ticket is filed');
    assert.equal(w.entries('G', 'question').length, 0, 'the owner is asked nothing');
  }
});

// Live, 2026-12-19: a line met by a review before its Proof row was written is never looked at again, so it cannot turn late.
test('a line already met never turns late, and files nothing', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'matches' }, { line: 2, state: 'wait', next: T0 + 5 * DAY, value: 'no', method: 'read it' }]);
  for (const t of [T0 + DAY + 31 * MIN, T0 + 3 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  assert.notEqual(db.lines('G')[0].mark?.state, 'late');
  assert.equal(fixes(db).length, 0, 'no fix ticket is filed');
});

test('a paused engine counts nothing late until one period after it resumed', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + DAY, value: '0', method: 'daily report' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + 3 * DAY;
  await proofLooks(db, adapters, {}, T0 + 3 * DAY);
  assert.equal(db.entries('G', 'question').length, 0);
  assert.equal(proofDue(db, clock.now, T0 + 3 * DAY), T0 + 4 * DAY + 30 * MIN + 1);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const answer = () => ({ status: 'done', result: 'line 1 holds so far', verdict: 'wait',
  lines: [{ line: 1, result: 'wait', next: 60, value: '0', method: 'daily report' }, { line: 2, result: 'met', value: 'merged', evidence: 'e' }] });

function engine(proof) {
  const w = world(proof);
  const said = [];
  w.adapters.agent = { run: () => { said.push(1); return answer(); } };
  const { code, waits } = builtins(w.adapters);
  const c = createController(w.db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters: w.adapters });
  const pass = async () => { for (let i = 0; i < 6; i++) { await c.tick(); await c.settle(); } };
  return { ...w, said, pass, c };
}

test('an unreadable Proof row raises one fault with no send back, and leaves the line state unchanged', async () => {
  const { db, clock, said, pass, c } = engine('Proof: Keep = 0; 3 days; report; Clock daily 09:00');
  await pass();
  assert.equal(said.length, 1, 'the review ran once: nothing about a proof line is sent back');
  const faults = db.alarms('G');
  assert.equal(faults.length, 1, 'one fault');
  assert.match(faults[0].text, /line 1's Proof row cannot be read: the kind "Keep"/);
  assert.equal(db.lines('G')[0].mark, null, 'the line is never marked');
  assert.equal(db.lines('G')[0].state, 'wait', 'the review still judged the line');
  clock.now += 2 * 60 * MIN;
  await pass();
  assert.equal(db.alarms('G').length, 1);
  assert.equal(db.alarms('G')[0].count, 1, 'the fault is raised once');
  // The owner fixes the row: the fault clears and the line is marked.
  db.upsertTicket({ id: 'G', source: 's', body: body() });
  clock.now += 2 * 60 * MIN;
  await pass();
  assert.equal(db.alarms('G').filter(a => /Proof row cannot be read/.test(a.text)).length, 0, 'the row fault clears');
  assert.equal(db.lines('G')[0].mark.state, 'needs proof');
  assert.ok(proofDue(db) != null && c.nextDue() <= proofDue(db) - db.now(), 'the engine timer wakes by the time the line turns late');
});

test('the faults of the Proof rows the engine cannot read', () => {
  const lines = [{ line: 1, key: 'a', proof: { kind: 'Hold' } }, { line: 2, key: null, proof: null }, { line: 3, key: 'c', proof: { reason: 'the source is empty' } }];
  const faults = rowFaults(lines, 'G');
  assert.deepEqual(faults.map(f => f.text), ["line 3's Proof row cannot be read: the source is empty"]);
  assert.match(faults[0].key, /^prooffault:G:c:row:/);
});

test('a line waits for its After lines: no fix ticket and no late until they are done, then readings count from there', async () => {
  const { db, clock, adapters } = world();
  const two = '## Done when\n- Site and app shown [site-and-app]\n  Proof: Happen >= 1 mockup set; 14 days; board ticket; Event shown\n'
    + '- Site and app ship [site-and-app-2]\n  Proof: Hold = 1 new brand live; 3 days; live home page; Clock daily 09:00\n  After: site-and-app';
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Brand goal', body: two });
  db.addCheckIns('G', 2, [{ value: 0, made: T0 }, { value: 1, made: T0 + DAY }, { value: 0, made: T0 + 2 * DAY }]);
  clock.now = T0 + 5 * DAY;
  await proveLines(db, 'G', adapters);
  assert.equal(fixes(db).length, 0, 'a line that waits files no fix ticket');
  const m = db.lines('G')[1].mark;
  assert.equal(m.state, 'needs proof');
  assert.deepEqual(m.waits, [1]);
  assert.match(m.reason, /waits for line 1 to be done/);
  assert.equal(proofDue(db), null, 'a waiting line sets no late timer');
  db.addCheckIns('G', 1, [{ value: 1, made: T0 + 5 * DAY }]);
  await proveLines(db, 'G', adapters);
  assert.equal(db.lines('G')[0].mark.state, 'met');
  const after = db.lines('G')[1].mark;
  assert.equal(after.waits, undefined, 'it waits no more');
  assert.equal(after.from, T0 + 2 * DAY, 'readings made while it waited never count');
  assert.equal(after.since, T0 + 5 * DAY, 'its count begins when it stops waiting');
  assert.equal(fixes(db).length, 0);
});

test('a late question of the earlier late path closes with no answer needed', async () => {
  const { db, adapters } = world();
  db.addEntry({ ticket: 'G', kind: 'question', round: 1, body: { text: 'Line 1 of G is late. Keep watching, or stop watching?', choices: [{ label: 'Keep watching' }], watch: [1], missed: 1 } });
  db.addEntry({ ticket: 'G', kind: 'note', round: 1, key: `prooflate:G:cache-matches:${T0}`, body: { text: 'Line 1 is late.' } });
  assert.ok(db.openQuestion('G'));
  await proveLines(db, 'G', adapters);
  assert.equal(db.openQuestion('G'), null, 'the why step of the proof check explains a late proof now');
});
