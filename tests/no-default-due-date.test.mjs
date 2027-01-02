// A line has a date only when its words give one (src/due.mjs). "The owner stopped watching" is its own column, `stopped`, and no line
// waits for ever unseen for want of a date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open, MIGRATIONS, recount } from '../src/db.mjs';
import { dueOf } from '../src/due.mjs';
import { judgedRows, watchHold, watchDue, lookLate, applyWatchAnswer, restoreLookClocks, lookKey, WATCH_MORE, WATCH_STOP } from '../src/watch.mjs';
import { builtins } from '../src/steps.mjs';
import { proveLines, stateOf } from '../src/proof-watch.mjs';
import { scheduleProofs, FIRST_AFTER } from '../src/proof-schedule.mjs';
import { lockOn } from '../src/proof-look.mjs';
import { proofChanges } from '../src/proof-typed.mjs';
import { raise, answer } from '../src/questions.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 20, 12);
const BODY = lines => `## Done when\n${lines.map(l => `- ${l}`).join('\n')}`;
const target = { comparison: '>=', number: 3, unit: 'count' };
// A proof code reads: an open build ticket never locks it, so its close gate is what holds it.
const counted = typedProof({ target, source: { type: 'command', command: 'count', select: 'number' }, readOn: 'engine Mac' });

function world(lines = ['Ten users']) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  // Old data (created: 0): its lines keep no proof, so the watch of a line with none is what these read (src/line-proof.mjs newLines).
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', created: 0, body: BODY(lines) });
  return { db, clock };
}
const one = db => db.lines('G')[0];
const wait = (db, more = {}) => db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', value: 'v', method: 'm', next: null, ...more }]);
const hold = (db, now) => watchHold(db, 'G', db.lines('G'), now);

test('a date comes from the step\'s words alone', () => {
  assert.equal(dueOf('Ten users', T0), null);
  assert.equal(dueOf('Ten users within 2 weeks', T0), T0 + 14 * DAY);
  assert.equal(dueOf('Ten users by 2027-01-15', T0), Date.UTC(2027, 0, 15, 23, 59, 59, 999));
  const { db } = world(['Ten users', 'Ten users within 3 days']);
  assert.deepEqual(db.lines('G').map(l => [l.due, l.stopped]), [[null, null], [T0 + 3 * DAY, null]]);
});

test('Stop watching marks the line stopped, and Watch 30 more days gives it a date', async () => {
  for (const [choice, want] of [[WATCH_STOP, ['not met', null, 1]], [WATCH_MORE, ['wait', T0 + DEFAULT_POLICY.watchDays * DAY, null]]]) {
    const { db } = world();
    wait(db);
    await raise(db, 'G', { need: { kind: 'ticket' }, text: 'Watch?', body: 'Watch?', choices: [{ label: WATCH_MORE }, { label: WATCH_STOP }], watch: [1], class: 'owner', suggestion: WATCH_MORE, evidence: ['now v'] }, {}, {});
    answer(db, 'G', { round: 1, choice });
    applyWatchAnswer(db, 'G');
    assert.deepEqual([one(db).state, one(db).due, one(db).stopped], want, choice);
  }
});

test('a step with no date can wait, and only a stopped one cannot', () => {
  const { db } = world();
  const review = { lines: [{ line: 1, result: 'wait', next: 60, value: 'v', method: 'm' }] };
  const [row] = judgedRows(review, db.lines('G'), T0);
  assert.deepEqual([row.state, row.next], ['wait', T0 + 60 * MIN]);
  assert.equal(judgedRows(review, [{ ...one(db), stopped: 1 }], T0)[0].state, 'not met');
});

test('a proof step with no date takes the review\'s look clock, and a stopped one takes none', () => {
  const { db } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  wait(db);
  const review = { lines: [{ line: 1, look: 1440 }] };
  assert.equal(judgedRows(review, db.lines('G'), T0)[0].next, T0 + DAY);
  assert.equal(judgedRows(review, [{ ...one(db), state: 'not met', stopped: 1 }], T0)[0].next, null);
  assert.deepEqual(restoreLookClocks(db), [], 'no look notes, no clock to restore');
  db.addEntry({ ticket: 'G', kind: 'note', key: lookKey('G', 'r0'), body: { text: 'Watching.' } });
  db.kvDelete('watch:proof-look-clocks');
  assert.deepEqual(restoreLookClocks(db), [{ outcome: 'G', line: 1 }], 'a step with no date is still watched');
});

