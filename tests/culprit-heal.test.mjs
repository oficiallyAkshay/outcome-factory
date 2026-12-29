// scripts/culprit-heal.mjs: a failed culprit run runs again once; a failed gate run with no culprit run gets one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { healPlan, MAX_DISPATCH } from '../scripts/culprit-heal.mjs';

const NOW = Date.parse('2026-12-27T12:00:00Z'), H = 3_600_000, at = (ms) => new Date(NOW - ms).toISOString();
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const g = (sha, ago = 5 * H) => ({ id: 100, head_sha: sha, created_at: at(ago) });
const c = (sha, over = {}) => ({ id: 1, display_title: `culprit of ${sha}`, status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: at(4 * H), ...over });
const plan = (gate, culprit) => healPlan({ gate, culprit, now: NOW });

test('a failed culprit run is run again once; a failure that stays is listed to be logged, not run again', () => {
  assert.deepEqual(plan([g(A)], [c(A)]), { dispatch: [], rerun: [{ id: 1, sha: A }], failed: [] });
  assert.deepEqual(plan([g(A)], [c(A, { run_attempt: 2 })]), { dispatch: [], rerun: [], failed: [{ id: 1, sha: A }] });
});

test('a failed gate run with no culprit run gets one started', () => {
  assert.deepEqual(plan([g(A)], []).dispatch, [{ sha: A, run_id: 100 }]);
  assert.equal(plan(Array.from({ length: 40 }, (_, i) => g(String(i).padStart(40, 'f'))), []).dispatch.length, MAX_DISPATCH);
});

test('an answered, a running, a too recent and a too old failure start nothing', () => {
  assert.deepEqual(plan([g(A)], [c(A, { conclusion: 'success' })]), { dispatch: [], rerun: [], failed: [] });
  assert.deepEqual(plan([g(A)], [c(A, { status: 'in_progress', conclusion: null })]), { dispatch: [], rerun: [], failed: [] });
  assert.deepEqual(plan([g(A, 1 * H), g(B, 8 * 24 * H)], []), { dispatch: [], rerun: [], failed: [] });
});

test('the workflow starts by hand with a sha and a run, and the heal workflow runs the script', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  const culprit = readFileSync(fileURLToPath(new URL('culprit.yml', dir)), 'utf8');
  assert.match(culprit, /workflow_dispatch:/);
  assert.match(culprit, /inputs\.sha/);
  assert.match(readFileSync(fileURLToPath(new URL('culprit-heal.yml', dir)), 'utf8'), /node scripts\/culprit-heal\.mjs/);
});

test('a crashed culprit run is run again, a never started one is dispatched, and each failure ends with an answer to wait for', () => {
  const now = Date.parse('2026-12-23T12:00:00Z'), at = (h) => new Date(now - h * 3_600_000).toISOString();
  const gate = [{ id: 1, head_sha: 'a'.repeat(40), created_at: at(5) }, { id: 2, head_sha: 'b'.repeat(40), created_at: at(6) }];
  const culprit = [{ id: 10, display_title: `culprit of ${'a'.repeat(40)}`, status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: at(4) }];
  const plan = healPlan({ gate, culprit, now });
  assert.deepEqual(plan.rerun, [{ id: 10, sha: 'a'.repeat(40) }]);
  assert.deepEqual(plan.dispatch, [{ sha: 'b'.repeat(40), run_id: 2 }]);
});
