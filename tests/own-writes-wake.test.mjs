import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'job-engine.mjs');
const LANES = [{ id: 'all', catchAll: true, slots: 2 }];
const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) throw new Error('timed out'); await sleep(20); }
}

test('the end of an in-process run wakes the tick', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, code: { a: () => 'ok' } });
  db.upsertTicket(T('x', 'build'));
  await c.tick();
  const woke = [];
  db.on('event', () => woke.push(1));
  await c.settle();
  await sleep(20);
  assert.ok(woke.length, 'a finished run frees its slot and wakes the tick');
});

test('a config reload wakes the tick', () => {
  const db = open(':memory:');
  const c = createController(db, { lanes: LANES, slots: 1 });
  const woke = [];
  db.on('event', () => woke.push(1));
  c.configure({ paused: false });
  assert.equal(woke.length, 1);
});

test('a cancel settled by the controller wakes the tick', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'wait', until: 'never' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, waits: { never: () => false } });
  db.upsertTicket(T('x', 'build'));
  await c.tick(); await c.settle();
  const run = db.runs(`ticket='x'`)[0];
  db.moveRun(run.id, [run.state], 'cancelling', { claimUntil: 0 });
  const woke = [];
  db.on('event', () => woke.push(1));
  await c.tick(); await c.settle();
  assert.equal(db.run(run.id).state, 'cancelled');
  assert.ok(woke.length, 'the freed slot wakes the tick');
});

test('a job process that dies wakes the tick', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wake-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'engine.json');
  writeFileSync(config, JSON.stringify({ dir }));
  const file = join(dir, 'work.db');
  const db = open(file);
  t.after(() => db.close());
  const c = createController(db, { lanes: LANES, slots: 2, process: { db: file, engine: ENGINE, config } });
  db.upsertTicket(T('k', 'hang'));
  assert.equal(await c.tick(), 1);
  await until(() => { try { return readFileSync(join(dir, 'pid'), 'utf8'); } catch { return false; } });
  const woke = [];
  db.on('event', () => woke.push(1));
  process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 'SIGKILL');
  await until(() => woke.length > 0, 5000);
  assert.ok(woke.length, 'the dead job wakes the tick');
});
