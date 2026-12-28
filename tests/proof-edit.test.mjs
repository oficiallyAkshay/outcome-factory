import { readCheckIns } from '../src/proof-read.mjs';
// The edit route (PUT /api/tickets/:id/lines/:line/proof): a save runs the filing check, keeps every check-in, counts the line again
// at once, records who changed what, and takes a loosening only from the owner. GET /api/tickets/:id gives each line's typed proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { loosenings, proofChanges, ENGINE_MACHINE } from '../src/proof-typed.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 0);
const BODY = '## Done when\n- The desk reads 3 posts [desk-reads]\n- Ship the editor';
const HOURLY = { type: 'clock', every: 1, unit: 'hours' };
const SRC = { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' };
const proof = (more = {}) => ({ target: { comparison: '>=', number: 3, unit: 'count' }, window: null, trigger: HOURLY, source: SRC, readOn: 'anywhere', ...more });

async function world(first) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: BODY });
  writeProofs(db, 'G', [{ line: 1, proof: first }]);
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const save = async (p, by) => {
    const r = await fetch(`${base}/api/tickets/G/lines/1/proof`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: p, by }) });
    return { status: r.status, body: await r.json() };
  };
  const card = async () => (await (await fetch(`${base}/api/tickets/G`)).json()).lines[0];
  return { db, clock, srv, base, save, card };
}

test('a window cut from 12 hours to 2 meets a line whose last 3 hourly check-ins pass, at once', async t => {
  const w = await world(proof({ window: { count: 12, unit: 'hours', reason: 'a day of reads' } }));
  t.after(() => w.srv.close());
  // 12 hourly check-ins: 9 short of the target, then the last 3 pass.
  w.db.addCheckIns('G', 1, Array.from({ length: 12 }, (_, i) => ({ value: i < 9 ? 1 : 4, made: T0 + i * HOUR })));
  w.clock.now = T0 + 11 * HOUR + MIN;
  assert.equal((await w.card()).typedProof.state, 'waiting', '3 of 12 in a row');
  const r = await w.save(proof({ window: { count: 2, unit: 'hours', reason: 'three reads in a row' } }), 'owner');
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'met', 'the save counts again from the stored check-ins');
  assert.equal(w.db.lines('G')[0].mark.state, 'met', 'the engine\'s mark closes the line');
  assert.equal(r.body.checkIns.length, 12, 'no check-in is deleted');
});

test('a target change judges the stored check-ins against the new target', async t => {
  const w = await world(proof({ window: null, target: { comparison: '>=', number: 5, unit: 'count' } }));
  t.after(() => w.srv.close());
  w.db.addCheckIns('G', 1, [{ value: 4, made: T0 }, { value: 4, made: T0 + HOUR }]);
  w.clock.now = T0 + HOUR + MIN;
  assert.equal((await w.card()).typedProof.state, 'waiting');
  const lower = await w.save(proof({ target: { comparison: '>=', number: 4, unit: 'count' } }), 'owner');
  assert.equal(lower.body.state, 'met', 'the readings of 4 meet ">= 4"');
  const higher = await w.save(proof({ target: { comparison: '>=', number: 6, unit: 'count' } }), 'agent:review');
  assert.equal(higher.status, 200, 'an agent may tighten');
  assert.equal(higher.body.state, 'waiting', 'the same readings miss ">= 6"');
  assert.deepEqual(higher.body.checkIns.map(c => [c.value, c.counts]), [[4, true], [4, true]], 'kept, and they still count');
});

