// A reader trial whose process is killed and gives no answer is no verdict: it rests the short stopped rest, is tried again by itself, and the reader comes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard, STOPPED_REST_MS } from '../src/trial.mjs';
import { retryStopped } from '../src/front-watch.mjs';
import { readerTrialAtStart, runReaderTrial } from '../src/trial-reader.mjs';

const rig = () => { const dir = mkdtempSync(join(tmpdir(), 'of-crash-')); let t = 10_000_000; const g = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t }); return { dir, g, tick: n => { t += n; } }; };

test('a trial process that ended with no answer is tried again after the short rest', async () => {
  const { dir, g, tick } = rig();
  try {
    const crash = async () => { throw new Error('the reader trial process ended with code null and no answer'); };
    g.differ('reader');
    await readerTrialAtStart({ guard: g, run: crash });
    assert.equal(g.entry('reader').record.result, 'failed');
    assert.match(g.entry('reader').record.stopped, /no answer/);
    assert.equal(g.rests('reader'), true);
    tick(STOPPED_REST_MS + 1000);
    assert.equal(g.rests('reader'), false, 'the rest is 30 minutes, not a day');
    assert.equal(await retryStopped({ guard: g, trials: { reader: async () => ({ checks: 6, mismatches: 0 }) } }), 'reader');
    assert.equal(g.active('reader'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a retry whose process is killed again is recorded and rests, so it does not run at every look', async () => {
  const { dir, g, tick } = rig();
  try {
    g.register(); g.record('reader', { checks: 0, mismatches: 0, stopped: 'first' });
    tick(STOPPED_REST_MS + 1000);
    let runs = 0;
    const crash = () => { runs++; return runReaderTrial({ guard: g, dbFile: join(dir, 'work.db'), isolate: true, switchOn: false, replayChild: async () => { throw new Error('the reader trial process ended with code null and no answer'); } }); };
    assert.equal(await retryStopped({ guard: g, trials: { reader: crash } }), null);
    assert.equal(g.rests('reader'), true);
    assert.equal(await retryStopped({ guard: g, trials: { reader: crash } }), null);
    assert.equal(runs, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
