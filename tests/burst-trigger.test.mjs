// A burst (adapters.agent.burst, src/burst.mjs): five runs in a row that end done on the other machine open one burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { burstOf, burstTick, openBurst, closeBurst, FAR } from '../src/burst.mjs';

function rig(settings = {}) {
  let t = 1e12, n = 0;
  const db = open(':memory:', { now: () => t });
  const burst = burstOf(settings, t);
  // One run that ends: far (it took a remote cell), its end state and its job.
  const end = ({ far = true, state = 'done', job = 'build' } = {}) => {
    const id = `T-${++n}`, run = `${id}#1`;
    db.upsertTicket({ id, source: 'test', job, repo: 'priv' });
    assert.ok(db.startRun({ id: run, ticket: id, job, lane: 'x', owner: 'me' }));
    if (far) db.kv(`${FAR}${run}`, 1);
    t += 1000;
    assert.ok(db.moveRun(run, ['running'], state));
    t += 1000;
    return burstTick(db, burst);
  };
  // The burst-opened events raised so far, found by key from each burst row (eventsOf lists only the events a proof waits for).
  const opened = () => db.kvKeys('burst:row:').map(k => db.event(`engine:burst-opened:${k.slice('burst:row:'.length)}`)).filter(Boolean);
  return { db, burst, end, opened, at: v => { t = v; }, now: () => t };
}

test('five done remote runs in a row open one burst', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) assert.equal(r.end(), null, `${i + 1} done runs open nothing`);
  const b = r.end();
  assert.deepEqual({ state: b.state, cells: b.cells, running: b.running }, { state: 'starting', cells: 8, running: 0 });
  assert.equal(typeof b.openedAt, 'number');
  assert.equal(r.opened().length, 1, 'the event burst-opened is raised once');
  assert.equal(r.opened()[0].payload.cells, 8);
});

test('a failed run between resets the count', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ state: 'failed' }), null);
  for (let i = 0; i < 4; i++) assert.equal(r.end(), null, 'the count started again from 0');
  assert.equal(r.end({ state: 'cancelled' }), null, 'a stopped run resets it too');
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end().state, 'starting');
});

test('a local run and a side job do not count', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ far: false }), null, 'a local run resets the count');
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ job: 'filing' }), null, 'a side job resets the count');
  for (let i = 0; i < 4; i++) r.end();
  // A run still working counts for nothing.
  r.db.upsertTicket({ id: 'W-1', source: 'test', job: 'build', repo: 'priv' });
  assert.ok(r.db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build', lane: 'x', owner: 'me' }));
  r.db.kv(`${FAR}W-1#1`, 1);
  assert.equal(burstTick(r.db, r.burst), null);
  assert.equal(r.end().state, 'starting');
});

test('a second five while a burst is open opens no second burst', () => {
  const r = rig({ after: 2 });
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  r.end();
  const first = r.end();
  for (let i = 0; i < 6; i++) assert.equal(r.end().id, first.id);
  assert.equal(r.opened().length, 1);
});

test('a burst closes at endsAt and the count restarts at 0', () => {
  const r = rig({ after: 2, endsAt: new Date(1e12 + 3_600_000).toISOString() });
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  r.end(); r.end();
  assert.ok(openBurst(r.db));
  r.at(1e12 + 3_600_000);
  assert.equal(burstTick(r.db, r.burst), null, 'at endsAt the burst closes');
  assert.equal(r.db.kv('burst:count'), '0');
  assert.equal(r.db.kvKeys('burst:row:').filter(k => r.db.event(`engine:burst-closed:${k.slice('burst:row:'.length)}`)).length, 1);
  // The cell provider's close works the same way.
  const s = rig({ after: 1 });
  s.db.kv('burst:at', `${s.now() - 1}:0`);
  s.end();
  assert.ok(closeBurst(s.db, 'cells gone'));
  assert.equal(openBurst(s.db), null);
  assert.equal(s.end().state, 'starting', 'after a close the count starts again and a new burst may open');
  assert.equal(s.opened().length, 2);
});
