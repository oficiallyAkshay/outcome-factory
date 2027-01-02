// A trial a 'database is locked' answer stopped at the start is no bad live reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialGuard } from '../src/trial.mjs';
import { windowTrialAtStart } from '../src/trial-window.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LOCK = () => { throw new Error('SQLITE_BUSY: database is locked'); };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'reader-lock-'));
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, db: join(dir, 'board.db'), g: trialGuard({ file: join(dir, 'trial.json'), root }) };
}

test('a window trial that a lock stopped at the start writes no bad reading', async () => {
  const { dir, db, g } = setup();
  try {
    await windowTrialAtStart({ guard: g, name: 'sleep', dbFile: db, serve: LOCK });
    const e = g.entry('sleep');
    assert.equal(e.record.lock, true); assert.equal(e.readings.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
