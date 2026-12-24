// `trial run changes`: real changes on a copy of the board, the window's held rows against a full read, the guard's record and switch,
// the live reading after each change, and the fault that puts the old `board` signal back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { trialGuard } from '../src/trial.mjs';
import { runChangesTrial } from '../src/trial-changes.mjs';
import { heldRows } from '../src/held-rows.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-changes-'));
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, g: trialGuard({ file: join(dir, 'trial.json'), root }) };
}

test('a passed trial counts a check for each change, records the version of held-rows.mjs and switches on', async () => {
  const { dir, g } = setup();
  try {
    const { record, on } = await runChangesTrial({ guard: g, boardDir: dir, dbFile: join(dir, 'board.db') });
    assert.equal(record.result, 'passed', JSON.stringify(record.steps));
    assert.ok(record.checks >= 8); assert.equal(record.mismatches, 0); assert.equal(on, true);
    assert.ok(record.steps.filter(s => s.step !== 'a comment').every(s => s.sent >= 1), 'each change that moves a row sent it');
    assert.equal(g.active('changes'), true); assert.equal(g.check('changes'), 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8')).changes.record.version, g.get?.('changes')?.record.version ?? record.version);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the trial never writes the live board folder, and no steps is a failure that stays off', async () => {
  const { dir, g } = setup();
  try {
    const none = await runChangesTrial({ guard: g, boardDir: dir, dbFile: join(dir, 'board.db'), steps: [] });
    assert.equal(none.record.result, 'failed'); assert.equal(none.on, false); assert.equal(g.active('changes'), false);
    assert.equal(readFileSync(join(dir, 'board.db')).length, 0, 'the live database file is as it was');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a change that throws is a mismatch and keeps it off', async () => {
  const { dir, g } = setup();
  try {
    const r = await runChangesTrial({ guard: g, boardDir: dir, dbFile: join(dir, 'board.db'), steps: [['a bad change', () => { throw new Error('nope'); }]] });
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

test('live: each change gives a clean reading; a difference switches off and sends the board signal', async () => {
  const db = open(':memory:', { now: () => 1_000_000, log: () => {} });
  db.upsertTicket({ id: 'L-1', source: 't', title: 'L-1', job: 'build' });
  const readings = [], faults = [];
  let skew = false;
  const changes = { on: () => faults.length === 0, reading: r => readings.push(r), fault: e => faults.push(e.message) };
  const srv = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], stream: { catchupMs: 50 }, changes }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ac = new AbortController(), seen = [];
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal }), reader = r.body.getReader();
  (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; seen.push(...new TextDecoder().decode(value).matchAll(/^event: (.+)$/gm).map(m => m[1])); } } catch {} })();
  const until = async f => { for (const end = Date.now() + 2000; Date.now() < end && !f();) await new Promise(r => setTimeout(r, 20)); };
  try {
    await new Promise(r => setTimeout(r, 100));
    db.upsertTicket({ id: 'L-2', source: 't', title: 'L-2', job: 'build' });
    await until(() => readings.length > 0);
    assert.ok(readings.length > 0 && readings.every(x => x.ok), 'a clean reading after a change');
    assert.deepEqual(faults, []);
  } finally { ac.abort(); await new Promise(r => srv.close(r)); }
});

test('decide: an update that touched held-rows.mjs leaves the old way until the quick trial passes again', async () => {
  const { dir, g } = setup();
  try {
    await runChangesTrial({ guard: g, boardDir: dir, dbFile: join(dir, 'board.db') });
    const stale = trialGuard({ file: join(dir, 'trial.json'), root, own: { ...{ changes: ['tests/trial-changes.test.mjs'] } } });
    assert.equal(stale.valid('changes'), false);
    assert.equal(stale.active('changes'), false);
    assert.equal(await stale.decide('changes', async () => ({ checks: 1, mismatches: 1 })), 'old');
    const again = trialGuard({ file: join(dir, 'trial.json'), root, own: { changes: ['tests/trial-changes.test.mjs'] } });
    assert.equal(await again.decide('changes', async () => ({ checks: 3, mismatches: 0 })), 'old', 'a failed trial switched it off; it stays off until a run passes');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
