// A Done-when line's Proof and After rows are read into its record when its outcome's text is synced, the way its date is.
// Each reading a look returns is kept as one sample entry with its value, its source and the time its proof was made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { shapeFaults, clockLooks } from '../src/watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const DAY = 86_400_000, T0 = Date.UTC(2026, 11, 1, 9);
const PROOF = 'Proof: Hold = 0; 3 days; Sambandh daily report; Clock daily 09:00';
const body = (proof = PROOF) => `## Done when\n- Card cache matches Google [cache-matches]\n  Three daily reports in a row.\n  ${proof}\n  After: proof-is-written\n- Ship the parser`;

function world() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: body() });
  return { db, clock };
}

test('a synced line with a Proof row holds the spec and its After keys; a line with none holds null', () => {
  const { db } = world();
  const [one, two] = db.lines('G');
  assert.deepEqual(one.proof, { kind: 'Hold', comparison: '=', number: 0, unit: null, window: { count: 3, unit: 'day', ms: 3 * DAY },
    source: 'Sambandh daily report', trigger: { type: 'Clock', schedule: { every: 1, unit: 'day', at: '09:00', day: null } } });
  assert.deepEqual(one.after, ['proof-is-written']);
  assert.equal(one.detail, `Three daily reports in a row. ${PROOF} After: proof-is-written`, 'the detail the app shows is unchanged');
  assert.deepEqual([two.proof, two.after], [null, null]);
  db.upsertTicket({ id: 'G', source: 's', body: body('Proof: Keep = 0; 3 days; report; Clock daily 09:00') });
  assert.match(db.lines('G')[0].proof.reason, /kind/, 'a row that cannot be read stores its reason');
  db.upsertTicket({ id: 'G', source: 's', body: body().replace('After: proof-is-written', 'After: Not A Key') });
  assert.match(db.lines('G')[0].after.reason, /line key/);
});

test('a line record written before proofs still loads, and takes its proof on the next sync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-proof-'));
  try {
    const path = join(dir, 'of.db');
    const db = open(path);
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: body() });
    db.close();
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE lines DROP COLUMN proof; ALTER TABLE lines DROP COLUMN after');
    raw.close();
    const again = open(path);
    assert.deepEqual(again.lines('G').map(l => [l.proof, l.after]), [[null, null], [null, null]]);
    again.upsertTicket({ id: 'G', source: 's', body: `${body()}\n- A third line` });
    assert.deepEqual(again.lines('G')[0].after, ['proof-is-written']);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('three readings a look returns out of order are stored with the time each proof was made', () => {
  const { db, clock } = world();
  clock.now = T0 + 5 * DAY;
  const made = [T0 + 2 * DAY, T0, T0 + DAY];
  assert.equal(db.addCheckIns('G', 1, [
    { value: 0, made: made[0] }, { value: 1, made: new Date(made[1]).toISOString() }, { value: 0, made: made[2], source: 'report of day 2' }]), 3);
  assert.deepEqual(db.checkIns('G', 1), [
    { line: 'cache-matches', value: 1, source: 'Sambandh daily report', made: T0, got: clock.now },
    { line: 'cache-matches', value: 0, source: 'report of day 2', made: T0 + DAY, got: clock.now },
    { line: 'cache-matches', value: 0, source: 'Sambandh daily report', made: T0 + 2 * DAY, got: clock.now }]);
  assert.ok(db.checkIns('G', 1).every(s => s.made !== clock.now), 'no sample takes the time it was read');
  assert.deepEqual(db.checkIns('G', 2), [], 'the other line has none');
});

test('a look after a 2-day gap stores both missed readings, and a reading returned again is stored once', () => {
  const { db, clock } = world();
  clock.now = T0;
  assert.equal(db.addCheckIns('G', 1, [{ value: 0, made: T0 }]), 1);
  clock.now = T0 + 3 * DAY; // the engine was down for two daily proofs
  assert.equal(db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 0, made: T0 + DAY }, { value: 0, made: T0 + 2 * DAY }]), 2);
  assert.deepEqual(db.checkIns('G', 1).map(s => s.made), [T0, T0 + DAY, T0 + 2 * DAY]);
});

test('a reading a later look returns again counts once and is seen at that look', () => {
  const { db, clock } = world();
  clock.now = T0 + DAY;
  assert.equal(db.addCheckIns('G', 1, [{ value: 1, made: T0 }]), 1);
  clock.now = T0 + 7 * DAY; // the daily look reads the same proof, made a week ago
  assert.equal(db.addCheckIns('G', 1, [{ value: 1, made: T0 }]), 0, 'nothing new is counted');
  assert.deepEqual(db.checkIns('G', 1).map(s => [s.made, s.got]), [[T0, T0 + 7 * DAY]], 'one sample, seen at the last look');
  clock.now = T0 + 8 * DAY;
  db.addCheckIns('G', 1, [{ unread: true, reason: 'gone' }]);
  assert.equal(db.checkIns('G', 1)[0].got, T0 + 7 * DAY, 'an unread look does not move when a reading came');
});

