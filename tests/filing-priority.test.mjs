// A filing plan ticket may carry a priority (urgent, high, medium, low): it is set in the one write that makes the ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { receiptText } from '../src/filing-door.mjs';

const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const plan = (tickets = [{}]) => ({
  key: 'prio',
  outcome: { title: 'Parent: priorities are set at filing', goal: 'A plan sets each ticket priority.', lines: ['Priority is set\nThe ticket holds its priority from the start.'],
    reasons: [{ line: 1, reason: 'A test of the door shows it, and merged code is all it needs.' }] },
  tickets: tickets.map((t, i) => ({ key: `t${i}`, title: `Do part ${i}`, body: 'Do it.', done: ['It is done, with a test.'], repo: 'r', line: 1, ...t })),
});

async function engine({ extra = {} } = {}) {
  const db = open(), calls = [];
  const board = local({ db });
  const tracker = { ...board, async create(t) { calls.push(t); return board.create(t); }, ...extra };
  const srv = createApi(db, { tracker, lanes, repos: { r: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const send = async p => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/filing`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' }, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, srv, send, calls };
}

test('an urgent ticket is filed urgent in one write, and the board reads it urgent at once', async () => {
  const { db, srv, send, calls } = await engine();
  try {
    const r = await send(plan([{ priority: 'urgent' }, { priority: 'low' }, {}]));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    const rows = r.receipt.rows.filter(x => x.row === 'ticket');
    assert.deepEqual(rows.map(x => [x.priority, x.prioritySet]), [['urgent', true], ['low', true], [undefined, undefined]]);
    assert.deepEqual(rows.map(x => db.ticket(x.id).priority), [1, 4, 0]);
    assert.deepEqual(calls.filter(c => c.title.startsWith('Do part')).map(c => c.priority), [1, 4, undefined], 'one create call each, with the priority');
    assert.match(receiptText(r), /priority urgent$/m);
  } finally { srv.close(); }
});

test('an unknown priority is refused with the four allowed values and nothing is written', async () => {
  const { db, srv, send, calls } = await engine();
  try {
    const before = db.tickets().length;
    for (const priority of ['critical', 'Urgent', 1, '']) {
      const r = await send(plan([{}, { priority }]));
      assert.equal(r.http, 422);
      assert.deepEqual(r.faults.map(f => f.ticket), ['plan:t1']);
      assert.match(r.faults[0].text, /urgent, high, medium, low/);
    }
    assert.equal(db.tickets().length, before);
    assert.equal(calls.length, 0);
  } finally { srv.close(); }
});

test('a plan with no priority files as before, and a second run leaves a changed priority alone', async () => {
  const { db, srv, send, calls } = await engine();
  try {
    const none = await send({ ...plan([{ title: 'Add a separate marker' }]), key: 'none' });
    assert.equal(none.http, 200);
    assert.equal(db.ticket(none.receipt.rows.find(x => x.row === 'ticket').id).priority, 0);
    assert.ok(!('priority' in none.receipt.rows.find(x => x.row === 'ticket')));
    const first = await send(plan([{ priority: 'high' }]));
    const id = first.receipt.rows.find(x => x.row === 'ticket').id;
    assert.equal(db.ticket(id).priority, 2);
    db.upsertTicket({ id, source: db.ticket(id).source, priority: 1 }, { by: 'engine' });
    const n = calls.length;
    const again = await send(plan([{ priority: 'high' }]));
    assert.equal(again.http, 200);
    assert.equal(db.ticket(id).priority, 1, 'the changed priority stays');
    assert.equal(calls.length, n, 'nothing is written again');
  } finally { srv.close(); }
});

test('a tracker with no priority files the ticket, and the receipt says the priority was not set', async () => {
  const { db, srv, send, calls } = await engine({ extra: { setsPriority: false } });
  try {
    const r = await send(plan([{ priority: 'urgent' }]));
    assert.equal(r.http, 200);
    const row = r.receipt.rows.find(x => x.row === 'ticket');
    assert.deepEqual([row.priority, row.prioritySet], ['urgent', false]);
    assert.equal(db.ticket(row.id).priority, 0);
    assert.equal(calls.find(c => c.title.startsWith('Do part 0')).priority, undefined);
    assert.match(receiptText(r), /priority urgent not set: the tracker has no priority/);
  } finally { srv.close(); }
});
