// The work database gives its empty pages back at a start with no job open, and says why when it does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';

// A file that held bulk rows and lost most of them: the free pages are over half of the file.
function emptied(dir) {
  const path = join(dir, 'work.db');
  const db = open(path);
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA busy_timeout=5000');
  raw.exec('CREATE TABLE IF NOT EXISTS bulk (n INTEGER PRIMARY KEY, body BLOB)');
  const put = raw.prepare('INSERT INTO bulk (n, body) VALUES (?, ?)');
  for (let i = 0; i < 400; i++) put.run(i, Buffer.alloc(8192, i % 250));
  raw.exec('DELETE FROM bulk WHERE n >= 20');
  raw.close();
  const w = new DatabaseSync(path); w.exec('PRAGMA wal_checkpoint(TRUNCATE)'); w.close();
  return { path, db };
}
const rows = path => { const r = new DatabaseSync(path, { readOnly: true }); try { return r.prepare('SELECT n, length(body) len FROM bulk ORDER BY n').all(); } finally { r.close(); } };

test('a file that is more than half empty is smaller after a start with no open job, and every row is still there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-shrink-'));
  try {
    const { path, db } = emptied(dir);
    const before = statSync(path).size, kept = rows(path), said = [];
    const r = await db.shrinkQuiet({ log: m => said.push(m) });
    assert.equal(r.done, true);
    assert.ok(statSync(path).size < before / 2, `${statSync(path).size} < ${before} / 2`);
    assert.deepEqual(rows(path), kept);
    assert.equal(kept.length, 20);
    assert.ok(said.some(m => /^shrink: /.test(m)));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with a job open, nothing happens and the log says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-shrink-'));
  try {
    const { path, db } = emptied(dir);
    db.upsertTicket({ id: 'T-1', source: 'test', job: 'build' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'p' });
    const before = statSync(path).size, said = [];
    const r = await db.shrinkQuiet({ log: m => said.push(m) });
    assert.equal(r.done, false);
    assert.equal(statSync(path).size, before);
    assert.match(said.join('\n'), /shrink skipped: 1 job is open/);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with too little free disk space, nothing happens and the log says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-shrink-'));
  try {
    const { path, db } = emptied(dir);
    const before = statSync(path).size, said = [];
    const r = await db.shrinkQuiet({ free: () => 1024, log: m => said.push(m) });
    assert.equal(r.done, false);
    assert.equal(statSync(path).size, before);
    assert.match(said.join('\n'), /shrink skipped: too little free disk space/);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a file that is not half empty is left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-shrink-'));
  try {
    const db = open(join(dir, 'work.db')), said = [];
    const r = await db.shrinkQuiet({ log: m => said.push(m) });
    assert.deepEqual([r.done, r.why, said], [false, 'not half empty', []]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
