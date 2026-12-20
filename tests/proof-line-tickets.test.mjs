// A proof line is at wait until its readings meet the rule. A review that finds its work missing (the latest reading misses the target,
// or there is none) files its tickets and keeps verdict more; a ticket on a line that waits for a date, a merge or a blocker is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { shortOfTarget } from '../src/proof.mjs';
import { filed } from './fixtures/filed.mjs';

const T0 = Date.UTC(2026, 11, 1, 9), iso = ms => new Date(ms).toISOString();
const BODY = '## Done when\n- No stale job is left [stale]\n  Proof: Hold = 0; 3 days; daily report; Clock daily 09:00\n- The page is shown';

function world() {
  const db = open(':memory:', { now: () => T0 + 3_600_000 });
  const base = local({ db }), seen = [];
  const tracker = { ...base, create: t => { seen.push(t); return base.create(t); } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: BODY });
  filed(db, 'G'); // a review files its fixes only on a fully filed outcome
  return { db, seen, apply: builtins({ tracker }).code['outcome.apply'] };
}

test('a ticket on a proof line whose last reading is 111 against = 0 is filed, and the verdict stays more', async () => {
  const { db, seen, apply } = world();
  const review = { verdict: 'more', result: 'r', tickets: [{ title: 'Clear the stale jobs', body: 'Clear them.', line: 1 }], lines: [
    { line: 1, result: 'not met', value: '111 stale', method: 'daily report', readings: [{ value: 111, made: iso(T0), source: 'daily report' }] },
    { line: 2, result: 'met', value: 'shown', evidence: 'e' }] };
  const out = await apply({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(db.lines('G')[0].state, 'wait', 'the proof line is at wait');
  assert.equal(out.verdict, 'more');
  assert.equal(out.keepOpen, true);
  assert.deepEqual(seen.map(t => t.title), ['Clear the stale jobs [stale]']);
});

test('a ticket on a line that waits for a date is still dropped, and the review waits', async () => {
  const { db, seen, apply } = world();
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- The page is shown (by 2027-01-01)\n- The log is clean' });
  const review = { verdict: 'more', result: 'r', tickets: [{ title: 'Show it', body: 'Show it.', line: 1 }], lines: [
    { line: 1, result: 'wait', next: 60, value: 'not yet', method: 'look' }, { line: 2, result: 'met', value: 'clean', evidence: 'e' }] };
  const out = await apply({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(db.lines('G')[0].state, 'wait');
  assert.notEqual(out.verdict, 'more');
  assert.equal(seen.length, 0);
});

test('shortOfTarget: no reading or a missed reading is short; a reading that meets the rule is not', () => {
  const spec = { comparison: '=', number: 0 };
  assert.equal(shortOfTarget(spec, []), true);
  assert.equal(shortOfTarget(spec, [{ value: 0, made: 1 }, { value: 111, made: 2 }]), true);
  assert.equal(shortOfTarget(spec, [{ value: 111, made: 1 }, { value: 0, made: 2 }]), false);
  assert.equal(shortOfTarget(spec, [{ value: 0, made: 1 }, { unread: true, made: 2 }]), false, 'an unread sample is no reading');
  assert.equal(shortOfTarget({ reason: 'bad row' }, []), false);
});
