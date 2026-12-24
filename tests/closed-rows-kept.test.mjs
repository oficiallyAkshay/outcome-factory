// A done or stopped ticket keeps its worked-out row until its own record, its lines, its entries or a run of it changes: every row
// equals the row of a full rebuild (an engine that has never read the board) over a replay of 5,000 changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const LANES = [{ id: 'main', catchAll: true, slots: 2 }];
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });

async function serve() {
  let now = 1_000_000;
  const db = open(':memory:', { now: () => now, log: () => {} });
  const start = () => createApi(db, { lanes: LANES, slots: 2, stream: { catchupMs: 50 } }).listen(0, '127.0.0.1');
  const live = start();
  await new Promise(r => live.once('listening', r));
  const read = async srv => (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets?limit=1000`)).json());
  return { db, live, read, start, tick: ms => { now += ms; } };
}

function board(db, goals = 6, per = 9) {
  for (let g = 0; g < goals; g++) {
    db.upsertTicket(T(`G-${g}`, { job: 'review', body: '## Done when\n\n- one\n- two' }));
    db.readLines(`G-${g}`, ['one', 'two']);
    for (let k = 0; k < per; k++) db.upsertTicket(T(`K-${g}-${k}`, { parent: `G-${g}`, outcome: `G-${g}`, line: 1 + (k % 2), rank: k, intent: k < 7 ? 'closed' : 'open', blockers: k && k % 4 === 0 ? [`K-${g}-${k - 1}`] : [] }));
  }
}

test('a closed ticket whose record changes shows the new record at once', async () => {
  const { db, live, read } = await serve();
  try {
    board(db);
    assert.equal((await read(live)).find(r => r.id === 'K-1-2').title, 'K-1-2');
    db.upsertTicket(T('K-1-2', { title: 'new words', parent: 'G-1', outcome: 'G-1', line: 1, rank: 2, intent: 'closed' }));
    const row = (await read(live)).find(r => r.id === 'K-1-2');
    assert.equal(row.title, 'new words');
    assert.equal(row.stage, 'done');
    db.addEntry({ ticket: 'K-1-2', kind: 'note', key: 'n:1', body: { text: 'x' } });
    db.upsertTicket(T('K-1-2', { parent: 'G-1', outcome: 'G-1', line: 1, rank: 2, intent: 'open' }));
    assert.notEqual((await read(live)).find(r => r.id === 'K-1-2').stage, 'done', 'a reopened ticket is open again');
  } finally { live.closeAllConnections(); live.close(); }
});

test('a finished outcome shows a line mark that turns red', async () => {
  const { db, live, read } = await serve();
  try {
    board(db);
    db.markLine('G-0', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: 1 });
    const state = async () => (await read(live)).find(r => r.id === 'G-0').lines[0].mark?.reason ?? null;
    const first = await state();
    db.markLine('G-0', 1, { state: 'wait', reason: 'red now', count: 0, needed: 1, since: 2 });
    assert.notEqual(await state(), first);
  } finally { live.closeAllConnections(); live.close(); }
});

test('every row equals a full rebuild over a replay of 5,000 changes with a reopen, a restart and a red proof', async () => {
  const { db, live, read, start, tick } = await serve();
  let kept = live;
  try {
    board(db);
    let seed = 7;
    const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const check = async () => {
      const fresh = start(); await new Promise(r => fresh.once('listening', r));
      try { assert.deepEqual(await read(kept), await read(fresh)); } finally { fresh.closeAllConnections(); fresh.close(); }
      const direct = db.raw.prepare('SELECT id FROM tickets ORDER BY rank DESC, id').all().map(r => r.id);
      assert.deepEqual(db.tickets().map(t => t.id), direct);
    };
    await read(kept);
    for (let i = 0; i < 5000; i++) {
      const g = rnd(6), k = rnd(9), id = `K-${g}-${k}`;
      const op = rnd(8);
      if (op < 3) db.upsertTicket(T(id, { title: `t${i}`, parent: `G-${g}`, outcome: `G-${g}`, line: 1 + (k % 2), rank: k, intent: rnd(2) ? 'closed' : 'open', blockers: k && k % 4 === 0 ? [`K-${g}-${k - 1}`] : [] }));
      else if (op === 3) db.markLine(`G-${g}`, 1 + rnd(2), { state: rnd(2) ? 'met' : 'wait', reason: `r${i}`, count: rnd(2), needed: 1, since: i });
      else if (op === 4) db.addEntry({ ticket: id, kind: 'note', key: `n:${i}`, body: { text: `x${i}` } });
      else if (op === 5) db.startRun({ id: `${id}#${i}`, ticket: id, job: 'build', lane: 'main', ttl: 86_400_000, owner: 'me' });
      else tick(1000);
      if (i % 40 === 0) await read(kept);
      if (i % 500 === 499) await check();
      if (i === 2500) { kept.closeAllConnections(); kept.close(); kept = start(); await new Promise(r => kept.once('listening', r)); } // a restart
    }
    await check();
  } finally { kept.closeAllConnections(); kept.close(); if (live !== kept) { live.closeAllConnections(); live.close(); } }
});
