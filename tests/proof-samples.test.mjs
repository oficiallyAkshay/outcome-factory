// A Done-when line's Proof and After rows are read into its record when its outcome's text is synced, the way its date is.
// Each check-in a proof check returns is kept as one sample entry with its value, its source and the time its proof was made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { ownProof } from '../src/line-proof.mjs';
import { SCHEMAS } from '../src/schema.mjs';

const DAY = 86_400_000, T0 = Date.UTC(2026, 11, 1, 9);
const REPORT = { type: 'web-page', url: 'https://shop.example/report', read: 'the daily report' }, SOURCE = 'web-page https://shop.example/report the daily report';
const PROOF = { target: { comparison: '=', number: 0, unit: 'count' }, window: { count: 3, unit: 'days', reason: 'three daily reports in a row' }, trigger: { type: 'clock', at: '09:00' }, source: REPORT, readOn: 'anywhere' };
const body = (more = '') => `## Done when\n- Card cache matches Google [cache-matches]\n  Three daily reports in a row.\n  After: proof-is-written${more}\n- Ship the parser`;

function world() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: body() });
  db.setTypedProof('G', 1, PROOF);
  return { db, clock };
}

test('a synced line keeps its typed proof and holds its After keys; a new line with none holds its own proof and no After', () => {
  const { db } = world();
  const [one, two] = db.lines('G');
  assert.deepEqual(one.proof, PROOF);
  assert.deepEqual(one.after, ['proof-is-written']);
  assert.equal(one.detail, 'Three daily reports in a row. After: proof-is-written', 'the detail the app shows is unchanged');
  assert.deepEqual([two.proof, two.after], [ownProof('G', two), null], 'a new line written with no proof gets its own (src/line-proof.mjs)');
  db.upsertTicket({ id: 'G', source: 's', body: body().replace('After: proof-is-written', 'After: Not A Key') });
  assert.match(db.lines('G')[0].after.reason, /line key/);
  assert.deepEqual(db.lines('G')[0].proof, PROOF, 'a sync of the text keeps the proof');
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
    again.setTypedProof('G', 1, PROOF);
    assert.deepEqual(again.lines('G')[0].proof, PROOF);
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
    { line: 'cache-matches', value: 1, source: SOURCE, made: T0, got: clock.now },
    { line: 'cache-matches', value: 0, source: 'report of day 2', made: T0 + DAY, got: clock.now },
    { line: 'cache-matches', value: 0, source: SOURCE, made: T0 + 2 * DAY, got: clock.now }]);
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
  assert.deepEqual(db.checkIns('G', 1), [{ line: 'cache-matches', value: null, source: SOURCE, made: T0 + DAY, unread: true, reason: 'the report folder is empty', got: T0 + DAY }]);
  assert.throws(() => db.addCheckIns('G', 1, [{ value: 3 }]), /no time its proof was made/);
  assert.throws(() => db.addCheckIns('G', 9, [{ value: 3, made: T0 }]), /no Done-when line 9/);
});

test('a changed source restarts the count and keeps the check-ins; a new window keeps the count', () => {
  const { db } = world();
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 0, made: T0 + DAY }]);
  db.upsertTicket({ id: 'G', source: 's', body: `${body()}\n- A third line` });
  assert.equal(db.checkIns('G', 1).length, 2, 'a sync of the text keeps the check-ins');
  db.setTypedProof('G', 1, { ...PROOF, window: { ...PROOF.window, count: 4 } });
  assert.equal(db.checkIns('G', 1).length, 2, 'a new window keeps the check-ins: they count against the same measure');
  assert.equal(db.lines('G')[0].mark?.from, undefined);
  db.setTypedProof('G', 1, { ...PROOF, window: { ...PROOF.window, count: 4 }, source: { ...REPORT, url: 'https://shop.example/hourly' } });
  assert.equal(db.checkIns('G', 1).length, 2, 'a new source deletes no check-in');
  assert.equal(db.lines('G')[0].mark.from, db.now(), 'it restarts the count: the earlier check-ins are history');
});

test('a changed proof clears the stored next look, so the next check follows the new trigger at once', () => {
  const { db } = world();
  const slot = T0 + DAY + 30 * 60_000;
  db.judgeLines('G', null, [{ line: 1, state: 'wait', value: 'no check-in yet', next: slot }]);
  db.upsertTicket({ id: 'G', source: 's', body: `${body()}\n- A third line` });
  assert.equal(db.lines('G')[0].next, slot, 'a sync of the text keeps its next look');
  db.setTypedProof('G', 1, { ...PROOF, trigger: { type: 'clock', every: 1, unit: 'hours' } });
  assert.equal(db.lines('G')[0].next, null, 'the old daily slot is no longer the next look');
});

test('every field addCheckIns can write is a property of the sample entry schema, so the writer and the schema never drift apart', () => {
  // A check-in where every field is set: each optional part of the stored body is written, including one added to the writer later.
  const every = unread => new Proxy({}, { get: (_, k) => k === 'made' ? T0 : k === 'unread' ? unread : k === 'value' ? 1 : `a ${String(k)}` });
  const { db } = world(), props = Object.keys(SCHEMAS.entry.$defs.sample.properties), written = new Set();
  for (const unread of [true, false]) {
    db.addCheckIns('G', 1, [every(unread)]);
    for (const e of db.entries('G', 'sample')) Object.keys(e.body).forEach(k => written.add(k));
  }
  assert.ok(written.has('saw') && written.has('unread') && written.has('skipped') && written.has('manual'), `each optional field was written: ${[...written]}`);
  assert.deepEqual([...written].filter(k => !props.includes(k)), [], 'no written field is missing from schemas/entry.json sample');
});
