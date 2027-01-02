// A replay on a big board ends after its time budget, once it has made the least number of changes, so the reader can pass between two restarts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';
import { readerTrialAtStart, runReaderTrial } from '../src/trial-reader.mjs';

const run = async o => {
  const dir = mkdtempSync(join(tmpdir(), 'of-budget-'));
  try {
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
    const dbFile = join(dir, 'board.db');
    writeFileSync(dbFile, '');
    const { record } = await runReaderTrial({ guard, dbFile, lowPriority: false, timePass: false, wait: 3000, rss: () => 1, ...o });
    return record;
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('a replay past its time budget ends at the least number of changes and passes', async () => {
  const record = await run({ replay: 12, replayMs: 0, minChecks: 4 });
  assert.equal(record.checks, 4);
  assert.equal(record.result, 'passed');
});

test('a replay inside its time budget makes every change', async () => {
  const record = await run({ replay: 6, minChecks: 2 });
  assert.equal(record.checks, 6);
});

test('a first start switches the reader on with no trial; a difference turns it off and then the trial decides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-trust-'));
  try {
    const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir });
    assert.equal(await readerTrialAtStart({ guard, run: () => { throw new Error('no trial at a first start'); } }), 'new');
    assert.equal(guard.entry('reader').record.trusted, true);
    guard.differ('reader', 'held 1 full 2');
    assert.equal(guard.trust('reader'), false);
    assert.equal(guard.active('reader'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
