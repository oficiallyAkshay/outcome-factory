// A 'database is locked' answer is a held write, gone in moments: never a difference from a full read and never a bad live reading.
// A real difference still counts and still switches the reader off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialGuard } from '../src/trial.mjs';
import { runReaderTrial, readerTrialAtStart } from '../src/trial-reader.mjs';
import { windowTrialAtStart } from '../src/trial-window.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const quick = { lowPriority: false, timePass: false, wait: 3000, rss: () => 200 * 1024 * 1024, lockWaitMs: 1 };
const LOCK = () => { throw new Error('SQLITE_BUSY: database is locked'); };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'reader-lock-'));
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, db: join(dir, 'board.db'), g: trialGuard({ file: join(dir, 'trial.json'), root }) };
}

test('a replay step that meets a lock is retried, and is no mismatch when the lock stays', async () => {
  const { dir, db, g } = setup();
  try {
    let n = 0;
    const kinds = [['one lock then fine', () => { if (n++ === 0) LOCK(); }], ['always locked', LOCK]];
    const { record } = await runReaderTrial({ guard: g, dbFile: db, replay: 4, kinds, ...quick });
    assert.equal(record.mismatches, 0, JSON.stringify(record.steps));
    assert.equal(record.lock, true);
    assert.ok(g.entry('reader').readings.every(r => r.ok), 'no bad reading');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a real failure of a replay step is still a mismatch', async () => {
  const { dir, db, g } = setup();
  try {
    const { record } = await runReaderTrial({ guard: g, dbFile: db, replay: 2, kinds: [['broken', () => { throw new Error('no such column'); }]], ...quick, switchOn: false });
    assert.equal(record.result, 'failed'); assert.ok(record.mismatches > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a trial that a lock stopped at the start writes no bad reading and leaves a lock record', async () => {
  const { dir, db, g } = setup();
  try {
    g.differ('reader');
    assert.equal(await readerTrialAtStart({ guard: g, dbFile: db, run: LOCK }), 'old');
    const e = g.entry('reader');
    assert.equal(e.record.lock, true); assert.equal(e.readings.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a window trial that a lock stopped at the start writes no bad reading', async () => {
  const { dir, db, g } = setup();
  try {
    await windowTrialAtStart({ guard: g, name: 'sleep', dbFile: db, serve: LOCK });
    const e = g.entry('sleep');
    assert.equal(e.record.lock, true); assert.equal(e.readings.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
