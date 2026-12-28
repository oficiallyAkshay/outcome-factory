// A met line that an answer of the owner settled carries `pick` ({ ticket, round, at }) in both reads (src/proof-pick.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { proofLooks } from '../src/proof-watch.mjs';

const T0 = Date.UTC(2026, 11, 24, 0), MIN = 60_000;
const YES = { target: 'yes', window: null, trigger: { type: 'event', event: 'ticket-done' }, source: { type: 'board-query', query: 'the pick', select: 'field:ok' }, readOn: 'anywhere' };
const COUNT = { ...YES, target: { comparison: '>=', number: 3, unit: 'count' } };

async function world(lines = ['The look is picked', 'The count is up', 'The waived line', 'Marked by hand', 'Still open']) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'goal', body: `## Done when\n${lines.map(l => `- ${l}`).join('\n')}` });
  db.readLines('G', lines.map((text, i) => ({ text, key: `l${i + 1}` })));
  const ask = (id, line, more = {}) => db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', title: id, parent: 'G', line, ...more });
  const answer = (ticket, round, body = { choice: 'Yes', text: '' }) => { clock.now += MIN; db.addEntry({ ticket, kind: 'answer', round, key: `a:${ticket}:${round}:${clock.now}`, body }); return clock.now; };
  const done = id => { db.upsertTicket({ id, source: 's', intent: 'closed' }, { by: 'engine' }); db.refreshStage(id); };
  const met = (line, more = {}) => db.judgeLines('G', 'G#m', [{ line, state: 'met', value: 'x', evidence: 'e', method: null, at: T0, ...more }]);
  return { db, clock, ask, answer, done, met };
}
async function reads(db, fn) {
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const get = async path => (await fetch(`http://127.0.0.1:${srv.address().port}${path}`)).json();
  try {
    return await fn(async () => ({ one: (await get('/api/tickets/G')).lines, listed: (await get('/api/tickets')).find(t => t.id === 'G').lines }));
  } finally { srv.close(); }
}

test('a line settled by his answer names it in both reads: a removed proof, a yes proof on a done ticket, and no other line', async () => {
  const w = await world();
  writeProofs(w.db, 'G', [{ line: 1, proof: YES }, { line: 2, proof: COUNT }, { line: 3, proof: YES }, { line: 5, proof: YES }]);
  w.ask('A', 1); w.ask('C', 3); w.ask('N', 2); w.ask('OPEN', 5);
  w.answer('A', 1, { choice: 'No', text: '' });
  const picked = w.answer('A', 2);
  w.answer('A', 3, { choice: 'x', note: 'closed by the Actions budget hold' });
  w.done('A');
  w.answer('N', 1); w.done('N');
  w.answer('OPEN', 1);
  w.db.removeProof('G', 3, { by: 'owner', reason: 'only my yes meets it' });
  const waived = w.answer('C', 4);
  w.done('C');
  await proofLooks(w.db, {});
  w.met(1); w.met(2);
  w.met(4, { value: 'waived', settled: { kind: 'waived', ticket: 'G', round: null, by: 'owner', at: T0, reason: 'seen' } });
  await reads(w.db, async read => {
    const { one, listed } = await read();
    const want = [{ ticket: 'A', round: 2, at: picked }, null, { ticket: 'C', round: 4, at: waived }, null, null];
    assert.deepEqual(one.map(l => l.pick), want, 'the engine\'s own answer and an open ticket are no pick; a count proof and a line marked by hand have none');
    assert.deepEqual(listed.map(l => l.pick ?? null), want);
    assert.equal(one[2].typedProof, null, 'a waived line has no proof and still says what was picked');
  });
});

test('the newest answer over the done tickets of a line is its pick, and an answer on a cancelled ticket is none', async () => {
  const w = await world(['The look is picked']);
  writeProofs(w.db, 'G', [{ line: 1, proof: YES }]);
  w.ask('A', 1); w.ask('B', 1); w.ask('X', 1);
  w.answer('A', 1);
  const newest = w.answer('B', 1);
  w.answer('X', 1);
  w.done('A'); w.done('B');
  w.db.upsertTicket({ id: 'X', source: 's', intent: 'cancelled' }, { by: 'engine' });
  w.db.refreshStage('X');
  await reads(w.db, async read => {
    assert.equal((await read()).one[0].pick, null, 'a line that is not met has no pick');
    w.met(1);
    const { one, listed } = await read();
    assert.deepEqual(one[0].pick, { ticket: 'B', round: 1, at: newest });
    assert.deepEqual(listed[0].pick, one[0].pick);
  });
});

test('the picks of the list are one query, however many lines have one', async () => {
  const cost = async n => {
    const w = await world(Array.from({ length: n }, (_, i) => `Line ${i + 1}`));
    for (let i = 1; i <= n; i++) { writeProofs(w.db, 'G', [{ line: i, proof: YES }]); w.ask(`T${i}`, i); w.answer(`T${i}`, 1); w.done(`T${i}`); w.met(i); }
    let calls = 0, on = false;
    const counted = new Proxy(w.db, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { if (on) calls++; return t[k](...a); } : t[k]) });
    const srv = createApi(counted).listen(0);
    await new Promise(r => srv.once('listening', r));
    on = true;
    const list = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets`)).json();
    on = false;
    srv.close();
    assert.equal(list.find(t => t.id === 'G').lines.filter(l => l.pick).length, n);
    return calls;
  };
  assert.equal(await cost(12), await cost(3));
});