// Each kind of waiting step with no date, and what brings it back.
test('waiting with a next look: the review comes back at that look', () => {
  const { db } = world();
  wait(db, { next: T0 + DAY });
  assert.equal(hold(db, T0 + HOUR).until, T0 + DAY - DEFAULT_POLICY.watchEarly);
  assert.equal(watchDue(db, T0 + HOUR), T0 + DAY - DEFAULT_POLICY.watchEarly);
  assert.equal(hold(db, T0 + DAY), null);
});

test('waiting on a wake event: the event brings the review back', () => {
  const { db, clock } = world();
  wait(db, { wake: JSON.stringify({ events: ['pr.merged'] }) });
  assert.ok(hold(db, T0 + HOUR), 'held until it comes');
  clock.now = T0 + HOUR;
  db.addEvent({ key: 'e1', source: 's', type: 'pr.merged', ticket: 'G', payload: { number: 1 } });
  assert.equal(hold(db, T0 + 2 * HOUR), null);
});

test('waiting with no date, no look, no proof and no wake: the review is due now', () => {
  const { db } = world();
  wait(db);
  assert.equal(hold(db, T0 + HOUR), null);
});

test('waiting after its proof was removed: the review is due now', () => {
  const { db } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  wait(db);
  db.removeProof('G', 1, { by: 'owner', reason: 'no count', pick: false });
  assert.equal(hold(db, T0 + HOUR), null);
  assert.equal(lookLate(db, 'G', db.lines('G'), T0 + HOUR), null, 'no look was ever set, so none is missed');
});

test('waiting on a clock proof: the proof check keeps reading it, long past 30 days', () => {
  const { db, clock } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  wait(db);
  scheduleProofs(db);
  clock.now = T0 + 90 * DAY;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]]);
  assert.equal(stateOf(db, 'G', one(db), lockOn(db, 'G', one(db)), clock.now).state, 'waiting', 'no date turns it into not met');
});

test('waiting on an event proof: it is read once after it is filed, before any event comes', () => {
  const { db, clock } = world();
  db.setTypedProof('G', 1, typedProof({ target, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'judged-text', text: 't', question: 'Are three merged?' } }));
  wait(db);
  scheduleProofs(db);
  clock.now = T0 + FIRST_AFTER + MIN;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]]);
});

test('the last-look question is never asked of a step with no date', async () => {
  const { db } = world();
  const { code } = builtins({});
  const review = { verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 60, value: 'v', method: 'm' }] };
  const out = await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(out.verdict, 'wait');
  assert.equal(db.entries('G', 'question').length, 0);
});

test('a waiting proof says what the close gate waits on: tickets, the last check or the date', async () => {
  const gate = async (text, setup, check = 3) => {
    const { db, clock } = world([text]);
    db.setTypedProof('G', 1, counted);
    db.addCheckIns('G', 1, [{ value: check, made: T0 - HOUR }]);
    await setup(db, clock);
    return stateOf(db, 'G', one(db), lockOn(db, 'G', one(db)), clock.now);
  };
  const build = (db, intent) => db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent, title: 'Build', line: 1 });
  assert.equal((await gate('Three readings', db => build(db, 'open'))).waitsOn, 'tickets');
  assert.equal((await gate('Three readings', db => build(db, 'closed'))).waitsOn, 'last-check');
  assert.equal((await gate('Rounds run until 2027-06-01', () => {})).waitsOn, 'date');
  const { db } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  await proveLines(db, 'G');
  assert.equal(one(db).mark.state, 'waiting');
});

test('a check-in keeps its named items and how many were left out', () => {
  const { db } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  const items = [{ name: 'a', ok: true }, { name: 'b', ok: false, url: 'https://example.com/b' }];
  db.addCheckIns('G', 1, [{ value: 1, made: T0, items, itemsCut: 4 }, { value: 2, made: T0 + 1 }]);
  const [first, second] = db.checkIns('G', 1);
  assert.deepEqual([first.items, first.itemsCut], [items, 4]);
  assert.deepEqual(['items' in second, 'itemsCut' in second], [false, false]);
});

