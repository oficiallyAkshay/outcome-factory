// A reader trial the memory limit stopped rests 30 minutes, not a day, then runs again by itself and switches the reader on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard, STOPPED_REST_MS } from '../src/trial.mjs';
import { retryStopped } from '../src/front-watch.mjs';

test('a memory-stopped trial is tried again after its rest and the reader comes on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-stop-')), file = join(dir, 'trial.json');
  let t = 10_000_000, runs = 0;
  try {
    const g = trialGuard({ file, root: dir, now: () => t });
    g.register();
    g.record('reader', { checks: 0, mismatches: 0, stopped: 'the reader trial stopped: it holds 5 bytes of memory, over the limit of 4' });
    assert.equal(g.rests('reader'), true);
    const good = async () => { runs++; return { checks: 6, mismatches: 0 }; };
    t += STOPPED_REST_MS - 1000;
    assert.equal(await retryStopped({ guard: g, trials: { reader: good } }), null, 'still resting');
    t += 2000;
    assert.equal(await retryStopped({ guard: g, trials: { reader: good } }), 'reader');
    assert.equal(g.active('reader'), true);
    assert.equal(runs, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed record that no memory stop caused keeps its day, and an owner off stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-stop2-')), file = join(dir, 'trial.json');
  let t = 10_000_000;
  try {
    const g = trialGuard({ file, root: dir, now: () => t });
    g.register(); g.record('reader', { checks: 6, mismatches: 2 });
    t += STOPPED_REST_MS + 1000;
    assert.equal(g.rests('reader'), true);
    assert.equal(await retryStopped({ guard: g, trials: { reader: async () => assert.fail('no run') } }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
