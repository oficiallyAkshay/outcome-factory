import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileChild } from '../src/child.mjs';

const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });

// A run taken over: the old job's handle (h) and the database (db).
function takenOver() {
  const db = open(':memory:');
  db.upsertTicket(T('z', 'build'));
  assert.ok(db.startRun({ id: 'rz', ticket: 'z', job: 'build', owner: 'old', ttl: 60_000 }));
  const h = db.forRun('rz', db.run('rz').epoch);
  db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='rz'`).run();
  assert.ok(db.claim('rz', { owner: 'new', ttl: 60_000 }));
  return { db, h };
}

test('the epoch fence is closed by default: a writer that was never listed is refused after a takeover', () => {
  const { db, h } = takenOver();
  db.alarm({ key: 'a1', ticket: 'z', text: 'x' });
  const e = db.addEntry({ ticket: 'z', kind: 'finding', key: 'e1', body: { v: 1 } });
  for (const [name, f] of Object.entries({
    clearAlarm: () => h.clearAlarm('a1'),
    setEntryBody: () => h.setEntryBody('e1', { v: 2 }),
    readLines: () => h.readLines('z', ['one']),
    reopen: () => h.reopen('z'),
    kvWrite: () => h.kv('k', 'late'),
    metaWrite: () => h.meta('m', 'late'),
  })) assert.throws(f, x => x.lost === true, name);
  assert.equal(db.alarms('z').length, 1, 'the alarm stayed');
  assert.equal(db.kv('k'), null);
  assert.equal(db.meta('m'), null);
  // reads still work for the handle
  assert.equal(h.ticket('z').id, 'z');
  assert.equal(h.kv('k'), null);
  assert.equal(h.meta('m'), null);
  assert.ok(e !== undefined);
});

test('the local tracker built on a job handle files nothing once the run was taken over', async () => {
  const { db, h } = takenOver();
  db.upsertTicket({ ...T('P-1', 'review') });
  const tracker = local({ db }).forDb(h);
  await assert.rejects(() => fileChild(h, { tracker }, 'P-1', { title: 'late child', key: 'made:rz:0' }), e => e.lost === true);
  await assert.rejects(() => tracker.comment('P-1', 'late'), e => e.lost === true);
  assert.equal(db.tickets().filter(t => t.parent === 'P-1').length, 0, 'no child was filed');
  assert.equal(db.entries('P-1', 'made').length, 0);
});
