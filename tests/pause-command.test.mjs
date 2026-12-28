// `pause` and `resume` from the command line, and the pauses that `status` lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { pauseOf } from '../src/pause-record.mjs';

const bin = join(import.meta.dirname, '../bin/of.mjs');
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'of-pause-'));
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'of.db' }));
  const run = (...a) => spawnSync(process.execPath, [bin, ...a, '--config', config], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home'), NODE_OPTIONS: '' } });
  return { dir, config, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('pause records author, time and reason and resume lifts it', () => {
  const w = world();
  try {
    const p = w.run('pause', '--why', 'rotating keys', '--by', 'ana');
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(readFileSync(w.config, 'utf8')).paused, true);
    let db = open(join(w.dir, 'of.db'));
    const rec = pauseOf(db, 'owner');
    assert.equal(rec.who, 'ana'); assert.equal(rec.why, 'rotating keys'); assert.ok(rec.at > 0);
    assert.equal(db.alarmRows().filter(r => r.key === 'pause:owner' && r.count > 0).length, 1);
    db.close();
    const r = w.run('resume');
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(JSON.parse(readFileSync(w.config, 'utf8')).paused, true);
    db = open(join(w.dir, 'of.db'));
    assert.equal(pauseOf(db, 'owner'), null);
    db.close();
  } finally { w.done(); }
});

test('pause without --why is a usage error and the author defaults to the shell user', () => {
  const w = world();
  try {
    const bad = w.run('pause');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /pause --why/);
    assert.equal(w.run('pause', '--why', 'x').status, 0);
    const db = open(join(w.dir, 'of.db'));
    assert.ok(pauseOf(db, 'owner').who.length > 0);
    assert.notEqual(pauseOf(db, 'owner').who, 'unknown');
    db.close();
  } finally { w.done(); }
});

test('status and status --json list each pause with who, when and why, and unknown for no author', () => {
  const w = world();
  try {
    w.run('pause', '--why', 'rotating keys', '--by', 'ana');
    const db = open(join(w.dir, 'of.db'));
    db.kvJson('pause:guard', { way: 'guard', who: 'unknown', at: 1_700_000_000_000, why: 'busy' });
    db.close();
    const text = w.run('status').stdout;
    assert.match(text, /pause \(owner\): by ana at \d{4}-.*: rotating keys/);
    assert.match(text, /pause \(guard\): by unknown at 2023-11-14T.*: busy/);
    const json = JSON.parse(w.run('status', '--json').stdout);
    assert.deepEqual(json.pauses.map(x => [x.way, x.who, x.why]), [['owner', 'ana', 'rotating keys'], ['guard', 'unknown', 'busy']]);
  } finally { w.done(); }
});
