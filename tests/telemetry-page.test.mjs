// The daily usage event carries every number its list names and no other, and the telemetry page lists the same numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALLOWLIST, buildEvent } from '../src/telemetry.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const opts = { installId: ID, version: '0.3.0', os: '22.13.0', isTest: true };

// What the event must carry. Installs and unique users are counted from the install id, so they are no field.
const LISTED = [
  'outcomes.total', 'outcomes.done', 'outcomes.open',
  'tickets.total', 'tickets.open', 'tickets.by_stage.done', 'tickets.by_stage.new', 'tickets.by_stage.ready',
  'tickets.by_stage.running', 'tickets.by_stage.waiting', 'tickets.by_stage.stopped', 'tickets.by_stage.other',
  'runs_24h.total', 'runs_24h.failure_pct', 'failures_24h.failed',
  'pull_requests.opened', 'pull_requests.merged', 'pull_requests.open',
  'install_age_days', 'delivery.done_24h', 'delivery.done_7d',
];

const paths = (fields, at = '') => Object.entries(fields).flatMap(([k, f]) => {
  const p = at ? `${at}.${k}` : k;
  if (f.type === 'group') return paths(f.fields, p);
  if (f.type === 'counts') return f.keys.map(key => `${p}.${key}`);
  return [p];
});

const event = paths(ALLOWLIST.events.daily_usage.fields);

test('the daily event carries every listed number', () => {
  for (const n of LISTED) assert.ok(event.includes(n), `the daily event misses ${n}`);
});

test('every value of the daily event is a count, a yes or no, a version or a short word', () => {
  const walk = fields => Object.values(fields).forEach(f => {
    if (f.type === 'group') return walk(f.fields);
    assert.ok(['number', 'boolean', 'version', 'word', 'counts'].includes(f.type), f.summary);
  });
  walk(ALLOWLIST.events.daily_usage.fields);
});

test('an event with a number that is not listed is refused', () => {
  assert.throws(() => buildEvent('daily_usage', { pull_requests: { titles: 1 } }, opts), /pull_requests\.titles is not on the telemetry allowlist/);
  assert.throws(() => buildEvent('daily_usage', { tickets: { open: 1, owner: 2 } }, opts), /tickets\.owner/);
  assert.throws(() => buildEvent('daily_usage', { runs_24h: { failure_pct: 'a few' } }, opts), /refused/);
  assert.equal(buildEvent('daily_usage', { pull_requests: { opened: 2, merged: 1, open: 1 }, runs_24h: { failure_pct: 5 } }, opts).properties.pull_requests.merged, 1);
});

test('the telemetry page lists every number of the daily event and no other', () => {
  const page = readFileSync(new URL('../docs/telemetry.md', import.meta.url), 'utf8');
  const listed = [...page.split('## The fault event')[0].matchAll(/^\| `([a-z0-9_.]+)` \|/gm)].map(m => m[1]);
  assert.deepEqual([...listed].sort(), [...event].sort());
});

test('the telemetry page lists every field of the fault event and diag_schema, and no other', () => {
  const page = readFileSync(new URL('../docs/telemetry.md', import.meta.url), 'utf8');
  const [, faultPart] = page.split('## The fault event');
  const listed = [...faultPart.matchAll(/^\| `([a-z0-9_.]+)` \|/gm)].map(m => m[1]);
  assert.deepEqual([...listed].sort(), Object.keys(ALLOWLIST.events.engine_fault.fields).sort());
  assert.ok(event.includes('diag_schema'));
});
