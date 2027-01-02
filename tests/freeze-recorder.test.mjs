// A block of the main thread of 2 seconds is stored with its stack and its true length, the job that was running, and the minute of the hour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFreezeRecorder, readFreezes, byMinute } from '../src/freeze-recorder.mjs';
import { trackJob } from '../src/freeze-jobs.mjs';

function spinForTwoSeconds() { const end = Date.now() + 2000; while (Date.now() < end) { /* a forced block */ } }
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a forced 2-second block is stored with its stack, its true length and the running job', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-'));
  const file = join(dir, 'freeze-log.jsonl');
  const got = [];
  const rec = startFreezeRecorder({ file, onFreeze: r => got.push(r) });
  try {
    await sleep(300);
    await trackJob('hourly-look', async () => { spinForTwoSeconds(); });
    await sleep(600);
    const list = readFreezes(file);
    assert.equal(list.length, 1, 'one block');
    const [r] = list;
    assert.ok(r.length >= 1800 && r.length < 3500, `true length ${r.length}`);
    assert.ok(r.stack?.some(f => f.startsWith('spinForTwoSeconds')), `the stack names the spinning function: ${JSON.stringify(r.stack?.slice(0, 3))}`);
    assert.deepEqual(r.jobs, ['hourly-look']);
    assert.equal(r.minute, new Date(r.start).getMinutes());
    assert.equal(got.length, 1);
    const groups = byMinute(list);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].count, 1);
    assert.equal(groups[0].jobs['hourly-look'], 1);
  } finally { await rec.stop(); rmSync(dir, { recursive: true, force: true }); }
});
