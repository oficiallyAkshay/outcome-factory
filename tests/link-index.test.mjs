// The link index: the ring and crossing searches read one index of the board, kept for the store's frozen list. Each answer must be the
// one a fresh search of a plain copy of the board gives, after every kind of change to a link, from this connection or another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { checkFiling } from '../src/filing-check.mjs';
import { crossingOf, ringOf, ringThrough } from '../src/ring.mjs';

// The search without the index: a plain copy of the board, with the link itself taken off it.
const without = (all, w, b) => all.map(t => ({ ...t, blockers: (t.blockers ?? []).filter(x => t.id !== w || x !== b) }));
const same = (db, why) => {
  const all = db.tickets();
  for (const t of all) for (const b of t.blockers ?? []) {
    assert.deepEqual(ringThrough(all, t.id, b), ringOf(without(all, t.id, b), t.id, b), `${why}: ring ${t.id} on ${b}`);
    assert.deepEqual(crossingOf(all, t.id, b), crossingOf(all.map(x => ({ ...x })), t.id, b), `${why}: crossing ${t.id} on ${b}`);
  }
};
const put = (db, t) => db.upsertTicket({ source: 't', ...t });
function board(db) {
  for (const o of ['O-1', 'O-2']) put(db, { id: o, title: `Parent: ${o}`, job: 'review' });
  for (const [id, parent] of [['A-1', 'O-1'], ['A-2', 'O-1'], ['B-1', 'O-2'], ['B-2', 'O-2']]) put(db, { id, title: id, job: 'build', parent });
  put(db, { id: 'O-1', blockers: ['O-2'] });
  return db;
}
// The ring of the one link B-1 on A-1, when the board has that link.
const rings = db => { const all = db.tickets(); return all.find(t => t.id === 'B-1').blockers.includes('A-1') ? ringThrough(all, 'B-1', 'A-1') : null; };

test('every kind of link change is in the next answer', () => {
  const db = board(open(':memory:'));
  assert.equal(rings(db), null, 'no link yet');
  put(db, { id: 'B-1', blockers: ['A-1'] });
  assert.ok(rings(db), 'a link added'); same(db, 'added');
  put(db, { id: 'O-1', blockers: [] });
  assert.equal(rings(db), null, 'the link back removed'); same(db, 'removed');
  put(db, { id: 'O-1', blockers: ['O-2'] });
  assert.ok(rings(db), 'the link put back');
  put(db, { id: 'A-1', intent: 'cancelled' });
  assert.equal(rings(db), null, 'the blocker cancelled'); same(db, 'cancelled');
  put(db, { id: 'A-1', intent: 'open' });
  assert.ok(rings(db), 'the blocker reopened'); same(db, 'reopened');
  put(db, { id: 'B-1', parent: 'O-1' });
  assert.equal(rings(db), null, 'the waiter moved to the same outcome'); same(db, 'moved');
  put(db, { id: 'B-1', parent: 'O-2' });
  assert.ok(rings(db), 'the waiter moved back'); same(db, 'moved back');
  put(db, { id: 'C-1', parent: 'O-1', job: 'build', blockers: ['B-2'] });
  same(db, 'a new ticket');
  assert.deepEqual(crossingOf(db.tickets(), 'C-1', 'B-2'), { waiter: 'O-1', blocker: 'O-2' }, 'a new ticket with a link');
});

test('a link written by another connection is in the answer of the next turn', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-link-index-'));
  const db = board(open(join(dir, 'work.db'))), other = open(join(dir, 'work.db'));
  t.after(() => { db.close(); other.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(rings(db), null);
  put(other, { id: 'B-1', blockers: ['A-1'] });
  await new Promise(r => setImmediate(r));
  assert.ok(rings(db), 'added elsewhere'); same(db, 'added elsewhere');
  put(other, { id: 'B-1', blockers: [] });
  await new Promise(r => setImmediate(r));
  assert.equal(rings(db), null, 'removed elsewhere');
});

test('random boards and random changes: the index answers as a fresh search does', () => {
  let s = 7; const rnd = n => (s = (s * 1103515245 + 12345) % 2147483648) % n;
  for (let b = 0; b < 12; b++) {
    const db = open(':memory:'), ids = Array.from({ length: 24 }, (_, i) => (i < 6 ? `O-${i}` : `T-${i}`));
    ids.forEach((id, i) => put(db, { id, title: i < 6 ? `Parent: ${id}` : id, job: i < 6 ? 'review' : 'build', ...(i >= 6 ? { parent: ids[rnd(i < 18 ? 6 : i)] } : {}) }));
    for (let n = 0; n < 40; n++) {
      const id = ids[rnd(24)], how = rnd(4);
      if (how < 2) put(db, { id, blockers: [...new Set([ids[rnd(24)], ids[rnd(24)]])].filter(x => x !== id) });
      else if (how === 2) put(db, { id, intent: ['open', 'cancelled', 'closed', 'held'][rnd(4)] });
      else if (id.startsWith('T-')) put(db, { id, parent: ids[rnd(6)] });
      if (n % 4 === 3) same(db, `board ${b}, change ${n}`);
    }
    db.close();
  }
});

test('the filing check reads a draft with its own links, not the board it is checked against', () => {
  const db = board(open(':memory:')), all = db.tickets(), head = db.ticket('O-2'), kids = db.children('O-2');
  const ringsIn = tickets => checkFiling(head, tickets, { board: all }).faults.filter(f => f.rule === 'ring').map(f => f.ticket);
  assert.deepEqual(ringsIn(kids), [], 'as the board has it');
  assert.deepEqual(ringsIn(kids.map(c => (c.id === 'B-1' ? { ...c, blockers: ['A-1'] } : c))), ['B-1'], 'the draft adds the link');
  assert.deepEqual(ringsIn(kids), [], 'and leaves the board as it was');
});
