// A reader that is off says why: the guard names the cause, the start trial raises an alarm for a silent off, and the window-times answer carries it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { trialGuard } from '../src/trial.mjs';
import { readerTrialAtStart } from '../src/trial-reader.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-why-'));
  let t = 1_000_000;
  const guard = trialGuard({ file: join(dir, 'trial.json'), root: dir, now: () => t });
  return { dir, guard, tick: n => { t += n; }, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test('the guard names each cause of an off reader', () => {
  const { guard, tick, done } = mk();
  try {
    guard.register();
    assert.match(guard.whyOff('reader'), /no trial has run/);
    guard.record('reader', { checks: 0, mismatches: 0, stopped: 'over the memory limit' });
    assert.match(guard.whyOff('reader'), /last trial failed.*stopped: over the memory limit.*rests/);
    tick(10);
    guard.record('reader', { checks: 10, mismatches: 0 });
    guard.turnOn('reader');
    assert.equal(guard.whyOff('reader'), null);
    tick(10);
    guard.differ('reader', 'held 1 full 2');
    assert.match(guard.whyOff('reader'), /difference from a full read.*held 1 full 2/);
    const s = guard.summary('reader');
    assert.equal(s.on, false);
    assert.equal(s.record.result, 'passed');
    assert.equal(s.switchOffs.at(-1).why, 'held 1 full 2');
    guard.override('reader', 'off');
    assert.match(guard.whyOff('reader'), /owner turned it off/);
  } finally { done(); }
});

test('a start whose trial leaves the reader off raises an alarm with the reason, and a reader that is on clears it', async () => {
  const { guard, tick, done } = mk();
  const raised = [], cleared = [];
  try {
    guard.differ('reader');
    tick(1);
    const r = await readerTrialAtStart({ guard, alarm: a => raised.push(a), clearAlarm: k => cleared.push(k), run: async () => { throw new Error('no room on the disk'); } });
    assert.equal(r, 'old');
    assert.equal(raised.length, 1);
    assert.equal(raised[0].key, 'trial:reader:off');
    assert.match(raised[0].text, /no room on the disk/);
    tick(2 * 24 * 3600_000); // the failed record rests a day
    const ok = await readerTrialAtStart({ guard, alarm: a => raised.push(a), clearAlarm: k => cleared.push(k), run: async ({ guard: g }) => { g.record('reader', { checks: 10, mismatches: 0 }); g.turnOn('reader'); } });
    assert.equal(ok, 'new');
    assert.deepEqual(cleared, ['trial:reader:off']);
  } finally { done(); }
});

test('GET /api/window-times carries the reader state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-why-api-'));
  const db = open(join(dir, 'board.db'));
  const api = createApi(db, { token: 't', windowTimes: join(dir, 'wt.jsonl'), readerState: () => ({ on: false, why: 'no trial has run yet, so there is no record' }) });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  try {
    const body = await new Promise((ok, no) => { const q = request({ port: api.address().port, host: '127.0.0.1', path: '/api/window-times', headers: { authorization: 'Bearer t' } }, res => { let s = ''; res.on('data', c => { s += c; }); res.on('end', () => ok(JSON.parse(s))); }); q.on('error', no); q.end(); });
    assert.equal(body.reader.on, false);
    assert.match(body.reader.why, /no trial has run/);
  } finally { await new Promise(ok => api.close(ok)); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
