// A reader trial that hangs or is stopped for memory is cleared by itself and the reader is tried again: a hold-back that never ends, a
// process that never answers and memory that only waits to be collected no longer leave the reader off with one failed record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { trialGuard, STOPPED_REST_MS } from '../src/trial.mjs';
import { retryStopped } from '../src/front-watch.mjs';
import { replayInChild, runReaderTrial } from '../src/trial-reader.mjs';

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hung-'));
  let t = 1_000_000;
  const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t });
  return { dir, guard, tick: n => { t += n; }, now: () => t, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const hung = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.killed = false; c.kill = () => { c.killed = true; setImmediate(() => c.emit('close', null)); }; return c; };

test('a trial process that never answers is ended, recorded as stopped, and tried again after the short rest; the reader comes on', async () => {
  const { dir, guard, tick, now, done } = rig();
  try {
    guard.register();
    const child = hung();
    const run = () => runReaderTrial({ guard, dbFile: join(dir, 'work.db'), isolate: true, switchOn: false, now, replayChild: o => replayInChild({ ...o, maxMs: 20, spawn: () => child }) });
    await assert.rejects(run(), /ran over/);
    assert.equal(child.killed, true);
    const e = guard.entry('reader');
    assert.equal(e.record.result, 'failed');
    assert.match(e.record.stopped, /ran over/);
    assert.equal(guard.rests('reader'), true);
    assert.equal(existsSync(join(dir, 'work.db.reader-trial.lock')), false, 'the lock is free');
    tick(STOPPED_REST_MS + 1);
    const back = await retryStopped({ guard, trials: { reader: async () => ({ checks: 5000, mismatches: 0 }) } });
    assert.equal(back, 'reader');
    assert.equal(guard.active('reader'), true);
    assert.equal(guard.valid('reader'), true);
  } finally { done(); }
});

const quick = { lowPriority: false, timePass: false, wait: 3000 };
const boardIn = dir => { const f = join(dir, 'board.db'); writeFileSync(f, ''); return f; };

test('a hold-back that never ends is waited on for a bounded time, then the trial goes on and passes', async () => {
  const { dir, guard, done } = rig();
  try {
    const { record } = await runReaderTrial({ guard, dbFile: boardIn(dir), replay: 6, ...quick, rss: () => 1, holdPollMs: 1, holdMaxMs: 30, holdBack: () => true });
    assert.equal(record.result, 'passed');
    assert.ok(record.waitedForHoldBack >= 1 && record.waitedForHoldBack <= 40, `waited ${record.waitedForHoldBack}`);
  } finally { done(); }
});

test('memory that only waits to be collected is collected first, and only what is left counts against the limit', async () => {
  const { dir, guard, done } = rig();
  try {
    let held = 3_000_000_000, collected = 0;
    const { record } = await runReaderTrial({ guard, dbFile: boardIn(dir), replay: 6, ...quick, maxRss: 1024 ** 3, rss: () => held, gc: () => { collected++; held = 200 * 1024 ** 2; } });
    assert.equal(record.result, 'passed');
    assert.ok(collected >= 1);
    // memory that stays over the limit after the collection is still a stop
    held = 3_000_000_000;
    await assert.rejects(runReaderTrial({ guard, dbFile: boardIn(dir), replay: 50, ...quick, maxRss: 1024 ** 3, rss: () => held, gc: () => {} }), /over the limit/);
  } finally { done(); }
});
