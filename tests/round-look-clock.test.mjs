// A series whose review files its next round on a clock (live, 2026-12-22: a weekly audit round came due and was never filed).
// Two faults. The look counted the days from a later sync of the last round, since the board kept no creation time; and the line
// had taken a proof, so it set no next look and no review ran again. A ticket keeps the time it was made, which no later sync
// moves, and a proof line keeps the review's look clock beside its proof check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { judgedRows, lookClock, lookLate, restoreLookClocks, watchHold, lookKey } from '../src/watch.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 12, 8);
const PROOF = { target: { comparison: '<=', number: 0, unit: 'count' }, window: null, trigger: { type: 'clock', at: '09:00' }, source: { type: 'command', command: 'echo 0', select: 'number' }, readOn: 'anywhere' };
const BODY = '## Done when\n- No round is overdue by 2027-01-31 [rounds]\n';

test('a ticket synced again after its creation keeps its creation time', () => {
  let now = T0;
  const db = open(':memory:', { now: () => now });
  db.upsertTicket({ id: 'R-1', source: 's', title: 'Widgetry Audit (Dec 12)', seen: new Date(T0).toISOString() });
  assert.equal(db.ticket('R-1').created, T0, 'the first time the board stores it');
  now = T0 + 6 * DAY;
  db.upsertTicket({ id: 'R-1', source: 's', title: 'Widgetry Audit (Dec 12), edited', seen: new Date(now).toISOString() });
  const t = db.ticket('R-1');
  assert.equal(t.updated, T0 + 6 * DAY, 'the sync moved its update time');
  assert.equal(t.created, T0, 'and never its creation time');
  assert.equal(db.children('none').length, 0);
});

test('the tracker\'s own creation time wins over the time the board first stored the ticket', () => {
  let now = T0 + 3 * DAY;
  const db = open(':memory:', { now: () => now });
  db.upsertTicket({ id: 'R-2', source: 's', title: 'Read late' });
  assert.equal(db.ticket('R-2').created, T0 + 3 * DAY);
  now += DAY;
  db.upsertTicket({ id: 'R-2', source: 's', created: T0 });
  assert.equal(db.ticket('R-2').created, T0, 'a read that names it sets it');
  now += DAY;
  db.upsertTicket({ id: 'R-2', source: 's', title: 'Read again' });
  assert.equal(db.ticket('R-2').created, T0, 'a read that does not name it keeps it');
});

test('a ticket stored before the creation time was kept takes the time of its first board record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-created-')), file = join(dir, 'of.db');
  try {
    let now = T0;
    let db = open(file, { now: () => now });
    db.upsertTicket({ id: 'R-3', source: 's', title: 'Widgetry Audit (Dec 12)' });
    db.addEvent({ key: 'e1', source: 's', type: 'ticket.upsert', ticket: 'R-3', payload: { id: 'R-3', source: 's' } });
    now = T0 + 6 * DAY;
    db.addEvent({ key: 'e2', source: 's', type: 'ticket.upsert', ticket: 'R-3', payload: { id: 'R-3', source: 's' } });
    db.upsertTicket({ id: 'R-3', source: 's', title: 'Synced again' });
    db.upsertTicket({ id: 'R-4', source: 's', title: 'No record' });
    db.raw.exec('ALTER TABLE tickets DROP COLUMN created'); // as an older engine left it
    db.close();
    db = open(file, { now: () => now + DAY });
    assert.equal(db.ticket('R-3').created, T0, 'the first record, not the later sync');
    assert.equal(db.ticket('R-3').updated, T0 + 6 * DAY);
    assert.equal(db.ticket('R-4').created, null, 'a ticket with no record has none: never a guess');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a look clock is the review\'s minutes between the floor and the ceiling, kept at the ceiling, ended by 0', () => {
  const p = DEFAULT_POLICY;
  assert.equal(lookClock(60, null), 60 * MIN);
  assert.equal(lookClock(1, null), p.watchFloor);
  assert.equal(lookClock(99_999, null), p.watchCeiling);
  assert.equal(lookClock(undefined, null), null, 'a line with no clock and no look sets none');
  assert.equal(lookClock(undefined, T0), p.watchCeiling, 'a line that has one keeps it when a look forgets it');
  assert.equal(lookClock(0, T0), null, 'look 0 ends it');
  assert.equal(p.watchCeiling, 1440 * MIN);
});

