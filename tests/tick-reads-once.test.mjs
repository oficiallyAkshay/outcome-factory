// A tick that finds nothing new answers its lookups from one view of the board: each table is read at most once, the ticket,
// children and stop-sign lookups come from the list read for this board change, and no timer starts another tick at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

// Outcomes in a chain, three tickets each; one open question; one run waiting a day; a signed outcome with a note behind it that
// failed once, so its retry time is past while the tick skips it.
function board() {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  for (let g = 0; g < 6; g++) {
    db.upsertTicket({ id: `G-${g}`, source: 'test', title: 'g', job: 'review', intent: 'open', blockers: g ? [`G-${g - 1}`] : [] });
    for (let k = 0; k < 3; k++) db.upsertTicket({ id: `K-${g}-${k}`, source: 'test', title: 'k', job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open' });
  }
  db.addEntry({ ticket: 'K-0-1', kind: 'question', round: 1, key: 'q:K-0-1:1', body: { text: 'Which one?' } });
  db.startRun({ id: 'K-0-2#1', ticket: 'K-0-2', job: 'build', lane: 'm', ttl: 60_000, owner: 'me' });
  db.setStep('K-0-2#1', 'build/wait', 'waiting', { retryAt: t + 86_400_000 });
  db.moveRun('K-0-2#1', ['running'], 'waiting');
  db.upsertTicket({ id: 'S', source: 'test', title: 's', job: 'review', intent: 'held', signed: true });
  db.upsertTicket({ id: 'S-1', source: 'test', title: 's', job: 'build', parent: 'S', outcome: 'S', intent: 'open' });
  db.addEvent({ key: 'n1', source: 'ui', type: 'note', ticket: 'S-1', payload: { text: 'a note' } });
  db.failEvent('n1', 5, [1]);
  t += 10;
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 0 }], slots: 0, ttl: 60_000, log: () => {},
    runbooks: { build: { id: 'build', steps: [{ id: 'wait', kind: 'wait' }] }, review: { id: 'review', steps: [] } }, code: {} });
  return { db, ctl, advance: ms => { t += ms; } };
}

// Every statement run inside fn, by the tables it names (a table read twice in one statement counts once).
async function reads(fn) {
  const counts = {}, kept = {};
  for (const m of ['all', 'get', 'run', 'iterate']) {
    kept[m] = StatementSync.prototype[m];
    StatementSync.prototype[m] = function (...a) {
      for (const tb of new Set([...this.sourceSQL.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+([a-z_]+)/gi)].map(x => x[1]).filter(x => !x.startsWith('pragma_')))) counts[tb] = (counts[tb] ?? 0) + 1;
      return kept[m].apply(this, a);
    };
  }
  try { await fn(); } finally { for (const m of Object.keys(kept)) StatementSync.prototype[m] = kept[m]; }
  return counts;
}

test('a tick with no new event and no write since the last tick reads each table at most once', async () => {
  const { db, ctl, advance } = board();
  try {
    await ctl.tick(); // the first tick writes (stages, its sweep mark); the one after it reads the board as that left it
    advance(1000);
    await ctl.tick();
    advance(1000);
    const was = db.raw.prepare('SELECT total_changes() n').get().n;
    const counts = await reads(() => ctl.tick());
    assert.equal(db.raw.prepare('SELECT total_changes() n').get().n, was, 'the tick wrote nothing');
    const twice = Object.entries(counts).filter(([, n]) => n > 1);
    assert.deepEqual(twice, [], `tables read more than once: ${JSON.stringify(counts)}`);
    assert.ok(counts.events, 'the tick still reads its new events');
  } finally { await ctl.shutdown({ grace: 10 }); }
});

test('ticket, children and stop-sign lookups read the board view of this change, not the database', async () => {
  const { db, ctl } = board();
  try {
    await ctl.tick();
    db.board();
    const counts = await reads(() => {
      assert.equal(db.ticket('K-1-0').parent, 'G-1');
      assert.deepEqual(db.children('G-2').map(k => k.id), ['K-2-0', 'K-2-1', 'K-2-2']);
      assert.ok(db.parentIds().has('S'));
    });
    assert.equal(counts.tickets ?? 0, 0, `tickets read ${counts.tickets} times`);
    const own = db.ticket('K-1-0');
    own.title = 'mine'; own.blockers.push('X'); // a caller's copy: the shared row does not change
    assert.equal(db.ticket('K-1-0').title, 'k');
    assert.deepEqual(db.ticket('K-1-0').blockers, []);
    db.upsertTicket({ id: 'K-1-0', source: 'test', title: 'renamed' });
    assert.equal(db.ticket('K-1-0').title, 'renamed', 'a write is seen at once');
    assert.equal(db.children('G-1').find(k => k.id === 'K-1-0').title, 'renamed');
  } finally { await ctl.shutdown({ grace: 10 }); }
});

test('a write from another connection or a rolled-back write is never answered from the view', () => {
  const db = open(':memory:', { now: () => 1 });
  db.upsertTicket({ id: 'A', source: 'test', title: 'a', job: 'build', intent: 'open' });
  assert.equal(db.ticket('A').title, 'a');
  assert.throws(() => db.tx(() => { db.upsertTicket({ id: 'A', source: 'test', title: 'b' }); assert.equal(db.ticket('A').title, 'b'); throw new Error('undo'); }));
  assert.equal(db.ticket('A').title, 'a', 'the rolled-back title is gone');
  db.raw.prepare(`UPDATE tickets SET title='c' WHERE id='A'`).run();
  assert.equal(db.ticket('A').title, 'c', 'a write past the api is seen');
});

test('no zero-delay timer starts a new tick while nothing is due: a skipped event past its retry time is no deadline', async () => {
  const { db, ctl, advance } = board();
  try {
    await ctl.tick();
    advance(1000);
    await ctl.tick();
    assert.ok(db.nextEventRetry() < db.now(), 'the note behind the sign is past its retry time');
    assert.equal(ctl.nextDue(), 86_400_000 - 1010, 'the next timer is the waiting run\'s retry, a day away, not now');
    db.addEvent({ key: 'n2', source: 'ui', type: 'note', ticket: 'S-1', payload: { text: 'later' } });
    db.failEvent('n2', 5, [60_000]);
    assert.equal(ctl.nextDue(), 60_000, 'a retry still ahead is a deadline');
  } finally { await ctl.shutdown({ grace: 10 }); }
});
