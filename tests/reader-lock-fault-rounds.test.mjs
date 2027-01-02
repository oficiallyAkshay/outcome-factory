// 50 rounds of faults on the reader's trial entry (restart, update, kill, hang, lock): each round leaves the reader on again within 5 minutes, never set to an off override.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialGuard } from '../src/trial.mjs';
import { retryLocked } from '../src/front-watch.mjs';

const KINDS = ['restart', 'update', 'kill', 'hang', 'lock'];

test('50 rounds of restart, update, kill, hang and lock end with the reader on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rounds-')), file = join(dir, 'trial.json');
  let t = 5_000_000;
  const open = () => trialGuard({ file, root: dir, now: () => t });
  const good = async () => ({ checks: 6, mismatches: 0 });
  const table = Object.fromEntries(KINDS.map(k => [k, { rounds: 0, on: 0, slowest: 0 }]));
  try {
    let g = open(); g.register(); g.record('reader', await good()); g.turnOn('reader');
    for (let i = 0; i < 50; i++) {
      const kind = KINDS[i % KINDS.length];
      const bad = { restart: null, update: null, kill: 'garbled', hang: new Error('trial timed out'), lock: new Error('SQLITE_BUSY: database is locked') }[kind];
      if (kind === 'kill') writeFileSync(`${file}.1.tmp`, '{"reader":'); // a write cut off: the half file is never the entry
      if (kind === 'restart' || kind === 'update') g = open();
      g.turnOff('reader'); // the fault left the reader off
      const quick = bad instanceof Error ? async () => { throw bad; } : good;
      const start = t; let back = null;
      for (let step = 0; step < 5 && back === null; step++) {
        await g.revive('reader', step === 0 ? quick : good); // the fault hits the first attempt, then the timer's retry runs
        if (g.active('reader')) back = t - start;
        else { t += 60_000; await retryLocked({ guard: g, trials: { reader: good } }); if (g.active('reader')) back = t - start; }
      }
      assert.notEqual(back, null, `${kind} round ${i}: the reader stayed off`);
      assert.ok(back <= 5 * 60_000, `${kind} round ${i}: back after ${back} ms`);
      assert.equal(g.entry('reader').override, null);
      const row = table[kind]; row.rounds++; row.on++; row.slowest = Math.max(row.slowest, back / 1000);
      t += 10_000;
    }
    assert.equal(open().active('reader'), true);
    console.log('| fault | rounds | reader on after | slowest return (s) |\n|---|---|---|---|\n' + KINDS.map(k => `| ${k} | ${table[k].rounds} | ${table[k].on} | ${table[k].slowest} |`).join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
