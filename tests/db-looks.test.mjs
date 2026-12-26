// Whether another process wrote is asked once for each turn of the event loop, and what a read then gives is never older than that turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { open } from '../src/db.mjs';

const turn = () => new Promise(ok => setImmediate(() => setImmediate(ok)));
const board = t => {
  const dir = mkdtempSync(join(tmpdir(), 'looks-')), path = join(dir, 'work.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = open(path);
  db.upsertTicket({ id: 'A-1', source: 'test', title: 'one' });
  return { db, path };
};
const title = db => db.ticket('A-1').title;

test('many reads in one turn ask once whether another process wrote', async t => {
  const { db } = board(t);
  const get = StatementSync.prototype.get;
  let asks = 0;
  StatementSync.prototype.get = function (...a) { if (this.sourceSQL.includes('data_version')) asks++; return get.apply(this, a); };
  t.after(() => { StatementSync.prototype.get = get; });
  await turn();
  const from = performance.now();
  for (let i = 0; i < 100; i++) title(db);
  // One ask for each 20 ms the reads took, so a slow machine does not fail this.
  assert.ok(asks >= 1 && asks <= 2 + (performance.now() - from) / 20, `${asks} asks`);
});

test('a write by another process is seen in the next turn, and in the same turn after 20 ms or a BEGIN', async t => {
  const { db, path } = board(t);
  const other = new DatabaseSync(path); // a connection the engine does not know, as another process has
  const write = text => other.prepare('UPDATE tickets SET title=? WHERE id=?').run(text, 'A-1');
  assert.equal(title(db), 'one');
  write('two');
  await turn();
  assert.equal(title(db), 'two');
  write('three');
  for (const end = performance.now() + 25; performance.now() < end;);
  assert.equal(title(db), 'three');
  write('four');
  db.raw.exec('BEGIN');
  assert.equal(title(db), 'four');
  db.raw.exec('COMMIT');
  other.close();
});

test('a write by another connection of this process is seen at once', async t => {
  const { db, path } = board(t);
  const job = open(path, { job: true });
  assert.equal(title(db), 'one');
  job.upsertTicket({ id: 'A-1', source: 'test', title: 'two' });
  assert.equal(title(db), 'two');
  db.upsertTicket({ id: 'A-1', source: 'test', title: 'three' });
  assert.equal(title(job), 'three');
});
