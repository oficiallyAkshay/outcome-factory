// A live difference switches the reader off; it comes back by itself once a newer trial passes, with no restart, and never in a loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';
import { retryDiffered, DIFFER_REST_MS, TRIAL_GAP_MS } from '../src/front-watch.mjs';
import { ROUTES } from '../src/trial-reader.mjs';

test('the replay compares the settings and one ticket read', () => {
  for (const r of ['/api/config', '/api/tickets/TRIAL-A1', '/api/tickets', '/api/stats', '/api/questions']) assert.ok(ROUTES.includes(r), r);
});

test('a reader a difference switched off runs its trial again after the rest and comes back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-diff-')), file = join(dir, 'trial.json');
  let t = 10_000_000, runs = 0;
  try {
    const g = trialGuard({ file, root: dir, now: () => t });
    g.register(); g.record('reader', { checks: 6, mismatches: 0 }); g.turnOn('reader');
    t += TRIAL_GAP_MS; g.differ('reader', 'a difference on tickets/{id}');
    assert.equal(g.active('reader'), false);
    const good = async () => { runs++; return { checks: 6, mismatches: 0 }; };
    t += DIFFER_REST_MS - 1000;
    assert.equal(await retryDiffered({ guard: g, trials: { reader: good }, now: () => t }), null, 'too soon after the difference');
    t += 2000;
    assert.equal(await retryDiffered({ guard: g, trials: { reader: good }, now: () => t }), 'reader');
    assert.equal(g.active('reader'), true);
    assert.equal(runs, 1);
    assert.equal(await retryDiffered({ guard: g, trials: { reader: good }, now: () => t }), null, 'on: nothing to retry');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a difference that repeats never starts a trial within the gap of the last record, and an owner off stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-diff2-')), file = join(dir, 'trial.json');
  let t = 10_000_000, runs = 0;
  try {
    const g = trialGuard({ file, root: dir, now: () => t });
    g.register(); g.record('reader', { checks: 6, mismatches: 0 }); g.turnOn('reader');
    t += 1000; g.differ('reader', 'again');
    t += DIFFER_REST_MS + 1000; // the record is younger than the gap
    const good = async () => { runs++; return { checks: 6, mismatches: 0 }; };
    assert.equal(await retryDiffered({ guard: g, trials: { reader: good }, now: () => t }), null);
    assert.equal(runs, 0);
    t += TRIAL_GAP_MS; g.override('reader', 'off');
    assert.equal(await retryDiffered({ guard: g, trials: { reader: good }, now: () => t }), null);
    assert.equal(runs, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
