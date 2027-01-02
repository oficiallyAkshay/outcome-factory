// Replays the run records of loops whose last fault was unknown: each loop record and report takes a code of src/fault-codes.json
// that is not unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createFaults, THRESHOLDS } from '../src/faults.mjs';
import { bundleOf } from '../src/runner.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const FILES = ['src/runner.mjs', 'src/end-checks.mjs', 'src/remote-door.mjs'];
const table = JSON.parse(readFileSync(new URL('../src/fault-codes.json', import.meta.url), 'utf8')).codes;

function replay(why, file) {
  const db = open(':memory:');
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'github.push' }] };
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/make:1', body: { code: 'unknown', thrown: true, place: { file, line: 10, function: 'step' }, error: 'an error no code lists' } });
  db.setStep('S-1#1', 'build/make', 'running');
  for (let i = 0; i < THRESHOLDS.loop.repeats; i++) db.startedStep('S-1#1', 'build/make', why);
  return db;
}

for (const why of ['redo', 'send-back', 'retry']) for (const file of FILES) {
  test(`a loop of ${why} whose last fault was unknown (${file}) ends on a listed code`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'of-replay-'));
    const consentFile = join(home, 'consent.json');
    writeFileSync(consentFile, JSON.stringify({ usage: true, install_id: ID }));
    const bodies = [];
    const fetch = async (u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
    const faults = createFaults({ home, sendOpts: { consentFile, key: 'phc_test', fetch, isTest: true }, appVersion: '1.4.0' });
    const db = replay(why, file);
    await faults.watch(db, {});
    const [p] = bodies.map(b => b.batch[0].properties);
    assert.equal(p.kind, 'loop');
    assert.notEqual(p.cause, 'unknown');
    assert.ok(table[p.cause], `${p.cause} is in the table`);
    const rec = db.keyed('fault:').filter(e => e.kind === 'fault').at(-1).body;
    assert.notEqual(rec.code, 'unknown');
    assert.ok(table[rec.code]);
  });
}