test('a source that cannot be read stores an unread sample', () => {
  const { db, clock } = world();
  clock.now = T0 + DAY;
  assert.equal(db.addCheckIns('G', 1, [{ unread: true, reason: 'the report folder is empty' }]), 1);
  assert.deepEqual(db.checkIns('G', 1), [{ line: 'cache-matches', value: null, source: 'Sambandh daily report', made: T0 + DAY, unread: true, reason: 'the report folder is empty', got: T0 + DAY }]);
  assert.throws(() => db.addCheckIns('G', 1, [{ value: 3 }]), /no time its proof was made/);
  assert.throws(() => db.addCheckIns('G', 9, [{ value: 3, made: T0 }]), /no Done-when line 9/);
});

test('a changed source restarts the count and keeps the check-ins; the same row synced again keeps it', () => {
  const { db } = world();
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 0, made: T0 + DAY }]);
  db.upsertTicket({ id: 'G', source: 's', body: `${body()}\n- A third line` });
  assert.equal(db.checkIns('G', 1).length, 2, 'an unchanged Proof row keeps its samples');
  db.upsertTicket({ id: 'G', source: 's', body: body(PROOF.replace('3 days', '2 days')) });
  assert.equal(db.checkIns('G', 1).length, 2, 'a new window keeps the readings: they count against the same measure');
  assert.equal(db.lines('G')[0].proof.window.count, 2);
  db.upsertTicket({ id: 'G', source: 's', body: body(PROOF.replace('3 days', '2 days').replace('Sambandh daily report', 'Sambandh hourly report')) });
  assert.equal(db.checkIns('G', 1).length, 2, 'a new source deletes no check-in');
  assert.equal(db.lines('G')[0].mark.from, db.now(), 'it restarts the count: the earlier check-ins are history');
});

test('a changed Proof row clears the stored next look, so the next look follows the new trigger at once', () => {
  const { db } = world();
  const slot = T0 + DAY + 30 * 60_000;
  db.judgeLines('G', null, [{ line: 1, state: 'wait', value: 'no reading yet', next: slot }]);
  db.upsertTicket({ id: 'G', source: 's', body: `${body()}\n- A third line` });
  assert.equal(db.lines('G')[0].next, slot, 'an unchanged Proof row keeps its next look');
  db.upsertTicket({ id: 'G', source: 's', body: body(PROOF.replace('Clock daily 09:00', 'Clock every 1 hours')) });
  const [one] = db.lines('G');
  assert.deepEqual(one.proof.trigger.schedule, { every: 1, unit: 'hour', at: null, day: null });
  assert.equal(one.next, null, 'the old daily slot is no longer the next look');
  assert.equal(clockLooks(db.lines('G')).get(1), -Infinity, 'the next look is due at once');
});

test('the review shape check leaves readings to the proof check, which sends them back once and then marks a fault', () => {
  const line = readings => shapeFaults({ lines: [{ line: 1, result: 'met', readings }] });
  assert.deepEqual(line([{ value: 0 }]), [], 'readings faults are in tests/proof-loud.test.mjs');
  assert.deepEqual(line('0'), []);
});

test('a look that returns readings for a line stores each one as a sample', async () => {
  const REVIEW = { id: 'review', steps: [
    { id: 'children', kind: 'code', run: 'outcome.children' },
    { id: 'review', kind: 'agent', index: '/review.md' },
    { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
  const db = open(':memory:');
  const readings = [{ value: 0, made: T0 + DAY }, { value: 0, made: T0 }, { unread: true, made: T0 + 2 * DAY, reason: 'no report' }];
  const answer = { status: 'done', result: 'line 1 holds so far', verdict: 'wait',
    lines: [{ line: 1, result: 'wait', next: 60, value: '0', method: 'daily report', readings }, { line: 2, result: 'met', value: 'merged', evidence: 'e' }] };
  const adapters = { tracker: local({ db }), agent: { run: () => answer } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: body() });
  filed(db, 'G');
  await c.tick(); await c.settle();
  assert.deepEqual(db.checkIns('G', 1).map(s => [s.made, s.value, s.unread ?? false]), [[T0, 0, false], [T0 + DAY, 0, false], [T0 + 2 * DAY, null, true]]);
  assert.deepEqual(db.checkIns('G', 2), []);
});
