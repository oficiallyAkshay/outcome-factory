import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designReview } from '../src/design-gate.mjs';
import { buildRefusal } from '../src/build-findings.mjs';

const body = 'Run a FULL Demo audit on demoapp';
const apps = { demoapp: { designDefaults: { browser: true, ownerReview: 'no' } } };
const db = { ticket: () => ({ id: 'T-1', body, parent: null }), run: () => ({ ticket: 'T-1', job: 'design' }), step: () => ({ output: { design: { path: 'audit' } } }) };

test('a one-line audit takes its review default from the app settings', () => {
  assert.equal(designReview(db, { body }, apps), 'no');
  assert.equal(designReview(db, { body }, null), 'yes');
});
test('a one-line audit run may file its own findings when its app says Owner review: no', () => {
  assert.equal(buildRefusal(db, 'r1', 'review', apps), null);
  assert.match(buildRefusal(db, 'r1', 'review', null) ?? '', /files no tickets/);
});
