// A fault event holds only listed fields, and no message, path or name: the allowlist refuses the rest. A class is sent once an hour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWLIST, buildEvent } from '../src/telemetry.mjs';
import { createFaults, faultProps } from '../src/faults.mjs';

const opts = { installId: '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41', version: '0.3.0', os: '22.13.0', isTest: true };
const ok = { kind: 'stuck', file: 'src/git.mjs', line: 4, function: 'pushBranch', place: 'src/git.mjs:stuck', origin: 'ours', cause: 'stuck' };

test('a fault event with a field outside its list is refused', () => {
  assert.doesNotThrow(() => buildEvent('engine_fault', ok, opts));
  for (const extra of [{ message: 'boom' }, { path: 'src/git.mjs' }, { name: 'Pat Example' }, { stack: 'at x' }]) {
    assert.throws(() => buildEvent('engine_fault', { ...ok, ...extra }, opts), /not on the telemetry allowlist/);
  }
});

test('a fault event with a message, path or name in a listed field is refused', () => {
  for (const bad of [{ place: '/opt/app/src/git.mjs:stuck' }, { place: 'src/git.mjs:oops' }, { place: 'src/git.mjs' }, { place: 'secret plan:stuck' }, { function: 'Pat Example' }, { file: '/opt/app/x.mjs' }, { cause: 'a message here' }, { error_name: 'Pat' }]) {
    assert.throws(() => buildEvent('engine_fault', { ...ok, ...bad }, opts), /refused/);
  }
});

test('the code place of a report is file:kind and every field it holds is listed', () => {
  const p = faultProps('loop', { file: 'src/db.mjs', line: 9, function: 'setStep' }, { cause: 'retry' });
  assert.equal(p.place, 'src/db.mjs:loop');
  for (const k of Object.keys(p)) assert.ok(k in ALLOWLIST.events.engine_fault.fields, k);
});

test('the same class is sent once an hour, and again after it', async () => {
  let t = 1_000_000; const sent = [];
  const f = createFaults({ send: async (n, p) => { sent.push(p); }, now: () => t, home: '/nonexistent' });
  await f.report('slow', {}, { origin: 'none' });
  t += 59 * 60_000; assert.equal((await f.report('slow', {}, { origin: 'none' })).repeat, true);
  t += 2 * 60_000; await f.report('slow', {}, { origin: 'none' });
  assert.equal(sent.length, 2);
});

test('the daily event lists diag_schema and takes it as a number', () => {
  assert.equal(buildEvent('daily_usage', { diag_schema: 1 }, opts).properties.diag_schema, 1);
  assert.throws(() => buildEvent('daily_usage', { diag_schema: 'one' }, opts), /refused/);
});
