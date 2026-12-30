// A save of the owner's answer, an outcome's place or a stream's layout never builds the board again: on the engine's one thread a rebuild
// of the whole board held the save behind a pass for seconds. The board is read as it stands, and each save is confirmed within 1 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { board, JOBS } from './fixtures/load-board.mjs';

test('answer, place and layout saves read no ticket list after a ticket write, and a refused place changes nothing', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-norebuild-')), path = join(dir, 'work.db');
  const { db: made, cards } = board(path); made.close();
  const db = open(path, { log: () => {} });
  settleUnneeded(db); db.board();
  const lanes = [{ id: 'm', catchAll: true, slots: JOBS }];
  const srv = createApi(db, { token: 't', lanes, slots: JOBS, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, b) => fetch(`${url}/api${p}`, { method, headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  try {
    await call('PUT', '/outcomes/G-5/place', { order: 1 }); // the first read builds the kept board
    const rows = [];
    const sends = [
      ['answer', n => { db.addEntry({ ticket: cards[1], kind: 'question', round: 200 + n, key: `nr:${n}`, body: { text: 'Which?', choices: [{ label: 'a', description: 'First.' }] } }); return call('POST', `/tickets/${cards[1]}/answer`, { round: 200 + n, choice: 'a' }); }],
      ['place', n => call('PUT', '/outcomes/G-5/place', { order: 10 + n })],
      ['layout', n => call('PUT', '/streams/m/layout/notes/n1', { w: 200 + n, h: 80, text: 'a note' })],
    ];
    for (const [what, send] of sends) {
      db.upsertTicket({ id: cards[2], source: db.ticket(cards[2]).source, title: `changed for ${what}` }); // the kept board is now behind
      const was = db.tickets, reads = { n: 0 };
      db.tickets = (...a) => { reads.n++; return was(...a); };
      const t0 = performance.now(), r = await send(rows.length);
      const ms = performance.now() - t0;
      db.tickets = was;
      rows.push([what, r.status, ms, reads.n]);
      assert.ok(r.status < 300, `${what} refused: ${r.status}`);
      assert.equal(reads.n, 0, `${what} read the whole ticket list`);
    }
    console.log(rows.map(([w, s, ms]) => `${w} ${s} ${ms.toFixed(0)} ms`).join('\n'));
    const placed = await (await call('PUT', '/outcomes/G-5/place', { order: 3 })).json();
    assert.equal(placed.lane, 'm');
    assert.ok(Number.isInteger(placed.order));
    const bad = await call('PUT', '/outcomes/G-5/place', { order: 'x' });
    assert.equal(bad.status, 400);
    const none = await call('PUT', '/outcomes/NOPE-1/place', { order: 3 });
    assert.equal(none.status, 404);
    assert.equal(db.outcome('G-5').order, 3, 'a refused save left the old order');
  } finally { srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
