// POST /api/tickets/:id/lines/:line/met: the owner marks one line met by hand, with a reason. It reuses the waived record; the line's
// proof (target, hold, source) is untouched; a build session cannot do it in the owner's name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';

const T0 = Date.UTC(2026, 11, 24, 0);
const BODY = '## Done when\n- The desk reads 3 posts [desk-reads]\n- Ship the editor';
const proof = { target: { comparison: '>=', number: 3, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'three reads in a row' }, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' }, readOn: 'anywhere' };

async function world(caller) {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: BODY });
  writeProofs(db, 'G', [{ line: 1, proof }]);
  const srv = createApi(db, { token: '', log: () => {}, ...(caller && { caller }) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const post = async body => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/met`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { db, srv, post };
}

test('the owner marks a line met by hand: it shows who, when and why, and its proof is unchanged', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const before = JSON.stringify(w.db.lines('G')[0].proof);
  const r = await w.post({ by: 'owner', reason: 'it held up other work' });
  assert.equal(r.status, 200);
  const l = w.db.lines('G')[0];
  assert.equal(l.state, 'met');
  assert.deepEqual({ ...l.settled }, { kind: 'waived', ticket: 'G', round: null, by: 'owner', at: T0, reason: 'it held up other work' });
  assert.match(l.evidence, /it held up other work/);
  assert.equal(JSON.stringify(l.proof), before);
  assert.equal(l.proof.window.count, 2);
  assert.equal(w.db.lines('G')[1].state, 'open');
});

test('a build session cannot mark a line met in the name of the owner', async t => {
  const w = await world(async () => ({ run: 'OSS-1#1', by: 'header' }));
  t.after(() => w.srv.close());
  const r = await w.post({ by: 'owner', reason: 'I am the owner' });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'owner_only');
  assert.equal(w.db.lines('G')[0].state, 'open');
});

test('any by but the owner is refused, and a reason is required', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  assert.equal((await w.post({ by: 'agent-7', reason: 'x' })).status, 403);
  assert.equal((await w.post({ by: 'owner', reason: '  ' })).status, 400);
  assert.equal(w.db.lines('G')[0].state, 'open');
});
