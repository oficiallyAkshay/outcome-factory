import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
    readLines: () => h.readLines('z', ['one']),
    reopen: () => h.reopen('z'),
    kvWrite: () => h.kv('k', 'late'),
    metaWrite: () => h.meta('m', 'late'),
    kvJsonWrite: () => h.kvJson('j', { late: true }),
  })) assert.throws(f, x => x.lost === true, name);
  assert.equal(db.alarms('z').length, 1, 'the alarm stayed');
  assert.equal(db.kv('k'), null);
  assert.equal(db.meta('m'), null);
  // reads still work for the handle
  assert.equal(h.ticket('z').id, 'z');
  assert.equal(h.kv('k'), null);
  assert.equal(h.meta('m'), null);
  assert.equal(h.kvJson('j'), null);
  assert.ok(e !== undefined);
});

test('a job reads while another connection holds the write lock', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fence-'));
  const db = open(join(dir, 'board.db'));
  const other = new DatabaseSync(join(dir, 'board.db'));
  t.after(() => { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.upsertTicket(T('z', 'build'));
  assert.ok(db.startRun({ id: 'rz', ticket: 'z', job: 'build', owner: 'me', ttl: 60_000 }));
  db.kv('k', 'v'); db.meta('m', 'w'); db.kvJson('j', { n: 1 });
  const h = db.forRun('rz', db.run('rz').epoch);
  db.raw.exec('PRAGMA busy_timeout=50'); // a read that asks for the lock fails at once instead of after the long wait
  other.exec('BEGIN IMMEDIATE');
  assert.equal(h.kv('k'), 'v');
  assert.equal(h.meta('m'), 'w');
  assert.deepEqual(h.kvJson('j'), { n: 1 });
  for (const [verb, ...args] of [['tracker'], ['offTracker', { source: 'test' }], ['openRepos'], ['stopCause', { id: 'z', intent: 'open' }], ['macStartRows'], ['instructionSteps', 0],
    ['joins'], ['report', 'a'], ['reports'], ['layout', 's'], ['limitAsks', 's', 'k'], ['limitFaults'], ['limitLogs', {}], ['prOpened', 'rz']]) assert.doesNotThrow(() => h[verb](...args), verb);
  assert.throws(() => h.kv('k', 'x'), /database is locked/); // the lock is really held: a write waits for it
  other.exec('ROLLBACK');
  h.tx(() => { h.kv('k', 'mine'); assert.equal(h.kv('k'), 'mine', 'a read inside the job\'s own transaction sees its write'); });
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
