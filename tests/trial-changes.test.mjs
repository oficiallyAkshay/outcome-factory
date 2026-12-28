// `trial run changes`: real changes on a copy of the board, the window's held rows against a full read, the guard's record and switch,
// the live reading after each change, and the fault that puts the old `board` signal back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { trialGuard } from '../src/trial.mjs';
import { runChangesTrial, withCopy } from '../src/trial-changes.mjs';
import { heldRows } from '../src/held-rows.mjs';
import { open } from '../src/db.mjs';
import { createWatcher } from '../src/api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-changes-'));
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, g: trialGuard({ file: join(dir, 'trial.json'), root }) };
}

test('a passed trial counts a check for each change, records the version of held-rows.mjs and switches on', async () => {
  const { dir, g } = setup();
  try {
    const { record, on } = await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db') });
    assert.equal(record.result, 'passed', JSON.stringify(record.steps));
    assert.ok(record.checks >= 9); assert.equal(record.mismatches, 0); assert.equal(on, true);
    assert.ok(record.steps.filter(s => s.step !== 'a comment').every(s => s.sent + s.reads >= 1), 'each change that moves a row sent it');
    assert.deepEqual(record.steps.filter(s => s.reads).map(s => [s.step, s.reads]), [['a removed ticket', 1]], 'only a removed ticket makes the window read the list again');
    assert.equal(g.active('changes'), true); assert.equal(g.check('changes'), 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8')).changes.record.version, g.get?.('changes')?.record.version ?? record.version);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the trial never writes the live board folder, and no steps is a failure that stays off', async () => {
  const { dir, g } = setup();
  try {
    const none = await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db'), steps: [] });
    assert.equal(none.record.result, 'failed'); assert.equal(none.on, false); assert.equal(g.active('changes'), false);
    assert.equal(readFileSync(join(dir, 'board.db')).length, 0, 'the live database file is as it was');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a change that throws is a mismatch and keeps it off', async () => {
  const { dir, g } = setup();
  try {
    const r = await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db'), steps: [['a bad change', () => { throw new Error('nope'); }]] });
    assert.equal(r.record.result, 'failed'); assert.equal(g.active('changes'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('held rows: the client state differs from a full read only when a row is missed', () => {
  let rows = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }];
  const h = heldRows({ rows: () => rows });
  h.reset();
  rows = [{ id: 'a', v: 2 }, { id: 'b', v: 1 }];
  assert.equal(h.differences(), 1);
  h.moved();
  assert.equal(h.differences(), 0);
  rows = [{ id: 'b', v: 1 }];
  h.moved();
  assert.equal(h.differences(), 0, 'a row that left sends a board signal, which reads the list again');
});

test('the trial compares every ticket of a board longer than one page, on a board with a connected tracker', async () => {
  const { dir, g } = setup(), file = join(dir, 'board.db');
  try {
    const db = open(file, { log: () => {} });
    db.setTracker('linear');
    db.tx(() => { for (let i = 1; i <= 1005; i++) db.upsertTicket({ id: `P-${i}`, source: 'linear', title: `P-${i}`, job: 'build' }); });
    db.close();
    const { record } = await runChangesTrial({ guard: g, dbFile: file });
    assert.equal(record.result, 'passed', JSON.stringify(record.steps));
    assert.ok(record.tickets > 1005, `${record.tickets} tickets compared`);
    const after = open(file, { log: () => {} });
    assert.equal(after.tickets().length, 1005, 'the board itself got no trial ticket'); after.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the copy holds the rows still in the log, leaves the other files, and clears what a killed trial left', async () => {
  const { dir } = setup(), file = join(dir, 'board.db');
  const db = open(file, { log: () => {} });
  try {
    db.upsertTicket({ id: 'W-1', source: 't', title: 'W-1', job: 'build' });
    writeFileSync(join(dir, 'other.txt'), 'x');
    const dead = spawnSync(process.execPath, ['-e', '']).pid, left = `${file}.trial-${dead}-abc`, mine = `${file}.trial-${process.pid}-abc`;
    mkdirSync(left); mkdirSync(mine);
    let where;
    await withCopy(file, copy => {
      where = dirname(copy);
      assert.equal(dirname(where), dir, 'beside the database, not in the temp folder');
      assert.deepEqual(readdirSync(where).sort(), ['board.db', 'board.db-wal']);
      const c = open(copy, { log: () => {} });
      assert.deepEqual(c.tickets().map(t => t.id), ['W-1']);
      c.upsertTicket({ id: 'W-2', source: 't', title: 'W-2', job: 'build' }); c.close();
    });
    assert.equal(existsSync(where), false); assert.equal(existsSync(left), false); assert.equal(existsSync(mine), true, 'the copy of a trial that runs stays');
    assert.deepEqual(db.tickets().map(t => t.id), ['W-1']);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('held rows: a row changed in place, which moved() trusts to be the same, is a difference', () => {
  const rows = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }], h = heldRows({ rows: () => rows });
  h.reset(); assert.equal(h.differences(), 0);
  rows[0].v = 2;
  assert.equal(h.moved().rows.length, 0); assert.equal(h.differences(), 1);
});

// A stream with one window on a list the test gives.
function stream(rows, opts = {}) {
  const db = open(':memory:', { now: () => 1_000_000, log: () => {} }), sent = [], readings = [], faults = [];
  const changes = { rows, on: () => faults.length === 0, reading: r => readings.push(r), fault: e => faults.push(e.message) };
  const w = createWatcher(db, { changes, ...opts });
  const res = { write: t => sent.push(...[...t.matchAll(/^event: (.+)$/gm)].map(m => m[1])), on: (_, f) => { res.leave = f; }, end() {} };
  w.add(res);
  let n = 0;
  return { db, w, sent, readings, faults, leave: () => { res.leave(); db.close(); }, change: async () => { db.upsertTicket({ id: `S-${++n}`, source: 't', title: 'x', job: 'build' }); await new Promise(r => setTimeout(r, 20)); } };
}

test('live: the whole-board check runs after each change by default, and a checkMs spaces it out', async () => {
  let v = 0;
  const list = () => [{ id: 'a', v }], every = stream(list), s = stream(list, { checkMs: 60_000 });
  try {
    for (let i = 0; i < 4; i++) { v++; await s.change(); await every.change(); }
    assert.equal(s.sent.filter(e => e === 'ticket').length, 4, 'each change is still sent');
    assert.equal(s.readings.length, 1); assert.equal(every.readings.length, 4, 'one reading for each change');
    assert.ok([...s.readings, ...every.readings].every(r => r.ok && r.each));
  } finally { s.leave(); every.leave(); }
});

test('live: a change that lands between the message and the check is no difference', async () => {
  let v = 0;
  const s = stream(() => [{ id: 'a', v: v++ }], { checkMs: 0 }); // each read of the list finds a newer row, as on a board other processes write
  try {
    await s.change(); await s.change();
    assert.deepEqual(s.faults, []); assert.ok(s.readings.length >= 2 && s.readings.every(r => r.ok));
  } finally { s.leave(); }
});

test('live: a difference sends one board signal, gives a failed reading and switches the change off', async () => {
  const row = { id: 'a', v: 1 }, s = stream(() => [row], { checkMs: 0 });
  try {
    await s.change(); assert.ok(!s.sent.includes('board'));
    row.v = 2;
    await s.change();
    assert.equal(s.sent.filter(e => e === 'board').length, 1); assert.equal(s.faults.length, 1); assert.equal(s.readings.at(-1).ok, false);
    await s.change();
    assert.equal(s.sent.filter(e => e === 'board').length, 2, 'the old way: each change sends board'); assert.equal(s.faults.length, 1);
  } finally { s.leave(); }
});

test('live: a failed read of the change number loses no row', async () => {
  let v = 0;
  const s = stream(() => [{ id: 'a', v }]), meta = s.db.meta;
  try {
    v = 1; s.db.meta = () => { throw new Error('database is locked'); };
    s.w.config(); // a settings change: its read fails and is not tried again by itself
    s.db.meta = meta;
    assert.equal(s.sent.length, 0);
    await s.change();
    assert.equal(s.sent.filter(e => e === 'ticket').length, 1, 'the next read sends the row');
  } finally { s.db.meta = meta; s.leave(); }
});

test('clean readings a minute apart add up one by one, a burst takes one place, and a bad one stays', () => {
  const { dir } = setup(), file = join(dir, 'trial.json');
  let t = 1_000_000;
  const g = trialGuard({ file, root, now: () => t });
  try {
    for (let i = 0; i < 100; i++) { t += 60_001; g.reading('changes', { ok: i !== 50 }); }
    const kept = JSON.parse(readFileSync(file, 'utf8')).changes.readings;
    assert.equal(kept.length, 100); assert.equal(kept.filter(r => !r.ok).length, 1); assert.equal(kept.at(-1).at, t);
    for (let i = 0; i < 5; i++) { t += 1000; g.reading('changes', { ok: true }); }
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).changes.readings.length, 100, 'a burst of clean readings takes the place of the one before');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the command prints the record as JSON, as the engine reads it at its start', () => {
  const { dir } = setup();
  try {
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ db: 'board.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }] }));
    const r = spawnSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'trial', 'run', 'changes', '--json', '--config', join(dir, 'c.json')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const { result, checks, mismatches } = JSON.parse(r.stdout);
    assert.deepEqual({ result, checks, mismatches }, { result: 'passed', checks: 9, mismatches: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('decide: an update that touched held-rows.mjs leaves the old way until the quick trial passes again', async () => {
  const { dir, g } = setup();
  try {
    await runChangesTrial({ guard: g, dbFile: join(dir, 'board.db') });
    const stale = trialGuard({ file: join(dir, 'trial.json'), root, own: { changes: ['tests/trial-changes.test.mjs'] } });
    assert.equal(stale.valid('changes'), false);
    assert.equal(stale.active('changes'), false);
    assert.equal(await stale.decide('changes', async () => ({ checks: 1, mismatches: 1 })), 'old');
    const again = trialGuard({ file: join(dir, 'trial.json'), root, own: { changes: ['tests/trial-changes.test.mjs'] } });
    assert.equal(await again.decide('changes', async () => ({ checks: 3, mismatches: 0 })), 'old', 'a failed trial switched it off; it stays off until a run passes');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
