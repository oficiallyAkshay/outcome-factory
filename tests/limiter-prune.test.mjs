import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { snapshotPass } from '../src/engine-alarm.mjs';

const day = 24 * 3600_000;

test('the hourly pass drops limiter rows older than 30 days and keeps newer ones', async () => {
  let t = Date.UTC(2026, 0, 1);
  const db = open(':memory:', { now: () => t });
  db.snapshot = async () => {};
  db.limitLog('svc', 'write', 'turn'); db.limitFault('svc', 'write', 'r-old', 'boom'); db.limitAsk('svc', 'write', 'r-old', t);
  t += 30 * day + day;
  db.limitLog('svc', 'write', 'pass'); db.limitFault('svc', 'write', 'r-new', 'boom'); db.limitAsk('svc', 'write', 'r-new', t - day);
  await snapshotPass(db);
  assert.deepEqual(db.limitLogs().map(x => x.event), ['pass']);
  assert.deepEqual(db.limitFaults().map(x => x.run), ['r-new']);
  assert.deepEqual(db.limitAsks('svc', 'write').map(x => x.run), ['r-new']);
});

test('limitLogs and limitFaults filter by service, kind and event in the query', () => {
  const db = open(':memory:');
  db.limitLog('a', 'k1', 'turn'); db.limitLog('a', 'k2', 'pass'); db.limitLog('b', 'k1', 'turn');
  assert.deepEqual(db.limitLogs({ service: 'a' }).map(x => `${x.kind}:${x.event}`), ['k1:turn', 'k2:pass']);
  assert.deepEqual(db.limitLogs({ kind: 'k1', event: 'turn' }).map(x => x.service), ['a', 'b']);
  assert.equal(db.limitLogs({ service: 'a', event: 'refusal' }).length, 0);
  db.limitFault('a', 'k1', 'r1', 'x'); db.limitFault('b', 'k1', 'r2', 'x'); db.limitFault('a', 'k2', 'r3', 'x');
  assert.deepEqual(db.limitFaults({ service: 'a' }).map(x => x.run), ['r1', 'r3']);
  assert.deepEqual(db.limitFaults({ kind: 'k1' }).map(x => x.run), ['r1', 'r2']);
});
