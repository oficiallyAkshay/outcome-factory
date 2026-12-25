// DELETE /api/tickets/:id/lines/:line/proof: the owner takes a proof off a line that needs only his answer. The line keeps the reason,
// its check-ins stay, no check is scheduled, his recorded answer on the line's ticket meets it, and a closed ticket with no answer does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { scheduleProofs, nextCheckOf } from '../src/proof-schedule.mjs';
import { proofLooks } from '../src/proof-watch.mjs';

const T0 = Date.UTC(2026, 11, 24, 0);
const BODY = '## Done when\n- The desk reads 3 posts [desk-reads]\n- Ship the editor';
const proof = { target: { comparison: '>=', number: 3, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'three reads in a row' }, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' }, readOn: 'anywhere' };

async function world(caller) {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: BODY });
  writeProofs(db, 'G', [{ line: 1, proof }]);
  db.addCheckIns('G', 1, [{ value: 1, made: T0 - 3600_000 }]);
  const srv = createApi(db, { token: '', log: () => {}, ...(caller && { caller }) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const del = async body => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/proof`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { db, srv, del };
}
const askTicket = db => db.upsertTicket({ id: 'Q', source: 's', job: 'build', intent: 'open', title: 'Ask the owner', body: 'x', parent: 'G', line: 1 });

test('a removed proof is never due again and its line shows the reason', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const r = await w.del({ by: 'owner', reason: 'only my yes meets it' });
  assert.equal(r.status, 200);
  const l = w.db.lines('G')[0];
  assert.equal(l.proof ?? null, null);
  assert.equal(l.removed.reason, 'only my yes meets it');
  assert.equal(l.removed.by, 'owner');
  assert.equal(w.db.checkIns('G', 1).length, 1, 'its check-ins stay as history');
  assert.equal(nextCheckOf(w.db, 'G', l), null);
  for (const at of [T0 + 3600_000, T0 + 30 * 86_400_000]) assert.deepEqual(scheduleProofs(w.db, at), []);
  const seen = await fetch(`http://127.0.0.1:${w.srv.address().port}/api/tickets/G`).then(x => x.json());
  assert.equal(seen.lines[0].removed.reason, 'only my yes meets it');
});

test("the owner's recorded answer meets such a line, and a closed ticket with no answer does not", async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.del({ by: 'owner', reason: 'only my yes meets it' });
  askTicket(w.db);
  w.db.setStage?.('Q', 'done');
  await proofLooks(w.db, {});
  assert.equal(w.db.lines('G')[0].state, 'open', 'no answer: not met');
  w.db.addEntry({ ticket: 'Q', kind: 'answer', round: 1, key: 'a:Q:1', body: { choice: 'Yes', text: '' } });
  await proofLooks(w.db, {});
  const l = w.db.lines('G')[0];
  assert.equal(l.state, 'met');
  assert.deepEqual({ ...l.settled }, { kind: 'waived', ticket: 'Q', round: 1 });
  assert.equal(w.db.lines('G')[1].state, 'open');
});

test("an answer the engine gave is no answer of the owner's", async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.del({ by: 'owner', reason: 'only my yes meets it' });
  askTicket(w.db);
  w.db.addEntry({ ticket: 'Q', kind: 'answer', round: 1, key: 'a:Q:1', body: { choice: 'x', note: 'closed by the Actions budget hold' } });
  await proofLooks(w.db, {});
  assert.equal(w.db.lines('G')[0].state, 'open');
});

test('only the owner can remove a proof', async t => {
  const w = await world(async () => ({ run: 'OSS-1#1', by: 'header' }));
  t.after(() => w.srv.close());
  const r = await w.del({ by: 'owner', reason: 'I am the owner' });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'owner_only');
  const w2 = await world();
  t.after(() => w2.srv.close());
  assert.equal((await w2.del({ by: 'agent-7', reason: 'x' })).status, 403);
  assert.equal((await w2.del({ by: 'owner', reason: '  ' })).status, 400);
  assert.ok(w2.db.lines('G')[0].proof, 'the proof is still there');
  assert.ok(w.db.lines('G')[0].proof);
});
