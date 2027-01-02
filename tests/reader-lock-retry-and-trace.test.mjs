// A transient 'database is locked' is retried inside the reading, counts as a skipped reading (never a difference or a bad reading), and
// every switch-off and every skipped reading is written to the trial file with its reason and time. A real difference still switches off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialGuard } from '../src/trial.mjs';
import { runChangesTrial } from '../src/trial-changes.mjs';
import { keepReading } from '../src/front-watch.mjs';
import { open } from '../src/db.mjs';
import { createWatcher } from '../src/api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LOCK = () => new Error('database is locked');
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'lock-trace-'));
  writeFileSync(join(dir, 'board.db'), '');
  const file = join(dir, 'trial.json');
  const g = trialGuard({ file, root });
  g.register(); g.record('reader', { checks: 3, mismatches: 0 }); g.turnOn('reader');
  return { dir, file, g };
}
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a write lock held on a board database during a step is retried: the trial passes and nothing is skipped', async () => {
  const { dir, g } = setup();
  const file = join(dir, 'held.db');
  const holder = new DatabaseSync(file);
  holder.exec('PRAGMA journal_mode=DELETE; CREATE TABLE t (x)');
  try {
    holder.exec('BEGIN IMMEDIATE');
    setTimeout(() => holder.exec('COMMIT'), 120);
    const other = new DatabaseSync(file);
    other.exec('PRAGMA busy_timeout=0');
    const steps = [['write under a held lock', () => { other.exec('INSERT INTO t VALUES (1)'); }]];
    const { record } = await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db'), steps, lockWaitMs: 60, lockTries: 10, switchOn: false });
    other.close();
    assert.equal(record.mismatches, 0, JSON.stringify(record.steps)); assert.equal(record.result, 'passed'); assert.equal(record.lock, undefined);
    assert.ok(g.entry('changes').readings.every(r => r.ok));
  } finally { holder.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a lock that stays is a skipped step, no mismatch and no bad reading', async () => {
  const { dir, g } = setup();
  try {
    const { record } = await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db'), steps: [['always locked', () => { throw LOCK(); }]], lockWaitMs: 1, lockTries: 3, switchOn: false });
    assert.equal(record.mismatches, 0); assert.equal(record.lock, true); assert.equal(g.entry('changes').readings.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function stream(rows, opts = {}) {
  const db = open(':memory:', { now: () => 1_000_000, log: () => {} }), faults = [], skips = [];
  const changes = { rows, on: () => faults.length === 0, reading: () => {}, fault: e => faults.push(e.message), skip: e => skips.push(e.message) };
  const w = createWatcher(db, { changes, lockWaitMs: 1, ...opts });
  const res = { write() {}, on: (_, f) => { res.leave = f; }, end() {} };
  w.add(res);
  return { faults, skips, leave: () => { res.leave(); db.close(); }, change: async () => { db.upsertTicket({ id: `S-${Math.random()}`, source: 't', title: 'x', job: 'build' }); await wait(40); } };
}

test('a stream read that meets a lock is retried inside the reading and switches nothing off', async () => {
  let n = 0, armed = false;
  const s = stream(() => { if (armed && n++ < 2) throw LOCK(); return []; }, { lockTries: 5 });
  try { armed = true; await s.change(); await wait(60); assert.deepEqual(s.faults, []); assert.deepEqual(s.skips, [], 'the third try read'); } finally { s.leave(); }
});

test('a stream read whose retries run out is one skipped reading, never a fault', async () => {
  let armed = false;
  const s = stream(() => { if (armed) throw LOCK(); return []; }, { lockTries: 3 });
  try { armed = true; await s.change(); await wait(60); assert.deepEqual(s.faults, []); assert.equal(s.skips.length, 1); } finally { s.leave(); }
});

test('a skipped reading and a switch-off are written to the trial file with reason and time', () => {
  const { dir, file, g } = setup();
  try {
    assert.equal(g.fault('changes', LOCK()), false);
    g.differ('reader', '2 difference(s) between the held board and a full read');
    const f = JSON.parse(readFileSync(file, 'utf8'));
    assert.match(f.changes.skips[0].why, /locked/); assert.ok(f.changes.skips[0].at > 0);
    assert.match(f.reader.switchOffs[0].why, /2 difference/); assert.ok(f.reader.switchOffs[0].at > 0);
    assert.equal(g.active('reader'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a real difference switches the reader off, with its reason, and a later trial puts it back', () => {
  const { dir, file, g } = setup();
  try {
    const alarms = [];
    assert.equal(keepReading({ guard: g, alarm: a => alarms.push(a), judged: () => true }, { ok: false, detail: '3 difference(s) between the held board and a full read' }), true);
    assert.equal(g.active('reader'), false); assert.equal(alarms.length, 1);
    assert.match(JSON.parse(readFileSync(file, 'utf8')).reader.switchOffs.at(-1).why, /3 difference/);
    g.record('reader', { checks: 5, mismatches: 0 }); assert.equal(g.mayTurnOn('reader'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('50 rounds of locks, with good readings between, end with the reader on and no reset', () => {
  const { dir, file, g } = setup();
  try {
    for (let i = 0; i < 50; i++) {
      g.fault('reader', LOCK()); g.skip('changes', LOCK());
      keepReading({ guard: g, alarm: () => assert.fail('no alarm'), judged: () => true }, { ok: true, detail: 'clean' });
    }
    assert.equal(g.active('reader'), true);
    const f = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(f.reader.readings.every(r => r.ok)); assert.equal(f.reader.readings.reduce((n, r) => n + (r.n ?? 1), 0), 50, 'the streak holds every clean reading');
    assert.equal(f.reader.switchOffs, undefined); assert.equal(f.changes.skips.length, 50);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
