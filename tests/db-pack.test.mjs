// Packed copies of the work database: small, restorable, and a full copy goes only after its packed copy was read back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, snapshots, pack, restore } from '../src/db.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'of-pack-'));

test('with packing on, a snapshot becomes a smaller packed copy that restores to a database that passes its integrity check', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path, { pack: true });
    await db.snapshot();
    const full = snapshots(path)[0];
    assert.match(full, /\.db$/);
    const fullSize = statSync(full).size;
    await db.packed;
    const [copy, ...rest] = snapshots(path);
    assert.equal(rest.length, 0, 'one copy per snapshot');
    assert.match(copy, /\.db\.gz$/);
    assert.ok(!existsSync(full), 'the full copy is gone once the packed one was read back');
    assert.ok(statSync(copy).size < fullSize, 'the packed copy is smaller');
    assert.deepEqual(readdirSync(`${path}.snapshots`).filter(f => f.includes('.part')), []);
    const back = restore(copy, join(dir, 'back.db'));
    assert.ok(existsSync(back));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a packed copy that cannot be read back keeps the full copy and leaves no half file', async () => {
  const dir = tmp();
  try {
    const bad = join(dir, '000000000000001-v1.db');
    writeFileSync(bad, 'x'.repeat(2000));
    const orig = process.env.PATH;
    process.env.PATH = '/nonexistent';
    let to;
    try { to = await pack(bad); } finally { process.env.PATH = orig; }
    assert.equal(to, null);
    assert.ok(existsSync(bad), 'the full copy stays');
    assert.deepEqual(readdirSync(dir), ['000000000000001-v1.db']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restore refuses a packed copy that is not whole', () => {
  const dir = tmp();
  try {
    const bad = join(dir, 'a.db.gz');
    writeFileSync(bad, 'not gzip');
    assert.throws(() => restore(bad, join(dir, 'out.db')), /cannot be read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a full copy left in the copy folder goes once its packed copy there reads back whole', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), away = join(dir, 'away');
    const db = open(path, { pack: true, copyTo: away });
    await db.snapshot(); await db.packed;
    const [packed] = snapshots(path);
    const name = packed.slice(packed.lastIndexOf('/') + 1);
    const stale = join(away, name.slice(0, -3));
    writeFileSync(stale, 'old full copy');
    await db.snapshot(); await db.packed;
    assert.ok(!existsSync(stale), 'the stale full copy is removed');
    assert.ok(existsSync(join(away, name)), 'the packed copy stays');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
