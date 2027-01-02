// Every kind of app_fault has a row in APP_FAULT_CAUSE, and its cause is on the app_fault cause list and is not unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWLIST, APP_FAULT_CAUSE } from '../src/telemetry.mjs';

const fields = ALLOWLIST.events.app_fault.fields;

test('each kind of app_fault has a listed cause row', () => {
  for (const k of fields.kind.values) {
    assert.ok(APP_FAULT_CAUSE[k], `kind ${k} has no row in APP_FAULT_CAUSE`);
    assert.notEqual(APP_FAULT_CAUSE[k], 'unknown');
    assert.ok(fields.cause.values.includes(APP_FAULT_CAUSE[k]), `the cause of ${k} is not on the app_fault list`);
  }
});

test('the table holds no row for a kind that is not listed', () => {
  assert.deepEqual(Object.keys(APP_FAULT_CAUSE).sort(), [...fields.kind.values].sort());
});
