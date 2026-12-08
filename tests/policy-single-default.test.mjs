import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_POLICY, DEFAULT_LIMITS, resolvePolicy } from '../src/policy.mjs';
import * as runner from '../src/runner.mjs';
import * as outcomes from '../src/outcomes.mjs';

const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

test('policy defaults live once: DEFAULT_POLICY is the resolved DEFAULT_LIMITS', () => {
  assert.deepEqual({ ...DEFAULT_POLICY }, { ...resolvePolicy(DEFAULT_LIMITS) });
  assert.equal(runner.TRANSIENT_TRIES, DEFAULT_POLICY.transientTries);
  assert.equal(outcomes.REVIEW_ROUNDS, DEFAULT_POLICY.reviewRounds);
});

test('policy defaults live once: the runner, controller, outcomes and job process keep no default literal of their own', () => {
  for (const f of ['runner.mjs', 'controller.mjs', 'outcomes.mjs', 'job-process.mjs']) {
    const s = src(f);
    for (const name of ['CLAIM_TTL', 'OUTPUT_CAP', 'RESUMES', 'RECHECK'])
      assert.doesNotMatch(s, new RegExp(`\\b${name}\\b`), `${f} still names ${name}`);
    assert.doesNotMatch(s, /(TRANSIENT_TRIES|REVIEW_ROUNDS)\s*=\s*\d/, `${f} holds a literal default`);
  }
});

test('a job process started with no --ttl takes the claim length from the engine policy', () => {
  assert.doesNotMatch(src('job-process.mjs'), /o\.ttl\s*\?\?/);
});
