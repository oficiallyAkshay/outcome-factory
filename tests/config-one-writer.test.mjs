// Every config write goes through editConfig (src/config.mjs): it re-reads the file, validates and writes atomically.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editConfig, setLaneMode, saveSettings } from '../src/config.mjs';
import { open } from '../src/db.mjs';
import { setCounts } from '../src/slot-counts.mjs';

const BASE = { slots: 6, lanes: [{ id: 'side', slots: 99 }, { id: 'main', catchAll: true, slots: 0 }] };
const make = (config = BASE) => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-one-writer-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return file;
};
const read = f => JSON.parse(readFileSync(f, 'utf8'));

test('editConfig re-reads the file, so a pause saved after a stale read survives', () => {
  const file = make(), stale = read(file);
  saveSettings(file, { paused: true }); // saved through the API after the stale copy was read
  editConfig(file, raw => { raw.slots = 3; });
  assert.equal(read(file).paused, true);
  assert.equal(read(file).slots, 3);
  assert.equal(stale.paused, undefined);
});

test('a pause saved while a slot-count write runs survives it', () => {
  const file = make(), db = open();
  db.slotAdd = () => { saveSettings(file, { paused: true }); }; // lands between the read and the write
  setCounts(db, file, { 'this-mac': 3 }, 'command');
  assert.equal(read(file).paused, true);
  assert.equal(read(file).slots, 3);
});

test('every writer validates: a change the schema refuses writes nothing', () => {
  const file = make();
  assert.throws(() => editConfig(file, raw => { raw.slots = 'many'; }), { status: 400 });
  assert.throws(() => editConfig(file, raw => { raw.port = 'x'; }), { status: 400 });
  assert.deepEqual(read(file), BASE);
  setLaneMode(file, 'main', 'live'); // a lane save is checked and written the same way
  assert.equal(read(file).lanes[1].mode, 'live');
});

test('a change that returns false writes nothing, and a backup keeps the old file', () => {
  const file = make(), text = readFileSync(file, 'utf8');
  assert.equal(editConfig(file, () => false), false);
  assert.equal(readFileSync(file, 'utf8'), text);
  editConfig(file, raw => { raw.slots = 5; }, { backup: `${file}.old` });
  assert.equal(readFileSync(`${file}.old`, 'utf8'), text);
});

test('init writes its config through the checked editor: a repository name the schema refuses leaves the template as it was', async () => {
  const { spawnSync, execFileSync } = await import('node:child_process');
  const { mkdtempSync: mk } = await import('node:fs');
  const root = mk(join(tmpdir(), 'of-init-')), repo = join(root, 'repo'), dir = join(root, 'board');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/bad owner/some repo.git']);
  const r = spawnSync(process.execPath, ['--no-warnings', 'bin/of.mjs', 'init', dir, '--repo', repo], { encoding: 'utf8', timeout: 30_000 });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(read(join(dir, 'outcome-factory.json')).adapters.repos ?? {}, {}, 'the bad repository was not written');
});
