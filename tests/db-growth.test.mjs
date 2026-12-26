// The read-only growth report names the biggest tables, their bytes per day and the rows older than a keep time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tableGrowth, growthText } from '../src/db-growth.mjs';

const DAY = 864e5;
test('tables come largest first with a size per day taken from the rows of the last days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-growth-'));
  try {
    const path = join(dir, 'work.db'), now = 20000 * DAY;
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT, at INTEGER); CREATE TABLE small (id INTEGER PRIMARY KEY, at INTEGER); CREATE TABLE plain (id INTEGER PRIMARY KEY, body TEXT)');
    const big = db.prepare('INSERT INTO big (body, at) VALUES (?, ?)');
    for (let i = 0; i < 200; i++) big.run('x'.repeat(2000), now - (i % 20) * DAY - 1); // 20 days, 10 rows a day
    db.prepare('INSERT INTO small (at) VALUES (?)').run(now - 1);
    db.exec(`INSERT INTO plain (body) VALUES ('${'y'.repeat(100)}')`);
    db.close();
    const r = tableGrowth(path, { now: () => now, days: 7, keep: 10 });
    assert.equal(r[0].table, 'big');
    assert.equal(r[0].rows, 200);
    assert.equal(r[0].perDayRows, 10);
    assert.ok(r[0].perDayBytes > 15000 && r[0].perDayBytes < r[0].bytes / 5, String(r[0].perDayBytes));
    assert.equal(r[0].olderThanKeep, 100);
    assert.equal(r.find(t => t.table === 'plain').perDayBytes, null); // no time column: no rate
    assert.match(growthText(r), /^big /m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