test('a source change keeps the check-ins as history and restarts the count', async t => {
  const w = await world(proof());
  t.after(() => w.srv.close());
  w.db.addCheckIns('G', 1, [{ value: 4, made: T0 }, { unread: true, reason: 'the dashboard timed out', made: T0 + HOUR }, { skipped: 'the desk was paused', made: T0 + 2 * HOUR }]);
  w.clock.now = T0 + 2 * HOUR + MIN;
  const before = (await w.card()).typedProof;
  assert.equal(before.state, 'met');
  assert.deepEqual(before.checkIns.map(c => [c.kind, c.reason ?? c.value]), [['value', 4], ['unread', 'the dashboard timed out'], ['skipped', 'the desk was paused']], 'unread and skipped reasons');
  const moved = await w.save(proof({ source: { type: 'metric', provider: 'posthog', name: 'desk reads v2', select: 'field:count' } }), 'agent:review');
  assert.equal(moved.status, 200);
  assert.equal(moved.body.state, 'waiting', 'the old reads no longer count');
  assert.deepEqual(moved.body.checkIns.map(c => c.counts), [false, false, false], 'all three are kept, as history');
  w.clock.now = T0 + 3 * HOUR;
  w.db.addCheckIns('G', 1, [{ value: 3, made: T0 + 3 * HOUR }]);
  const after = await (await fetch(`${w.base}/api/tickets/G/lines/desk-reads/proof`)).json();
  assert.equal(after.state, 'met', 'a check-in from the new source counts');
  assert.equal(after.checkIns.at(-1).counts, true);
  const tighter = await w.save(proof({ source: { type: 'metric', provider: 'posthog', name: 'desk reads v2', select: 'field:count' }, target: { comparison: '>=', number: 4, unit: 'count' } }), 'agent:review');
  assert.equal(tighter.body.state, 'waiting', 'a later target change judges again only the check-ins since the source change: the old 4 stays history');
  assert.deepEqual(tighter.body.checkIns.map(c => c.counts), [false, false, false, true]);
});

test('an agent\'s loosening is refused and the owner\'s is accepted; a bad proof is refused with its fault', async t => {
  const w = await world(proof({ window: { count: 6, unit: 'hours', reason: 'six reads' } }));
  t.after(() => w.srv.close());
  for (const loose of [proof({ window: null }), proof({ window: { count: 2, unit: 'hours', reason: 'two' } }), proof({ window: { count: 6, unit: 'hours', reason: 'six' }, target: { comparison: '>', number: 2, unit: 'count' } })]) {
    const r = await w.save(loose, 'agent:review');
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'owner_only');
  }
  assert.equal(w.db.lines('G')[0].proof.window.count, 6, 'nothing was written');
  const bad = await w.save(proof({ window: { count: 6, unit: 'hours' } }), 'owner');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'proof_refused');
  assert.match(bad.body.error, /window\.reason: missing/);
  assert.equal((await w.save(proof(), undefined)).status, 400, 'a save names who makes it');
  const ok = await w.save(proof({ window: null }), 'owner');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.proof.window, null);
});

