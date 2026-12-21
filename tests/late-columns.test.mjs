// A column or table added without a new schema number (by addExtras or lineKeys) reaches a database already at the current schema.
// The late parts are found from the migration steps themselves, not from a list, and the reopened database is compared with a fresh one
// by its own reading here, so a part added in one place only fails this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open, MIGRATIONS } from '../src/db.mjs';

const LATE = new Set(['addExtras', 'lineKeys']);
const tables = db => db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('stamps','meta')`).all().map(r => r.name);
const columns = db => Object.fromEntries(tables(db).sort().map(t => [t, db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name).sort()]));
const indexes = db => db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name`).all()
  .map(r => `${r.name}:${r.sql.replace(/\s+/g, ' ')}`);

// The columns and tables a climb with every numbered step but the late ones lacks.
function lateParts() {
  const early = new DatabaseSync(':memory:'), full = new DatabaseSync(':memory:');
  for (const [db, skip] of [[early, true], [full, false]]) {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const m of MIGRATIONS) if (!(skip && LATE.has(m.name))) typeof m === 'string' ? db.exec(m) : m(db);
  }
  const was = columns(early), now = columns(full);
  early.close(); full.close();
  const parts = [];
  for (const [t, cols] of Object.entries(now)) {
    if (!was[t]) parts.push({ table: t });
    else for (const c of cols) if (!was[t].includes(c)) parts.push({ table: t, column: c });
  }
  return parts;
}

test('the late parts are found from the steps, the proof columns among them', () => {
  const parts = lateParts();
  assert.ok(parts.some(p => p.table === 'lines' && p.column === 'proof'), 'the proof column is a late part');
  assert.ok(parts.some(p => p.table === 'tickets' && p.column === 'closedBlockers'));
  assert.ok(parts.some(p => p.table === 'layout' && !p.column), 'a late table counts too');
});

test('a current-schema database that lacks any one late part gets the same shape as a fresh database on open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-late-'));
  try {
    const base = open(join(dir, 'fresh.db'));
    const want = { columns: columns(base.raw), indexes: indexes(base.raw) };
    base.close();
    const parts = lateParts();
    assert.ok(parts.length >= 10, `late parts found: ${parts.length}`);
    for (const [i, p] of parts.entries()) {
      const path = join(dir, `${i}.db`);
      open(path).close();
      const raw = new DatabaseSync(path);
      raw.exec(p.column ? `ALTER TABLE ${p.table} DROP COLUMN ${p.column}` : `DROP TABLE ${p.table}`);
      raw.close();
      const again = open(path);
      assert.deepEqual({ columns: columns(again.raw), indexes: indexes(again.raw) }, want, `after dropping ${p.table}${p.column ? `.${p.column}` : ''}`);
      again.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
