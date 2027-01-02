// Every kind of engine_fault gets a cause from one table keyed by kind (FAULT_CAUSE); a kind with no row fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWLIST, FAULT_CAUSE, buildEvent } from '../src/telemetry.mjs';
import { faultProps } from '../src/faults.mjs';

const KINDS = ALLOWLIST.events.engine_fault.fields.kind.values;
const CAUSES = ALLOWLIST.events.engine_fault.fields.cause.values;

test('the table has a listed row for each kind of the engine_fault entry', () => {
  for (const k of KINDS) {
    assert.ok(FAULT_CAUSE[k], `kind ${k} has no row in FAULT_CAUSE`);
    assert.ok(CAUSES.includes(FAULT_CAUSE[k]), `the cause of ${k} is not on the allowlist`);
  }
});

test('one report for each kind carries a cause that is not empty or unknown', () => {
  for (const k of KINDS) {
    const props = faultProps(k, {}, { origin: 'none' });
    assert.ok(props.cause && props.cause !== 'unknown', `kind ${k} has cause ${props.cause}`);
    const ev = buildEvent('engine_fault', props, { installId: '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41', version: '0.3.0', os: '22.13.0' });
    assert.equal(ev.properties.cause, props.cause);
  }
});

test('a cause the fault names itself wins over the table, and unknown does not', () => {
  assert.equal(faultProps('stuck', {}, { cause: 'agent-failed' }).cause, 'agent-failed');
  assert.equal(faultProps('crash', {}, { cause: 'unknown' }).cause, 'crash');
});