test('with no machines in the settings, the route moves a proof to the Mac the engine runs on and refuses any other name', async t => {
  const w = await world(proof());
  t.after(() => w.srv.close());
  const file = { type: 'file', path: '/tmp/desk.log', read: 'reads', select: 'match:ok' };
  const other = await w.save(proof({ source: file, readOn: 'dev Mac' }), 'agent');
  assert.equal(other.status, 400);
  assert.match(other.body.error, /readOn: "dev Mac" is not a machine of the engine's settings: engine Mac/);
  const r = await w.save(proof({ source: file, readOn: ENGINE_MACHINE }), 'agent');
  assert.equal(r.status, 200, 'not a loosening: the target, window and trigger stay');
  assert.equal(r.body.proof.readOn, 'engine Mac');
});

test('each edit is recorded on the line: who, when and what changed', async t => {
  const w = await world(proof());
  t.after(() => w.srv.close());
  assert.deepEqual(w.db.lines('G')[0].edits, null, 'the first proof is no edit');
  w.clock.now = T0 + HOUR;
  await w.save(proof({ target: { comparison: '>=', number: 4, unit: 'count' } }), 'agent:review');
  w.clock.now = T0 + 2 * HOUR;
  await w.save(proof({ target: { comparison: '>=', number: 4, unit: 'count' }, readOn: 'anywhere', trigger: { type: 'event', event: 'pr-merged' } }), 'owner');
  const card = await w.card();
  assert.deepEqual(card.typedProof.edits, [
    { by: 'agent:review', at: T0 + HOUR, changes: [{ field: 'target', from: { comparison: '>=', number: 3, unit: 'count' }, to: { comparison: '>=', number: 4, unit: 'count' } }] },
    { by: 'owner', at: T0 + 2 * HOUR, changes: [{ field: 'trigger', from: HOURLY, to: { type: 'event', event: 'pr-merged' } }] },
  ]);
  assert.deepEqual(card.typedProof.lock, { locked: false, waitsFor: 0 });
  w.db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build it', line: 1 });
  assert.deepEqual((await w.card()).typedProof.lock, { locked: false, waitsFor: 1 }, 'the open ticket count; a typed source is read through it');
  assert.equal((await w.card()).typedProof.state, 'waiting');
  w.db.upsertTicket({ id: 'G', source: 's', body: `${BODY}\n- A third line` });
  assert.equal(w.db.lines('G')[0].edits.length, 2, 'a read of the text keeps the edits');
});

test('loosenings names each lower bar, and proofChanges each changed field', () => {
  const p = proof({ window: { count: 3, unit: 'hours', reason: 'r' } });
  assert.deepEqual(loosenings(p, p), []);
  assert.deepEqual(loosenings(p, proof({ window: { count: 4, unit: 'hours', reason: 'r' }, target: { comparison: '>', number: 3, unit: 'count' } })), [], 'tighter on both');
  assert.match(loosenings(p, proof({ window: { count: 3, unit: 'hours', reason: 'r' }, target: { comparison: '>=', number: 2, unit: 'count' } }))[0], /met by/);
  assert.match(loosenings(proof({ target: { comparison: '<', number: 5, unit: 'seconds' } }), proof({ target: { comparison: '<', number: 9, unit: 'seconds' } }))[0], /met by/, 'a higher ceiling is lower bar');
  assert.deepEqual(loosenings(proof({ target: { comparison: '<', number: 5, unit: 'seconds' } }), proof({ target: { comparison: '<=', number: 4, unit: 'seconds' } })), []);
  assert.match(loosenings(proof({ target: 'yes' }), proof())[0], /kind or unit/);
  assert.match(loosenings(p, proof({ window: { count: 120, unit: 'minutes', reason: 'r' } }))[0], /shorter/);
  assert.deepEqual(loosenings(null, proof()), [], 'a first proof loosens nothing');
  assert.deepEqual(proofChanges(p, proof()).map(c => c.field), ['window']);
});

test('a source change opens a line its proof met; a line a review met stays met', () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'goal', body: BODY });
  const other = { ...SRC, name: 'desk posts' };
  for (const [evidence, state] of [['its proof met its target (metric)', 'open'], ['a review saw it', 'met']]) {
    db.setTypedProof('G', 1, proof());
    db.judgeLines('G', 'r', [{ line: 1, state: 'met', value: '3', evidence }]);
    db.setTypedProof('G', 1, proof({ source: other }));
    assert.equal(db.lines('G')[0].state, state);
  }
});

test('a check-in keeps what the reader saw', () => {
  const got = readCheckIns({ checkIns: [{ line: 1, value: 1, saw: ' README line 4\n names the guide ' }] }, [{ line: 1 }], T0);
  assert.equal(got.get(1).saw, 'README line 4 names the guide');
  assert.equal('saw' in readCheckIns({ checkIns: [{ line: 1, value: 1 }] }, [{ line: 1 }], T0).get(1), false);
});

test('a proof sent to a work ticket is refused and stores nothing; the outcome ticket still stores', async t => {
  const w = await world(proof());
  t.after(() => w.srv.close());
  w.db.upsertTicket({ id: 'W', source: 's', job: 'build', intent: 'open', title: 'Work', body: BODY, parent: 'G' });
  const put = async (id, path = '') => {
    const r = await fetch(`${w.base}/api/tickets/${id}/lines/1/proof${path}`, { method: path ? 'POST' : 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: proof({ target: { comparison: '>=', number: 9, unit: 'count' } }), by: 'owner' }) });
    return { status: r.status, body: await r.json() };
  };
  const before = JSON.stringify(w.db.lines('W'));
  for (const path of ['', '/trial']) {
    const r = await put('W', path);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'not_an_outcome');
    assert.match(r.body.error ?? r.body.message, /outcome ticket G/);
  }
  assert.equal(JSON.stringify(w.db.lines('W')), before, 'nothing is stored on the work ticket');
  assert.equal((await put('G')).status, 200);
  assert.equal(w.db.lines('G')[0].proof.target.number, 9);
});