test('a save that sends no kind or items keeps the step\'s while its target and source stay', () => {
  const { db } = world();
  const items = { path: '', name: 'name', ok: 'ok' };
  const proof = typedProof({ target });
  db.setTypedProof('G', 1, { ...proof, kind: 'list', items, measure: 'files' });
  db.setTypedProof('G', 1, { ...proof, window: { count: 2, unit: 'hours', reason: 'r' } });
  assert.deepEqual([one(db).proof.kind, one(db).proof.items, one(db).proof.measure], ['list', items, 'files']);
  db.setTypedProof('G', 1, typedProof({ target: { ...target, number: 9 } }));
  assert.deepEqual(['kind' in one(db).proof, 'items' in one(db).proof, 'measure' in one(db).proof], [false, false, false]);
});

test('the recount of an edit is worked out with no write', () => {
  const { db } = world();
  db.setTypedProof('G', 1, typedProof({ target }));
  const l = one(db), next = typedProof({ target, source: { type: 'command', command: 'other', select: 'number' } });
  const got = recount(l, next, proofChanges(l.proof, next), 'owner', T0 + 5);
  assert.deepEqual([got.mark.from, got.edits.length], [T0 + 5, 1]);
  assert.deepEqual(one(db), l, 'the line is as it was');
});

// An old database: every line had a date (30 days after it was stored when its words gave none), and a null date meant stopped.
test('the first open of an older database splits stopped from no date, once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-due-')), path = join(dir, 'of.db');
  try {
    let now = T0;
    let db = open(path, { now: () => now });
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal',
      body: BODY(['No words', 'By 2027-01-15', 'Within 2 weeks', 'Stopped', 'Watched longer', 'Watched longer by 2027-01-15']) });
    now = T0 + 40 * DAY;
    db.addEntry({ ticket: 'G', kind: 'note', key: 'watched:G:1', body: { text: 'The owner answered Watch 30 more days for lines 5, 6.' } });
    const answered = now + 30 * DAY;
    db.raw.exec('ALTER TABLE lines DROP COLUMN stopped');
    const set = db.raw.prepare('UPDATE lines SET due=? WHERE outcome=? AND line=?');
    for (const [line, due] of [[1, T0 + 30 * DAY], [2, T0 + 30 * DAY], [3, T0 + 14 * DAY], [4, null], [5, answered], [6, answered]]) set.run(due, 'G', line);
    db.close();
    db = open(path, { now: () => now });
    const iso = Date.UTC(2027, 0, 15, 23, 59, 59, 999);
    assert.deepEqual(db.lines('G').map(l => [l.due, l.stopped]), [[null, null], [iso, null], [T0 + 14 * DAY, null], [null, 1], [answered, null], [answered, null]]);
    db.raw.prepare('UPDATE lines SET due=? WHERE line=1').run(T0);
    db.close();
    db = open(path, { now: () => now });
    assert.equal(db.lines('G')[0].due, T0, 'a second open changes nothing');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database from before the watch reads no line as stopped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-prewatch-')), path = join(dir, 'of.db');
  try {
    const raw = new DatabaseSync(path), at = MIGRATIONS.findIndex(m => m.name === 'watchLines');
    raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const m of MIGRATIONS.slice(0, at)) typeof m === 'string' ? raw.exec(m) : m(raw);
    raw.prepare(`INSERT INTO meta (key,value) VALUES ('version',?)`).run(String(at));
    raw.prepare('INSERT INTO lines (outcome,line,text) VALUES (?,?,?)').run('G', 1, 'No words');
    raw.close();
    const db = open(path);
    assert.deepEqual([one(db).due, one(db).stopped], [null, null]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database an engine from before `stopped` wrote climbs to a new number, and keeps its proofs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-number-')), path = join(dir, 'of.db');
  try {
    let db = open(path, { now: () => T0 });
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: BODY(['No words']) });
    const proof = { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'pull-request', repo: 'web', number: 1, select: 'field:count' }, readOn: 'anywhere' };
    db.setTypedProof('G', 1, proof);
    db.raw.exec('ALTER TABLE lines DROP COLUMN stopped');
    const before = MIGRATIONS.findIndex(m => m.name === 'typedOnly') + 1;
    db.raw.prepare(`UPDATE meta SET value=? WHERE key='version'`).run(String(before));
    db.close();
    db = open(path, { now: () => T0 });
    assert.ok(Number(db.meta('version')) > before, 'an older engine refuses it, so it never reads "no date" as stopped');
    assert.deepEqual(one(db).proof, proof);
    assert.equal(readdirSync(`${path}.snapshots`).length, 1, 'a copy was taken before the climb');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
