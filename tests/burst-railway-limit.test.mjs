// Railway's rate limit (adapters/agent/railway.mjs): a 429 holds every Railway call until the time Railway names, or a growing wait
// when it names none, over a restart too; GET /api/cells says so; the stop of an old cell goes before the start of a new one; and one
// busy hour with 4 cells and one cell that is never confirmed gone stays under half of the Hobby plan's 1000 calls an hour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells, takeCell, cellView } from '../src/place.mjs';
import { WANT } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const MIN = 60_000;
// now: the test's clock, which a 429 holds the calls of one provider by (adapters/agent/railway.mjs railwayApi).
const provider = (s, now, log = () => {}) => railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, now, log });
async function started(w, p, n) {
  w.db.kv(WANT, n);
  await p.tick(w.db, w.burst);
  w.tick(30_000);
  await p.tick(w.db, w.burst);
  w.db.kv(WANT, 0);
}
function busy(db, id, ticket) {
  db.upsertTicket({ id: ticket, source: 'test', job: 'build', repo: 'priv' });
  assert.ok(db.startRun({ id, ticket, job: 'build', lane: 'x', owner: 'me' }));
  assert.ok(takeCell(db, id));
}

test('a 429 holds every Railway call until the time Railway names; then the old cell stops first and a new one starts', async () => {
  const s = await standIn();
  try {
    const lines = [], w = world({ idleMinutes: 5 }), p = provider(s, w.now, l => lines.push(l));
    await started(w, p, 1);
    s.stuck.add('svc-1'); // Railway answers the delete, but the instance stays
    w.tick(6 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(burstCells(w.db)[0].state, 'leaked', 'the old cell is not confirmed gone');
    s.limited = { after: 300 }; // from now Railway answers 429, Retry-After 300 seconds
    w.db.kv(WANT, 1);
    w.tick(2 * MIN);
    await p.tick(w.db, w.burst);
    const at = s.calls.length, until = w.now() + 300_000;
    assert.equal(s.calls.at(-1).op, 'cellStop', 'the first call after the wait is the stop of the old cell');
    // The hold: nothing goes out until it ends, on any tick, and a new provider (an engine restart) keeps it.
    for (let i = 0; i < 99; i++) { w.tick(2_900); await p.tick(w.db, w.burst); }
    await provider(s, w.now).tick(w.db, w.burst);
    await provider(s, w.now).stopNow(w.db, 'by hand').then(r => { assert.deepEqual(r.cells, [{ id: 'svc-1', gone: false }]); assert.match(r.held, /Railway limits/); });
    assert.equal(s.calls.length, at, 'no call goes out before the hold ends');
    const view = cellView(w.db, { remote: null, total: 2, burst: w.burst });
    assert.equal(view.burstHeldUntil, until);
    assert.match(view.burstHeldReason, /Railway limits the engine's calls/);
    assert.equal(lines.filter(l => /Railway limits/.test(l)).length, 1, `one log line for the hold:\n${lines.join('\n')}`);
    // The off switch closed the burst during the hold; start it again so the next ticket gets a cell.
    const { startBurst, burstTick } = await import('../src/burst.mjs');
    startBurst(w.db); burstTick(w.db, w.burst);
    s.limited = null;
    s.stuck.clear();
    w.tick(until - w.now());
    await p.tick(w.db, w.burst);
    const after = s.calls.slice(at).map(c => c.op);
    assert.ok(after.indexOf('cellStop') !== -1 && after.indexOf('cellStop') < after.indexOf('cellStart'), `the stop goes first: ${after.join(' ')}`);
    assert.ok(!burstCells(w.db).some(c => c.id === 'svc-1'), 'the old cell is confirmed gone');
    assert.deepEqual(burstCells(w.db).map(c => c.state), ['starting'], 'and a new one starts');
    assert.equal(cellView(w.db, { remote: null, total: 2, burst: w.burst }).burstHeldUntil, undefined, 'the hold is over');
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0);
  } finally { await s.close(); }
});

test('a 429 that names no time holds with a growing wait', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s, w.now);
    s.limited = {};
    w.db.kv(WANT, 1);
    const holds = [];
    for (let i = 0; i < 4; i++) {
      const at = s.calls.length;
      await p.tick(w.db, w.burst);
      assert.equal(s.calls.length, at + 1, 'one call, then the hold');
      const until = cellView(w.db, { remote: null, total: 2, burst: w.burst }).burstHeldUntil;
      holds.push((until - w.now()) / MIN);
      w.tick(until - w.now());
    }
    assert.deepEqual(holds, [1, 2, 4, 8]);
  } finally { await s.close(); }
});

test('one busy hour with 4 cells and one cell never confirmed gone stays under half of 1000 calls', async () => {
  const s = await standIn();
  try {
    const w = world({ cells: 4, maxCells: 5, idleMinutes: 20, maxDollarsPerHour: 100 }), p = provider(s, w.now);
    await started(w, p, 1);
    s.stuck.add('svc-1');
    w.tick(21 * MIN);
    await p.tick(w.db, w.burst); // svc-1 is idle, stops, and is never confirmed gone
    await started(w, p, 4);
    for (const [i, c] of burstCells(w.db).filter(c => c.state === 'up').entries()) busy(w.db, `B${i}#1`, `B${i}`);
    assert.deepEqual(burstCells(w.db).map(c => c.state).sort(), ['leaked', 'up', 'up', 'up', 'up']);
    const at = s.calls.length;
    // A busy engine ticks on every event: here every 5 seconds for one hour.
    for (let i = 0; i < 720; i++) { w.tick(5_000); await p.tick(w.db, w.burst); }
    const calls = s.calls.slice(at), stops = calls.filter(c => c.op === 'cellStop').length;
    assert.ok(calls.length < 500, `${calls.length} calls in one hour`);
    assert.ok(stops <= 8, `the stuck cell is asked with a growing wait: ${stops} stops`);
    assert.equal(burstCells(w.db).filter(c => c.state === 'up').length, 4, 'the 4 busy cells still run');
  } finally { await s.close(); }
});

test('a ticket that waits 2 minutes for a Railway cell with none started raises one alarm with the reason, cleared when a cell starts', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s, w.now);
    const starved = () => w.db.alarms().filter(a => a.key === 'burst:starved');
    s.limited = { after: 600 };
    w.db.kv(WANT, 1);
    await p.tick(w.db, w.burst);
    w.tick(90_000);
    await p.tick(w.db, w.burst);
    assert.equal(starved().length, 0, 'no alarm before 2 minutes');
    w.tick(31_000);
    await p.tick(w.db, w.burst);
    w.tick(5_000);
    await p.tick(w.db, w.burst);
    assert.equal(starved().length, 1, 'one alarm after 2 minutes');
    assert.match(starved()[0].text, /waited 2 minutes for a Railway cell.*Railway limits the engine's calls/);
    s.limited = null;
    w.tick(600_000);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db).map(c => c.state), ['starting']);
    assert.equal(starved().length, 0, 'the alarm clears once a cell starts');
  } finally { await s.close(); }
});
