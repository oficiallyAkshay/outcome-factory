// `trial run reader`: the front process against a full read on a copy of the board, the live sample, the guard rules of the change
// and the limits that keep the trial out of the way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { trialGuard, READERS } from '../src/trial.mjs';
import { runReaderTrial, readerTrialAtStart, lockTrial, checkDisk, REPLAY, MAX_RSS, limitFor, GROWTH_FROM, MAX_RSS_CAP } from '../src/trial-reader.mjs';
import { cleanTrialCopies } from '../src/trial-changes.mjs';
import { createSampler, judge } from '../src/front-sample.mjs';
import { createFront } from '../src/front.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-reader-'));
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, db: join(dir, 'board.db'), g: trialGuard({ file: join(dir, 'trial.json'), root }) };
}
// The in-process trial reads the memory of the whole test process, which varies with the runner: a fixed reading keeps these tests off it.
// The limit itself is tested with maxRss: 1 and with the isolated trial.
const quick = { lowPriority: false, timePass: false, wait: 3000, rss: () => 200 * 1024 * 1024 };

test('the replay is at least 5,000 changes and the limit is 1 GB', () => { assert.ok(REPLAY >= 5000); assert.equal(MAX_RSS, 1024 ** 3); });

test('a passed trial replays every kind of change, records its memory, run time and pass times, and switches on', async () => {
  const { dir, db, g } = setup();
  try {
    const { record, on } = await runReaderTrial({ guard: g, dbFile: db, replay: 36, ...quick, timePass: true });
    assert.equal(record.result, 'passed', JSON.stringify(record.steps));
    assert.equal(record.checks, 36); assert.equal(record.mismatches, 0); assert.equal(on, true);
    assert.ok(record.peakRssBytes > 0 && record.peakRssBytes < MAX_RSS); assert.ok(record.runMs > 0);
    assert.equal(typeof record.passMs.without, 'number'); assert.equal(typeof record.passMs.with, 'number');
    assert.equal(g.active('reader'), true);
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.trial-')), [], 'the copy is deleted at the end');
    assert.equal(existsSync(`${db}.reader-trial.lock`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a trial that stops above the memory limit is no pass and leaves the change off', async () => {
  const { dir, db, g } = setup();
  try {
    await assert.rejects(runReaderTrial({ guard: g, dbFile: db, replay: 30, ...quick, maxRss: 1 }), /stopped: it holds \d+ bytes of memory, over the limit of 1/);
    assert.equal(g.active('reader'), false); assert.equal(g.valid('reader'), false);
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.trial-')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the disk is checked before the board is copied', async () => {
  const { dir, db, g } = setup();
  try {
    assert.throws(() => checkDisk(db, () => 0), /0 bytes of disk are free/);
    await assert.rejects(runReaderTrial({ guard: g, dbFile: db, replay: 5, ...quick, free: () => 0 }), /stopped before it copied the board/);
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.trial-')), [], 'nothing was copied');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a second trial is refused while one runs, and a lock of a dead process is taken over', () => {
  const { dir, db } = setup();
  try {
    const unlock = lockTrial(db);
    assert.throws(() => lockTrial(db), /already runs/);
    unlock();
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(`${db}.reader-trial.lock`, String(dead));
    lockTrial(db)();
    assert.equal(existsSync(`${db}.reader-trial.lock`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the trial waits between changes while the engine holds back new jobs', async () => {
  const { dir, db, g } = setup();
  try {
    let polls = 0;
    const { record } = await runReaderTrial({ guard: g, dbFile: db, replay: 12, ...quick, holdPollMs: 5, holdBack: () => ++polls <= 4 });
    assert.equal(record.waitedForHoldBack, 4); assert.equal(record.result, 'passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a killed trial leaves no copy after the engine starts again', () => {
  const { dir, db } = setup();
  try {
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const left = join(dir, `board.db.trial-${dead}-abc`), mine = join(dir, `board.db.trial-${process.pid}-abc`);
    mkdirSync(left); writeFileSync(join(left, 'board.db'), 'x'); mkdirSync(mine);
    cleanTrialCopies(db);
    assert.equal(existsSync(left), false); assert.equal(existsSync(mine), true, 'a copy of a live trial stays');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an update that changes a file of the front process keeps the pass valid and starts no trial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-reader-files-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/front.mjs'), 'one'); writeFileSync(join(dir, 'src/front-helper.mjs'), 'one'); writeFileSync(join(dir, 'src/held-rows.mjs'), 'one');
    const g = trialGuard({ file: join(dir, 'trial.json'), root: dir });
    g.record('reader', { checks: 5000, mismatches: 0 }); g.turnOn('reader');
    g.record('changes', { checks: 9, mismatches: 0 }); g.turnOn('changes');
    writeFileSync(join(dir, 'src/front.mjs'), 'two'); writeFileSync(join(dir, 'src/held-rows.mjs'), 'two'); // an update
    let ran = 0;
    assert.equal(await g.decide('reader', async () => { ran++; return { checks: 1, mismatches: 0 }; }), 'new');
    assert.equal(ran, 0); assert.equal(g.valid('reader'), true); assert.equal(g.active('reader'), true);
    assert.equal(g.valid('changes'), false, 'a change that is not stable still goes stale');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('50 clean readings in a row count as 50', () => {
  const { dir, g } = setup();
  try {
    let t = 1_000_000;
    const timed = trialGuard({ file: join(dir, 'timed.json'), root, now: () => t });
    timed.record('reader', { checks: 5000, mismatches: 0 }); timed.turnOn('reader');
    for (let i = 0; i < 50; i++) { timed.reading('reader', READERS.reader({ front: 1, slowReads: 0, bytes: 1, differences: 0, behindMs: 0 })); t += 1000; }
    const n = JSON.parse(readFileSyncSafe(join(dir, 'timed.json'))).reader.readings.length;
    assert.equal(n, 50);
    assert.equal(timed.check('reader'), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
const readFileSyncSafe = f => spawnSync('cat', [f], { encoding: 'utf8' }).stdout;

test('a reading with a difference or an answer more than 2 seconds behind is bad', () => {
  assert.equal(READERS.reader({ front: 1, slowReads: 0, bytes: 1, differences: 1 }).ok, false);
  assert.equal(READERS.reader({ front: 1, slowReads: 0, bytes: 1, behindMs: 2001 }).ok, false);
  assert.equal(judge({ differences: 0, heldChange: 9, boardChange: 9, behindSince: null, now: 0 }).ok, true);
});

const rows = n => Array.from({ length: n }, (_, i) => ({ id: `T-${i}`, title: `t${i}` }));
function sampler({ planted, board, now }) {
  const state = { change: board, rows: rows(3) };
  const s = createSampler({ read: async () => ({ rows: structuredClone(state.rows), change: state.change }), peek: async () => state.change, now: () => now.t, sleep: async ms => { now.t += ms; }, pollMs: 100 });
  return { s, state };
}

test('a planted wrong row gives a bad reading', async () => {
  const now = { t: 0 }, { s, state } = sampler({ board: 7, now });
  await s.fill(); s.heldChange = 7;
  assert.equal((await s.sample()).ok, true);
  state.change = 8; s.heldChange = 8; s.held.set('T-1', { id: 'T-1', title: 'wrong' });
  assert.equal((await s.sample()).healed, true, 'a first standing difference is healed');
  state.change = 9; s.heldChange = 9; s.held.set('T-1', { id: 'T-1', title: 'wrong again' });
  const r = await s.sample();
  assert.equal(r.ok, false); assert.equal(r.differences, 1);
});

test('an answer that never arrives gives a bad reading, and a sample of an unchanged board gives none', async () => {
  const now = { t: 0 }, { s, state } = sampler({ board: 7, now });
  await s.fill(); s.heldChange = 7;
  assert.equal(await s.sample().then(r => r.ok), true);
  assert.equal(await s.sample(), null, 'the board did not change');
  state.change = 8; state.rows[0] = { id: 'T-0', title: 'new' }; // the stream never delivers it
  const r = await s.sample(); // the wait for the stream runs its full 2 seconds, then the reading is bad
  assert.equal(r.ok, false); assert.ok(r.behindMs > 2000);
});

test('a start after a difference runs the reader trial, switches it on and keeps a reading; a trial that throws leaves a failed record with its cause', async () => {
  const { dir, db, g } = setup();
  try {
    g.differ('reader');
    await new Promise(ok => setTimeout(ok, 5));
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, replay: 12, ...quick }), 'new');
    assert.equal(g.entry('reader').on, true); assert.equal(g.entry('reader').record.result, 'passed'); assert.ok(g.entry('reader').readings.length >= 1);
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, run: () => { throw new Error('no second trial'); } }), 'new'); // valid: not run again
    const o = setup();
    try {
      o.g.differ('reader');
      assert.equal(await readerTrialAtStart({ guard: o.g, dbFile: o.db, run: () => { throw new Error('database is locked'); } }), 'old');
      const e = o.g.entry('reader');
      assert.equal(e.record.result, 'failed'); assert.match(e.record.error, /locked/); assert.equal(e.record.lock, true); assert.equal(e.readings.at(-1)?.ok !== false, true, 'a lock is no bad reading');
    } finally { rmSync(o.dir, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an isolated trial counts only its own memory: a caller that holds more than the limit still passes', async () => {
  const { dir, db, g } = setup();
  const ballast = Buffer.alloc(700 * 1024 * 1024, 1); // the caller (the engine) holds this, over the limit below
  try {
    assert.ok(process.memoryUsage().rss > 600 * 1024 * 1024);
    const { record, on } = await runReaderTrial({ guard: g, dbFile: db, replay: 12, isolate: true, maxRss: 500 * 1024 * 1024 });
    assert.equal(record.result, 'passed', JSON.stringify(record));
    assert.equal(record.checks, 12); assert.equal(record.mismatches, 0); assert.equal(on, true);
    assert.ok(record.peakRssBytes > 0 && record.peakRssBytes < 500 * 1024 * 1024, `peak ${record.peakRssBytes}`);
    assert.equal(existsSync(`${db}.reader-trial.lock`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); ballast.fill(0); }
});

test('an isolated trial whose process gives no answer fails with the cause and no pass', async () => {
  const { dir, db, g } = setup();
  try {
    const replayChild = async () => { throw new Error('the reader trial process ended with code 1 and no answer'); };
    await assert.rejects(runReaderTrial({ guard: g, dbFile: db, isolate: true, replayChild }), /no answer/);
    assert.equal(g.active('reader'), false);
    assert.equal(existsSync(`${db}.reader-trial.lock`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a passed record with the reader off switches it on at start; a difference keeps it off until a new trial; an owner off stays', async () => {
  const { dir, db, g } = setup();
  try {
    g.register();
    g.record('reader', { checks: 783, mismatches: 0 });
    assert.equal(g.entry('reader').on, false);
    const none = () => { throw new Error('no trial'); };
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, run: none }), 'new');
    assert.equal(g.entry('reader').on, true);
    g.reading('reader', { ok: false, detail: '1 difference(s)', each: true });
    g.turnOff('reader');
    let ran = 0;
    const run = async ({ guard }) => { ran++; guard.record('reader', { checks: 5, mismatches: 0 }); guard.reading('reader', { ok: true, each: true }); guard.turnOn('reader'); };
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, run }), 'new');
    assert.equal(ran, 1);
    g.override('reader', 'off');
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, run: none }), 'old');
    assert.equal(g.entry('reader').on, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the memory limit of the replay grows with the board file, from 1 GB to at most 3 GB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-limit-')), f = join(dir, 'w.db');
  try {
    writeFileSync(f, 'x');
    assert.equal(limitFor(f), MAX_RSS, 'a small board keeps the 1 GB limit');
    truncateSync(f, GROWTH_FROM + 600 * 1024 ** 2);
    assert.equal(limitFor(f), MAX_RSS + 600 * 1024 ** 2, 'a board over 512 MB adds what it holds over that');
    truncateSync(f, 8 * 1024 ** 3);
    assert.equal(limitFor(f), MAX_RSS_CAP, 'the limit stops at 3 GB');
    assert.equal(limitFor(join(dir, 'none.db')), MAX_RSS, 'a missing file gives the base limit');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
