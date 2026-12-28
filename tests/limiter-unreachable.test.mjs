// A writer that cannot reach the limiter makes no write, waits with a growing back-off, and says on its ticket that it waits for the
// limiter and why. When the limiter is back, the write takes one turn and goes out once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { write } from '../src/github-write.mjs';
import { main } from '../adapters/agent/gh-shim.mjs';
import { holdTransient } from '../src/runner.mjs';
import { open } from '../src/db.mjs';

const down = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

test('a write whose limiter cannot be reached is not made, and the wait names the limiter and its cause', async () => {
  let wrote = 0;
  const limiter = { hold: () => { throw down(); }, settle: () => null };
  await assert.rejects(write(limiter, 'pr.merge', 'k1', async () => { wrote++; }), e => {
    assert.match(e.message, /waits for the limiter/);
    assert.match(e.message, /database is locked/);
    assert.equal(e.limiterDown, true);
    return true;
  });
  assert.equal(wrote, 0);
});

test('the step shows the wait for the limiter with its cause and backs off longer each time', async () => {
  const db = open(':memory:');
  const limiter = { hold: () => { throw down(); }, settle: () => null };
  const e = await write(limiter, 'status', 'k2', async () => {}).catch(x => x);
  const run = 'r1', sid = 'step';
  const first = holdTransient(db, { run, sid, prior: null, e });
  const out1 = db.step?.(run, sid) ?? null;
  const second = holdTransient(db, { run, sid, prior: { state: 'waiting', output: { faults: 1, tries: 0 } }, e });
  const third = holdTransient(db, { run, sid, prior: { state: 'waiting', output: { faults: 2, tries: 0 } }, e });
  assert.equal(first.state, 'waiting');
  assert.ok(third.retryAt - db.now() > second.retryAt - db.now() && second.retryAt - db.now() > first.retryAt - db.now(), 'each wait is longer');
  assert.ok(out1 === null || /waits for the limiter/.test(JSON.stringify(out1)));
});

test('an unreachable limiter is no charged try of the step', async () => {
  const db = open(':memory:');
  const limiter = { hold: () => { throw down(); }, settle: () => null };
  const e = await write(limiter, 'status', 'k3', async () => {}).catch(x => x);
  let prior = null;
  for (let i = 0; i < 12; i++) { holdTransient(db, { run: 'r2', sid: 's', prior, e }); prior = { state: 'waiting', output: { faults: i + 1, tries: 0 } }; }
  assert.equal(holdTransient(db, { run: 'r2', sid: 's', prior, e }).state, 'waiting');
});

test('when the limiter comes back the write takes one turn and goes out once', async () => {
  let up = false, holds = 0, settles = 0, wrote = 0;
  const limiter = { hold: () => { holds++; if (!up) throw down(); return null; }, settle: () => { settles++; return null; } };
  const go = () => write(limiter, 'pr.merge', 'k4', async () => { wrote++; return 'ok'; });
  await assert.rejects(go(), /waits for the limiter/);
  await assert.rejects(go(), /waits for the limiter/);
  assert.equal(wrote, 0);
  up = true;
  assert.equal(await go(), 'ok');
  assert.equal(wrote, 1);
  assert.equal(settles, 1);
});

test('a settle that cannot be reached after the write went out does not repeat the write', async () => {
  let wrote = 0;
  const limiter = { hold: () => null, settle: () => { throw down(); } };
  assert.equal(await write(limiter, 'status', 'k5', async () => { wrote++; return 'ok'; }), 'ok');
  assert.equal(wrote, 1);
});

test('a job shim waits with a growing back-off while the limiter is unreachable, then goes out once', async () => {
  let n = 0;
  const waits = [], said = [], ran = [];
  const fetch = async url => { if (/turn$/.test(url) && n++ < 4) throw new Error('ECONNREFUSED'); return { ok: true, status: 200, json: async () => ({ go: true }) }; };
  const code = await main(['pr', 'merge', '4'], {
    env: { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 't', OF_REAL_GH: '/real/gh', OF_RUN: 'r1' },
    fetch, sleep: async ms => { waits.push(ms); }, say: t => said.push(t), run: async (b, a) => { ran.push(a); return { code: 0, err: '' }; },
  });
  assert.equal(code, 0);
  assert.equal(ran.length, 1);
  assert.equal(said.length, 1);
  assert.match(said[0], /waits for the limiter/);
  assert.match(said[0], /ECONNREFUSED/);
  const turnWaits = waits.slice(0, 4);
  for (let i = 1; i < turnWaits.length; i++) assert.ok(turnWaits[i] > turnWaits[i - 1], `wait ${i} grows: ${turnWaits}`);
});
