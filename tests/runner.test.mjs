import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'job-engine.mjs');
const LANES = [{ id: 'all', min: 0, max: 2, rank: 1 }];
const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) throw new Error('timed out'); await sleep(20); }
}

// A database file and an engine config in a fresh folder, and a controller that runs jobs as child processes.
function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'engine.json');
  writeFileSync(config, JSON.stringify({ dir }));
  const file = join(dir, 'work.db');
  const db = open(file);
  t.after(() => db.close());
  const controller = (o = {}) => createController(db, { lanes: LANES, slots: 2, process: { db: file, engine: ENGINE, config }, ...o });
  const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : []);
  return { dir, db, controller, log };
}

test('a tick does not wait for a running job', async () => {
  const db = open(':memory:');
  let release;
  const gate = new Promise(ok => (release = ok));
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, code: { a: () => gate } });
  db.upsertTicket(T('x', 'build'));
  const ticked = await Promise.race([c.tick().then(() => 'returned'), sleep(500).then(() => 'blocked')]);
  assert.equal(ticked, 'returned');
  assert.equal(db.ticket('x').stage, 'running');
  release('ok');
  await c.settle();
  assert.equal(db.ticket('x').stage, 'done');
});

test('a job killed mid-run resumes at its first unfinished step after a restart', async t => {
  const { dir, db, controller, log } = install(t);
  db.upsertTicket(T('k', 'hang'));
  const first = controller();
  assert.equal(await first.tick(), 1);
  const [runId] = first.live();
  await until(() => existsSync(join(dir, 'pid')));
  process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 'SIGKILL');
  await first.settle();
  assert.equal(db.run(runId).state, 'running');
  assert.equal(db.step(runId, 'hang/one').state, 'done');
  assert.equal(db.step(runId, 'hang/hang').state, 'running');
  writeFileSync(join(dir, 'release'), '');
  const second = controller(); // the restart
  assert.equal(await second.tick(), 1);
  assert.deepEqual(second.live(), [runId]);
  await second.settle();
  assert.equal(db.run(runId).state, 'done');
  assert.equal(db.ticket('k').stage, 'done');
  assert.deepEqual(log(), ['one', 'hang', 'hang', 'three']);
  assert.equal(db.step(runId, 'hang/hang').attempts, 2);
});

test('the heartbeat renews the claim while a step runs', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, ttl: 150, code: { a: () => sleep(600) } });
  db.upsertTicket(T('h', 'build'));
  await c.tick();
  const [runId] = c.live();
  await sleep(450);
  assert.ok(db.run(runId).claim_until > Date.now(), 'claim still held');
  assert.equal(await c.tick(), 0, 'a live run is not started again');
  await c.settle();
  assert.equal(db.run(runId).state, 'done');
});

test('POST /api/runs/:id/cancel stops a running job and ends a waiting run', async t => {
  const { dir, db, controller, log } = install(t);
  const api = createApi(db, { token: 'k' });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  t.after(() => api.close());
  const post = path => fetch(`http://127.0.0.1:${api.address().port}${path}`, { method: 'POST', headers: { authorization: 'Bearer k' } });
  db.upsertTicket(T('c', 'hang'));
  const c = controller();
  await c.tick();
  const [runId] = c.live();
  await until(() => existsSync(join(dir, 'pid')));
  const res = await post(`/api/runs/${encodeURIComponent(runId)}/cancel`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).state, 'cancelling');
  await c.tick();
  await c.settle();
  assert.equal(db.run(runId).state, 'cancelled');
  assert.equal(db.ticket('c').stage, 'stopped');
  assert.ok(!log().includes('three'));
  assert.equal((await post('/api/runs/nope/cancel')).status, 404);
  assert.equal((await post(`/api/runs/${encodeURIComponent(runId)}/cancel`)).status, 409);
  db.upsertTicket(T('w', 'hang'));
  db.startRun({ id: 'w#1', ticket: 'w', job: 'hang' });
  db.endRun('w#1', 'waiting');
  assert.equal((await (await post('/api/runs/w%231/cancel')).json()).state, 'cancelled');
  assert.equal(db.ticket('w').stage, 'stopped');
});

test('a large step output is kept cut to the cap', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'big', kind: 'code', run: 'big' }, { id: 'small', kind: 'code', run: 'small' }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), cap: 1000, code: { big: () => 'x'.repeat(50_000), small: () => 'ok' } });
  assert.equal(res.state, 'done');
  const out = db.step('r', 'b/big').output;
  assert.equal(out.truncated, true);
  assert.equal(out.head.length, 1000);
  assert.equal(out.bytes, 50_002);
  assert.equal(db.step('r', 'b/small').output, 'ok');
  const dflt = await runJob(db, { run: 'r2', runbook, ticket: T('a', 'b'), code: { big: () => 'x'.repeat(200_000), small: () => 1 } });
  assert.ok(JSON.stringify(dflt.outputs.big).length < 70_000);
});

test('a graceful shutdown lets the running step finish and the run resumes after', async t => {
  const { dir, db, controller, log } = install(t);
  db.upsertTicket(T('s', 'slow'));
  const first = controller();
  await first.tick();
  const [runId] = first.live();
  await until(() => log().includes('slow-start'));
  await first.shutdown({ grace: 10_000 });
  assert.deepEqual(log(), ['one', 'slow-start', 'slow-end']);
  assert.equal(db.run(runId).state, 'interrupted');
  assert.equal(await first.tick(), 0, 'a stopped controller starts nothing');
  const second = controller();
  assert.equal(await second.tick(), 1);
  await second.settle();
  assert.equal(db.run(runId).state, 'done');
  assert.deepEqual(log(), ['one', 'slow-start', 'slow-end', 'three']);
});

test('a shutdown past its grace kills the job and keeps the run for resume', async t => {
  const { dir, db, controller, log } = install(t);
  db.upsertTicket(T('g', 'hang'));
  const first = controller();
  await first.tick();
  const [runId] = first.live();
  await until(() => existsSync(join(dir, 'pid')));
  await first.shutdown({ grace: 200 });
  assert.equal(db.run(runId).state, 'interrupted');
  writeFileSync(join(dir, 'release'), '');
  const second = controller();
  await second.tick();
  await second.settle();
  assert.equal(db.run(runId).state, 'done');
  assert.deepEqual(log(), ['one', 'hang', 'hang', 'three']);
});

test('a planned restart is not a crash: a step stopped by many shutdowns still resumes and finishes', async t => {
  const { dir, db, controller } = install(t);
  db.upsertTicket(T('r', 'hang'));
  let c = controller();
  await c.tick();
  const [runId] = c.live();
  for (let i = 0; i < 6; i++) {
    await until(() => existsSync(join(dir, 'pid')));
    rmSync(join(dir, 'pid'), { force: true });
    await c.shutdown({ grace: 200 });
    assert.equal(db.run(runId).state, 'interrupted');
    c = controller();
    await c.tick();
  }
  writeFileSync(join(dir, 'release'), '');
  await c.settle();
  assert.equal(db.run(runId).state, 'done');
});

test('a step cut off again and again fails instead of looping', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'a', kind: 'code', run: 'a' }] };
  for (let i = 0; i < 4; i++) db.setStep('r', 'b/a', 'running');
  let ran = 0;
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), code: { a: () => ++ran } });
  assert.equal(res.state, 'failed');
  assert.match(res.error, /cut off 4 times/);
  assert.equal(ran, 0);
});
