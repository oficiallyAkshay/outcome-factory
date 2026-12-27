// The proof panel's facts (src/proof-panel.mjs), and the view that carries them (src/proof-typed.mjs typedView): what a waiting proof
// waits on, the value it started from, a value that no longer moves, and the date the step's words hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitsOn, baseline, stalled, goalDate, WAITS } from '../src/proof-panel.mjs';
import { typedView, sourceText } from '../src/proof-typed.mjs';

const HOUR = 3_600_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 1, 9);
const proof = (over = {}) => ({ target: { comparison: '<=', number: 0, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' },
  source: { type: 'metric', provider: 'ph', name: 'left', select: 'field:n' }, readOn: 'anywhere', ...over });
const row = (day, value, more = {}) => ({ value, made: T0 + day * DAY, source: sourceText(proof()), ...more });
const view = (samples, now = T0 + 30 * DAY, more = {}) => typedView({ proof: proof(), state: 'open', samples, ...more }, now);

test('waitsOn is null unless the proof waits, and else one code', () => {
  assert.equal(view([row(0, 0)], T0 + DAY, { mark: { state: 'met' } }).waitsOn, null, 'met by its mark is met');
  assert.equal(view([], T0, { state: 'met' }).waitsOn, null);
  assert.equal(view([], T0, { locked: true, waitsFor: 1 }).waitsOn, null);
  assert.equal(view([]).waitsOn, 'first-check');
  assert.equal(view([row(0, 3)]).waitsOn, 'target');
  assert.equal(typedView({ proof: proof({ window: { count: 2, unit: 'days', reason: 'r' } }), samples: [row(0, 0)] }, T0 + HOUR).waitsOn, 'window');
  assert.equal(view([row(0, 0)], T0 + DAY, { waitsFor: 2 }).waitsOn, 'tickets', 'a complete count with a ticket open');
  assert.equal(view([row(0, 0)], T0 + DAY).waitsOn, 'last-check');
  assert.equal(view([row(0, 0)], T0 + DAY, { waitsOn: 'date' }).waitsOn, 'date', 'the gate is believed');
  assert.equal(view([row(0, 3, { manual: true })]).waitsOn, 'first-check', 'a manual check never counts');
  assert.equal(waitsOn('waiting', { given: 'nonsense', proven: { waitsOn: 'target' } }), 'target');
  for (const code of WAITS) assert.equal(waitsOn('waiting', { given: code }), code);
});

test('the baseline is the oldest value of the present source, and says whether it was read before any work', () => {
  assert.equal(baseline([{ value: 9, made: 1 }]), null, 'one value is no baseline');
  const samples = [row(0, 40, { source: 'metric ph old field:n' }), row(1, 17, { manual: true }), row(2, 16), { unread: true, reason: 'x', made: T0 + 3 * DAY }, row(4, 4)];
  assert.deepEqual(view(samples).baseline, { value: 16, made: T0 + 2 * DAY, beforeWork: true }, 'no ticket done');
  assert.equal(view(samples, undefined, { firstDone: T0 + 3 * DAY }).baseline.beforeWork, true);
  assert.equal(view(samples, undefined, { firstDone: T0 + DAY }).baseline.beforeWork, false);
  assert.equal(view([row(0, 4)]).baseline, null);
});

test('stalled: waiting on the target, the same value for 14 days over two readings or more', () => {
  const same = [row(0, 9), row(2, 4), row(20, 4)];
  assert.deepEqual(view(same, T0 + 16 * DAY + DAY * 4).stalled, { since: T0 + 2 * DAY, days: 18 });
  assert.equal(view([row(0, 4), row(1, 4)], T0 + 13 * DAY).stalled, null, 'under 14 days');
  assert.deepEqual(view([row(0, 4), row(1, 4)], T0 + 14 * DAY).stalled, { since: T0, days: 14 });
  assert.equal(view([row(0, 5), row(20, 4)]).stalled, null, 'one reading of the present value');
  assert.equal(stalled([{ value: 0, made: 0 }, { value: 0, made: DAY }], 'window', 40 * DAY), null, 'only a proof that misses its target');
});

test('the goal date is a date in the step\'s own words, and no date otherwise', () => {
  assert.equal(goalDate('Ships by 2027-01-31', T0), Date.parse('2027-01-31T23:59:59.999Z'));
  assert.equal(goalDate('Runs until 2027-12-19', T0), Date.parse('2027-12-19T23:59:59.999Z'));
  assert.equal(goalDate('Ten users within 2 weeks', T0), T0 + 14 * DAY);
  assert.equal(goalDate('Ten users', T0), null);
  assert.equal(view([], T0, { goalDate: T0 + DAY }).goalDate, T0 + DAY);
  assert.equal(view([]).goalDate, null);
});
