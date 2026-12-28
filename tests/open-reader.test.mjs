import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openReader } from '../src/db.mjs';

test('openReader opens read-only, sets the wait asked for, and never makes a missing file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'reader-')), 'w.db');
  assert.throws(() => openReader(file));
  const w = new DatabaseSync(file); w.exec('CREATE TABLE t (a)'); w.close();
  const r = openReader(file, 250);
  try {
    assert.equal(r.prepare('PRAGMA busy_timeout').get().timeout, 250);
    assert.throws(() => r.exec('INSERT INTO t VALUES (1)'), /readonly/i);
    assert.deepEqual(r.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x => x.name), ['t']);
  } finally { r.close(); }
});

test('the readers of the work database open it through openReader', () => {
  for (const f of ['slot-holds', 'setup', 'trial-reader', 'front-helper', 'trial-changes', 'db-growth']) {
    assert.doesNotMatch(readFileSync(new URL(`../src/${f}.mjs`, import.meta.url), 'utf8'), /new DatabaseSync\(/, f);
  }
});