function series(now) {
  const db = open(':memory:', { now });
  db.upsertTicket({ id: 'S', source: 's', job: 'review', intent: 'open', body: BODY });
  db.judgeLines('S', 'r0', [{ line: 1, state: 'wait', value: '0 overdue', method: 'count the rounds', next: T0 + DAY }]);
  db.addEntry({ ticket: 'S', kind: 'note', key: lookKey('S', 'r0'), body: { text: 'Watching line 1.' } });
  db.setTypedProof('S', 1, PROOF); // the proof takes the line: its next look is cleared
  return db;
}

test('a proof line keeps the look the review asks for, at most a day ahead after each look', () => {
  let now = T0;
  const db = series(() => now);
  assert.equal(db.lines('S')[0].next, null);
  const look = entry => db.judgeLines('S', `r${now}`, judgedRows({ lines: [entry] }, db.lines('S'), now, DEFAULT_POLICY, new Map(), now))[0];
  assert.equal(look({ line: 1 }).next, null, 'no clock and no look: the proof check alone');
  assert.equal(look({ line: 1, look: 1440 }).next, T0 + DAY, 'the review gives its clock');
  assert.equal(watchHold(db, 'S', db.lines('S'), T0 + DAY / 2).until, T0 + DAY - DEFAULT_POLICY.watchEarly, 'held until that look');
  assert.equal(watchHold(db, 'S', db.lines('S'), T0 + DAY), null, 'then the review is due');
  now = T0 + DAY;
  const row = look({ line: 1 });
  assert.deepEqual([row.state, row.next], ['wait', T0 + 2 * DAY], 'a look that gives none keeps it, a day ahead');
  now = T0 + 2 * DAY;
  assert.equal(look({ line: 1, look: 5 }).next, now + DEFAULT_POLICY.watchFloor);
  assert.equal(look({ line: 1, look: 0 }).next, null, 'look 0 ends the clock');
  assert.equal(watchHold(db, 'S', db.lines('S'), now + 9 * DAY).until, db.lines('S')[0].due, 'and the outcome waits for its proof check alone, until the line\'s date');
});

test('a proof line the review watched before its proof gets one look, once', () => {
  let now = T0;
  const db = series(() => now);
  now = T0 + 10 * DAY;
  db.upsertTicket({ id: 'N', source: 's', job: 'review', intent: 'open', body: BODY });
  db.judgeLines('N', 'r0', [{ line: 1, state: 'wait', value: null, method: null, next: null }]);
  db.setTypedProof('N', 1, PROOF); // never looked at by a review on a clock
  assert.equal(watchHold(db, 'S', db.lines('S'), now).until, db.lines('S')[0].due, 'before: nothing starts its review again before the line\'s date');
  assert.deepEqual(restoreLookClocks(db), [{ outcome: 'S', line: 1 }]);
  assert.equal(db.lines('S')[0].next, now);
  assert.equal(db.lines('N')[0].next, null, 'a line no review watched on a clock gets none');
  assert.equal(watchHold(db, 'S', db.lines('S'), now), null, 'its review is due now');
  db.lookAt('S', 1, null);
  assert.deepEqual(restoreLookClocks(db), [], 'only once for a database');
  assert.equal(db.lines('S')[0].next, null);
});

test('a line at wait whose proof the owner removed is due for a review now, not at its date', () => {
  let now = T0;
  const db = series(() => now);
  now = T0 + 10 * DAY;
  assert.equal(watchHold(db, 'S', db.lines('S'), now).until, db.lines('S')[0].due, 'with its proof, the proof check reads it');
  db.removeProof('S', 1, { by: 'owner', reason: 'the review settles it', pick: false });
  assert.equal(watchHold(db, 'S', db.lines('S'), now), null, 'without it, only a review can');
  assert.ok(lookLate(db, 'S', db.lines('S'), now).late > now, 'and nobody is asked about a missed look');
  db.addEntry({ ticket: 'S', kind: 'note', key: lookKey('S', 'r1'), body: { text: 'Watching line 1.' } });
  db.judgeLines('S', 'r1', [{ line: 1, state: 'wait', value: '1 of 2', method: 'count', next: now + DAY, at: now }]);
  assert.equal(watchHold(db, 'S', db.lines('S'), now).until, now + DAY - DEFAULT_POLICY.watchEarly, 'after that look it waits for the next one the review set');
});
