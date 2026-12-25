// Runs that wait for one GitHub limit reset go on spread over ten minutes (src/spread.mjs, holdTransient in src/runner.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdTransient } from '../src/runner.mjs';
import { spreadAt, SPREAD_MS } from '../src/spread.mjs';

test('40 runs that wait for the same limit reset do not all start in the same minute', () => {
  const db = open(':memory:', { now: () => 1_000_000_000_000 });
  const reset = 1_000_000_000_000 + 600_000;
  const at = [];
  for (let i = 0; i < 40; i++) {
    const run = `OSS-${i}#1`;
    db.startRun({ id: run, ticket: `OSS-${i}`, job: 'build' });
    const e = Object.assign(new Error('GitHub API rate limit low'), { rateLimited: true, github: true, retryAt: reset });
    at.push(holdTransient(db, { run, sid: 'build/push', prior: null, e }).retryAt);
  }
  assert.ok(at.every(t => t >= reset && t < reset + SPREAD_MS));
  const minutes = new Set(at.map(t => Math.floor(t / 60_000)));
  assert.ok(minutes.size >= 6, `the 40 runs start in ${minutes.size} minutes`);
  assert.equal(spreadAt(reset, 'a'), spreadAt(reset, 'a'), 'a run keeps its own time at each look');
});

test('a retry time that is no GitHub limit is not moved', () => {
  const db = open(':memory:', { now: () => 1_000_000_000_000 });
  db.startRun({ id: 'x#1', ticket: 'x', job: 'build' });
  const at = 1_000_000_030_000;
  for (const [message, more] of [['the main is red', {}], ['the engine does not answer for GitHub: connection refused', { github: true }]]) {
    const e = Object.assign(new Error(message), { ...more, retryAt: at });
    assert.equal(holdTransient(db, { run: 'x#1', sid: 'build/merge', prior: null, e }).retryAt, at);
  }
  const limit = Object.assign(new Error('HTTP 403: API rate limit exceeded'), { github: true, retryAt: at });
  assert.equal(holdTransient(db, { run: 'x#1', sid: 'build/merge', prior: null, e: limit }).retryAt, spreadAt(at, 'x#1:build/merge'));
});
