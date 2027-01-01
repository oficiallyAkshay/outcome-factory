// A Done-when line about something seen is met only on screenshots of the live app beside the approved mock, one for each state
// of the mock (src/seen-review.mjs, applied by the outcome review in src/steps.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { mockOf, seenLineFaults } from '../src/seen-review.mjs';
import { filed, isSession } from './fixtures/filed.mjs';

const BODY = '## Done when\n- [ ] The card shows each run state [card-states]\n  Mock: docs/design/card.png; states: idle, checking, failed\n- [ ] The log is clean [log-clean]';

function world() {
  const db = open(':memory:'), dir = mkdtempSync(join(tmpdir(), 'seen-review-'));
  for (const f of ['idle.png', 'checking.png', 'failed.png']) writeFileSync(join(dir, f), Buffer.from(`picture ${f}`));
  // The review judges a line only when it has no proof: an outcome from before lines got their own proof (src/line-proof.mjs).
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', created: 0, body: BODY });
  filed(db, 'G'); // a review files its fixes only on a fully filed outcome
  const apply = builtins({ tracker: local({ db }), agent: { dir: async () => dir } }).code['outcome.apply'];
  return { db, run: review => apply({ db, run: 'G#1', ticket: db.ticket('G'), outputs: { review }, step: {} }) };
}
const shot = (state, extra = {}) => ({ state, image: `${state}.png`, card: 'live', differences: [], ...extra });

test('a review answer that marks a seen line met with no screenshot is sent back', async () => {
  const { db, run } = world();
  const review = { verdict: 'met', lines: [{ line: 1, result: 'met', value: 'looks right' }, { line: 2, result: 'met' }] };
  const err = await run(review).catch(e => e);
  assert.match(err.message, /line 1 is about something seen and is met with no screenshot/);
  assert.match(err.reask, /open the live app headless/);
  assert.equal(db.lines('G')[0].state, 'open', 'a refused answer writes no line');
  // A screenshot named but not in the folder is no screenshot either.
  const missing = await run({ ...review, lines: [{ line: 1, result: 'met', screens: [{ state: 'idle', image: 'gone.png', card: 'live' }] }, { line: 2, result: 'met' }] }).catch(e => e);
  assert.match(missing.message, /met with no screenshot/);
});

test('a difference listed files a fix ticket under the line, and the line stays open', async () => {
  const { db, run } = world();
  const review = { verdict: 'met', lines: [
    { line: 1, result: 'met', screens: [shot('idle'), shot('checking', { differences: ['the spinner is grey, the mock shows amber'] }), shot('failed', { card: 'seeded' })] },
    { line: 2, result: 'met' }] };
  const out = await run(review);
  assert.equal(out.verdict, 'more');
  const [line1, line2] = db.lines('G');
  assert.equal(line1.state, 'not met', 'the line stays open');
  assert.equal(line2.state, 'met');
  assert.match(line1.evidence, /Screens: idle \(live, idle\.png\), checking \(live, checking\.png\), failed \(seeded, failed\.png\)/);
  const fix = db.children('G').filter(k => k.kind !== 'gate' && !isSession(k));
  assert.equal(fix.length, 1);
  assert.equal([fix[0].line].flat()[0], 1, 'the fix ticket serves the line');
  assert.match(fix[0].body, /checking: the spinner is grey, the mock shows amber/);
  const note = db.entries('G', 'note').find(e => e.key === 'screens:G#1:1');
  assert.equal(note.body.screens.length, 3, 'the screenshots are kept on the outcome');
  assert.ok(note.body.screens.every(s => /^[0-9a-f]{64}$/.test(s.image)));
});

test('a mock with N states needs N readings, and a line is never met on only the states that occurred', async () => {
  const { db, run } = world();
  // Two of three states read: sent back, naming the missing one.
  const two = await run({ verdict: 'met', lines: [{ line: 1, result: 'met', screens: [shot('idle'), shot('checking')] }, { line: 2, result: 'met' }] }).catch(e => e);
  assert.match(two.message, /the mock's state failed has no reading/);
  // A state not checked, with its reason: never met.
  const unchecked = await run({ verdict: 'met', lines: [{ line: 1, result: 'met', screens: [shot('idle'), shot('checking'), { state: 'failed', notChecked: 'no card could be seeded into failed' }] }, { line: 2, result: 'met' }] }).catch(e => e);
  assert.match(unchecked.message, /state failed was not checked \(no card could be seeded into failed\)/);
  assert.match(unchecked.message, /never met on only the states that happened to occur/);
  // A not met answer that reads two states and gives the third as not checked holds.
  const held = await run({ verdict: 'more', tickets: [{ title: 'Let a card be seeded into the failed state', line: 1 }],
    lines: [{ line: 1, result: 'not met', screens: [shot('idle'), shot('checking'), { state: 'failed', notChecked: 'no card could be seeded' }] }, { line: 2, result: 'met' }] });
  assert.equal(held.verdict, 'more');
  assert.equal(db.lines('G')[0].state, 'not met');
  // A screenshot without saying live or seeded goes back.
  assert.deepEqual(seenLineFaults({ lines: [{ line: 1, result: 'met', screens: [{ state: 'idle', image: 'idle.png' }, shot('checking'), shot('failed')] }] }, db.lines('G')),
    ['line 1 has a screenshot of idle with no "card": "live" or "seeded"']);
  // All three read on live or seeded cards with no difference: met.
  const all = await run({ verdict: 'met', lines: [{ line: 1, result: 'met', screens: [shot('idle'), shot('checking', { card: 'seeded' }), shot('failed', { card: 'seeded' })] }, { line: 2, result: 'met' }] });
  assert.equal(all.verdict, 'met');
  assert.equal(db.lines('G')[0].state, 'met');
});

test('a line is about something seen by its own Mock row, its "seen" flag, or a screen word under an outcome mock', () => {
  assert.deepEqual(mockOf({ text: 'Card', detail: 'Mock: a.png; states: idle, failed' }, {}), { states: ['idle', 'failed'] });
  assert.deepEqual(mockOf({ text: 'Card', detail: 'Mock: a.png' }, {}), { states: [null] });
  assert.deepEqual(mockOf({ text: 'The export works' }, { seen: true }), { states: [null] });
  assert.deepEqual(mockOf({ text: 'The pane shows the runs' }, {}, true), { states: [null] });
  assert.equal(mockOf({ text: 'The pane shows the runs' }, {}, false), null, 'no mock and no flag: not checked');
  assert.equal(mockOf({ text: 'The log is clean' }, {}, true), null);
});
