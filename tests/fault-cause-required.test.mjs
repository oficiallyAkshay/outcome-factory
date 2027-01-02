// A fault report with no cause is refused at the sender: one report of each kind is sent and none lacks a cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEvent } from '../src/telemetry.mjs';
import { createFaults } from '../src/faults.mjs';

const opts = { installId: '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41', version: '0.3.0', os: '22.13.0' };

test('engine_fault and app_fault without a cause are refused; fault is not listed', () => {
  assert.throws(() => buildEvent('engine_fault', { kind: 'slow', origin: 'none' }, opts), /cause is required/);
  assert.throws(() => buildEvent('app_fault', { kind: 'crash' }, opts), /cause is required/);
  assert.throws(() => buildEvent('fault', { kind: 'crash' }, opts), /not on the telemetry allowlist/);
});

test('one report of each kind is sent with a cause: 0 lack one', async () => {
  const sent = [];
  const faults = createFaults({ send: async (name, props) => { sent.push([name, props]); return { sent: 1 }; } });
  await faults.uncaught(new Error('x'));
  await faults.slow(10 ** 9);
  await faults.report('crash', {}, {});
  const engine = sent.map(([, p]) => p);
  const app = [buildEvent('app_fault', { kind: 'crash', cause: 'unknown' }, opts).properties];
  const lacking = [...engine, ...app].filter(p => !p.cause).length;
  console.log(`reports without a cause: ${lacking}`);
  assert.equal(lacking, 0);
  assert.ok(engine.length >= 3);
});
