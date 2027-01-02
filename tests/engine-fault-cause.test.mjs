// Every fault code and throwing place, and any code the list does not hold, is sent with a cause that is not unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { buildEvent } from '../src/telemetry.mjs';
import { createFaults, faultProps, THRESHOLDS } from '../src/faults.mjs';
import { bundleOf } from '../src/runner.mjs';

const opts = { installId: '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41', version: '0.3.0', os: '22.13.0' };
const codes = [...Object.keys(JSON.parse(readFileSync(new URL('../src/fault-codes.json', import.meta.url), 'utf8')).codes), 'not-in-the-list', 'unknown'];
const places = [{}, { file: 'src/end-checks.mjs', line: 3, function: 'fatal' }, { file: 'src/runner.mjs', line: 9, function: 'askBlocked' }, { file: 'adapters/agent/remote.mjs', line: 5 }];

function stuckBoard(record) {
  const db = open(':memory:');
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'github.push' }] };
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/make:1', body: record });
  db.setStep('S-1#1', 'build/make', 'running');
  return db;
}

test('a report sent for any cause word, code or place never carries unknown, and the sender refuses it', async () => {
  for (const kind of Object.keys(THRESHOLDS).filter(k => k !== 'about')) for (const cause of [...codes, undefined]) for (const place of places) {
    const props = faultProps(kind, place, { cause });
    assert.ok(props.cause && props.cause !== 'unknown', `${kind} ${cause} ${place.file}`);
    assert.doesNotThrow(() => buildEvent('engine_fault', props, opts));
  }
  assert.throws(() => buildEvent('engine_fault', { kind: 'stuck', cause: 'unknown', origin: 'none' }, opts), /unknown/);
});

test('a stuck run whose record holds any code, at any place, is sent with a cause that is not unknown', async () => {
  for (const code of codes) for (const place of places) {
    const sent = [];
    const faults = createFaults({ send: async (n, p) => { sent.push(p); return { sent: 1 }; }, now: () => 10 ** 13 });
    const db = stuckBoard({ code, thrown: !!place.file, ...(place.file ? { place } : {}) });
    db.db?.prepare?.('update runs set started = 0, act_at = 0 where id = ?').run('S-1#1');
    await faults.watch(db, {});
    assert.ok(sent.length, 'a stuck report was sent');
    for (const p of sent) assert.ok(p.cause !== 'unknown' && p.cause, `${code} ${place.file}: ${p.cause}`);
  }
});
