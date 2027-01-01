// DELETE /api/tickets/:id/lines/:line/proof: the owner takes a proof off a line that needs only his answer. The line keeps the reason,
// its check-ins stay, no check is scheduled, his recorded answer on the line's ticket meets it, and a closed ticket with no answer does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { scheduleProofs, nextCheckOf } from '../src/proof-schedule.mjs';
import { proofLooks } from '../src/proof-watch.mjs';
import { holdReason } from '../src/router.mjs';

const T0 = Date.UTC(2026, 11, 24, 0);
const BODY = '## Done when\n- The desk reads 3 posts [desk-reads]\n- Ship the editor';
const proof = { target: { comparison: '>=', number: 3, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'three reads in a row' }, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' }, readOn: 'anywhere' };

async function world(caller) {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Desk goal', body: BODY }); // old data: line 2 has no proof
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
  done(w.db, 'Q');
  await proofLooks(w.db, {});
  assert.equal(w.db.lines('G')[0].state, 'open', 'no answer: not met');
  w.db.addEntry({ ticket: 'Q', kind: 'answer', round: 1, key: 'a:Q:1', body: { choice: 'Yes', text: '' } });
  await proofLooks(w.db, {});
  const l = w.db.lines('G')[0];
  assert.equal(l.state, 'met');
  assert.deepEqual({ ...l.settled }, { kind: 'waived', ticket: 'Q', round: 1 });
  assert.equal(w.db.lines('G')[1].state, 'open');
  const seen = await fetch(`http://127.0.0.1:${w.srv.address().port}/api/tickets/G`).then(x => x.json());
  assert.deepEqual(seen.lines[0].pick, { ticket: 'Q', round: 1, at: T0 }, 'and the read names that answer');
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

test('a reason over 200 characters is refused, and 200 is taken', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const r = await w.del({ by: 'owner', reason: 'x'.repeat(201) });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'reason_long');
  assert.ok(w.db.lines('G')[0].proof);
  assert.equal((await w.del({ by: 'owner', reason: 'x'.repeat(200) })).status, 200);
});

test('a list takes each line or refuses it on its own, with why', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const url = `http://127.0.0.1:${w.srv.address().port}/api/tickets/G/proofs`;
  const call = body => fetch(url, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const r = await call({ by: 'owner', lines: [{ line: 1, reason: 'the tests settle it', pick: false }, { line: 2, reason: 'no proof here' }, { line: 9, reason: 'x' }, { line: 1, reason: '' }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results.map(x => [x.line, x.taken, x.code ?? null]), [[1, true, null], [2, false, 'no_proof'], [9, false, 'not_found'], [1, false, 'no_reason']]);
  assert.ok(r.body.results.every(x => x.taken || x.why));
  assert.equal(w.db.lines('G')[0].removed.reason, 'the tests settle it');
  assert.equal((await call({ by: 'agent-7', lines: [{ line: 1, reason: 'x' }] })).status, 403);
});

test('a line whose reason is not his pick is judged by the whole review once the tickets are done, also when they were done before', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  askTicket(w.db);
  w.db.addEntry({ ticket: 'Q', kind: 'answer', round: 1, key: 'a:Q:1', body: { choice: 'Yes', text: '' } });
  assert.equal((await w.del({ by: 'owner', reason: 'the design review settles it', pick: false })).status, 200);
  await proofLooks(w.db, {});
  const l = w.db.lines('G')[0];
  assert.equal(l.state, 'open', "an owner's answer on its ticket does not meet a line that is not his pick");
  assert.equal(l.at ?? null, null, 'no judged time: the review judges it again');
  w.db.upsertTicket({ id: 'Q', source: 's', job: 'build', intent: 'closed', title: 'Ask the owner', body: 'x', parent: 'G', line: 1 });
  w.db.upsertTicket({ id: 'B', source: 's', job: 'build', intent: 'open', title: 'Build it', body: 'x', parent: 'G', line: 2 });
  assert.equal(holdReason(w.db, w.db.ticket('G'))?.text, 'needs refiling: line 2 has no proof', 'the removed line 1 is not held; line 2 has no proof');
  w.db.setTypedProof('G', 2, proof);
  assert.equal(holdReason(w.db, w.db.ticket('G'))?.code, 'kids', 'the open ticket of line 2 holds the whole review');
  w.db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  assert.equal(holdReason(w.db, w.db.ticket('G')), null, 'the whole review judges line 1, though its ticket finished before');
});

test('a line that is already met stays met', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  w.db.judgeLines('G', 'G#m', [{ line: 1, state: 'met', value: 'x', evidence: 'e', method: null, at: T0 }]);
  const r = await w.del({ by: 'owner', reason: 'late' });
  assert.equal(r.status, 409);
  assert.equal(w.db.lines('G')[0].state, 'met');
  assert.ok(w.db.lines('G')[0].proof, 'a met line keeps its proof');
});

const done = (db, id) => { db.upsertTicket({ id, source: 's', intent: 'closed' }, { by: 'engine' }); db.refreshStage(id); };
const yes = (db, round, choice = 'Yes') => db.addEntry({ ticket: 'Q', kind: 'answer', round, key: `a:Q:${round}`, body: { choice, text: '' } });

test('a round turned down on a ticket still open leaves the line open', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.del({ by: 'owner', reason: 'only my yes meets it' });
  askTicket(w.db);
  yes(w.db, 1, 'None of these, start again');
  await proofLooks(w.db, {});
  assert.equal(w.db.lines('G')[0].state, 'open');
});

test('the last answer on a done ticket meets the line', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.del({ by: 'owner', reason: 'only my yes meets it' });
  askTicket(w.db);
  yes(w.db, 1, 'None of these, start again');
  yes(w.db, 2);
  done(w.db, 'Q');
  await proofLooks(w.db, {});
  const l = w.db.lines('G')[0];
  assert.equal(l.state, 'met');
  assert.deepEqual({ ...l.settled }, { kind: 'waived', ticket: 'Q', round: 2 });
});

test('an answer on a cancelled ticket does not meet the line', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.del({ by: 'owner', reason: 'only my yes meets it' });
  askTicket(w.db);
  yes(w.db, 1);
  w.db.upsertTicket({ id: 'Q', source: 's', intent: 'cancelled' }, { by: 'engine' });
  w.db.refreshStage('Q');
  await proofLooks(w.db, {});
  assert.equal(w.db.lines('G')[0].state, 'open');
});
