import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, openSync, closeSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob, cancelRun, finishRun } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'job-engine.mjs');
const HANDOFF = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'handoff-engine.mjs');
const LANES = [{ id: 'all', catchAll: true, slots: 2 }];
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
  return { dir, db, controller, log, file, config };
}

test('a tick does not wait for a running job', async () => {
  const db = open(':memory:');
  let release;
  const gate = new Promise(ok => (release = ok));
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, code: { a: () => gate } });
  db.upsertTicket(T('x', 'build'));
  // The job holds on its gate, so a tick that waited for it would never return: a generous bound only ends that hang.
  let giveUp;
  const stuck = new Promise(ok => (giveUp = setTimeout(() => ok('blocked'), 30_000)));
  const ticked = await Promise.race([c.tick().then(() => 'returned'), stuck]);
  clearTimeout(giveUp);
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
  let release;
  const gate = new Promise(ok => (release = ok));
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  const c = createController(db, { lanes: LANES, slots: 1, runbooks, ttl: 3000, code: { a: () => gate } });
  db.upsertTicket(T('h', 'build'));
  await c.tick();
  const [runId] = c.live();
  // The step is held open, so the only thing that can move the claim forward is the heartbeat. Wait for it to,
  // however long that takes, instead of judging it against a clock.
  const first = db.run(runId).claim_until;
  await until(() => db.run(runId).claim_until > first);
  assert.equal(await c.tick(), 0, 'a live run is not started again');
  release('ok');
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
  assert.equal((await res.json()).state, 'running', 'the reply is the run as it stands: the controller moves it when it reads the cancel event');
  await c.tick();
  await c.settle();
  assert.equal(db.run(runId).state, 'cancelled');
  assert.equal(db.ticket('c').stage, 'stopped');
  assert.ok(!log().includes('three'));
  assert.equal((await post('/api/runs/nope/cancel')).status, 404);
  // A repeat of a cancel is the same success (cancelRun: a lost response, a retry); a run that ended another way is a conflict.
  const again = await post(`/api/runs/${encodeURIComponent(runId)}/cancel`);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).state, 'cancelled');
  db.upsertTicket(T('d', 'hang'));
  db.startRun({ id: 'd#1', ticket: 'd', job: 'hang' });
  db.moveRun('d#1', ['running'], 'done');
  assert.equal((await post('/api/runs/d%231/cancel')).status, 409);
  db.upsertTicket(T('w', 'hang'));
  db.startRun({ id: 'w#1', ticket: 'w', job: 'hang' });
  db.moveRun('w#1', ['running','waiting'], 'waiting');
  assert.equal((await post('/api/runs/w%231/cancel')).status, 200);
  await c.tick();
  assert.equal(db.run('w#1').state, 'cancelled');
  assert.equal(db.ticket('w').stage, 'stopped');
});

test("an agent's answer over the cap keeps its shape: its long text is cut, its fields and lists stay whole", async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'read', kind: 'code', run: 'read' }] };
  const lines = Array.from({ length: 20 }, (_, i) => ({ line: i + 1, result: 'met' }));
  const answer = { status: 'done', result: 'x'.repeat(50_000), verdict: 'met', lines, branch: 'of/a' };
  let read;
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), cap: 1000, adapters: { agent: { run: async () => answer } }, code: { read: ({ outputs }) => { read = outputs.make; return 'ok'; } } });
  assert.equal(res.state, 'done');
  const out = db.step('r', 'b/make').output;
  assert.equal(out.truncated, true);
  assert.equal(out.bytes, Buffer.byteLength(JSON.stringify(answer)));
  assert.deepEqual(out.cutTexts, ['result']);
  assert.ok(out.result.startsWith('x'.repeat(256)) && out.result.length < 1000 && / \[cut: \d+ more characters\]$/.test(out.result), out.result.slice(-60));
  assert.deepEqual([out.status, out.verdict, out.branch, out.lines], ['done', 'met', 'of/a', lines], 'the data a later step reads is whole');
  assert.deepEqual(read, out, 'the later step reads the same answer');
  assert.equal(db.step('r', 'b/read').output, 'ok');
  // Data alone over the cap is kept whole, with no cut mark; an answer that is no object keeps its first characters and is marked cut.
  const data = await runJob(db, { run: 'r2', runbook, ticket: T('a', 'b'), cap: 1000, adapters: { agent: { run: async () => ({ status: 'done', result: 'short', lines: [...lines, ...lines, ...lines] }) } }, code: { read: () => 'ok' } });
  assert.deepEqual(data.outputs.make, { status: 'done', result: 'short', lines: [...lines, ...lines, ...lines] });
  const text = await runJob(db, { run: 'r3', runbook, ticket: T('a', 'b'), cap: 1000, adapters: { agent: { run: async () => 'y'.repeat(5000) } }, code: { read: () => 'ok' } });
  assert.deepEqual(text.outputs.make, { truncated: true, bytes: 5002, head: 'y'.repeat(1000) });
});

test("a code step's output is never cut: a later step reads its list whole, at any length", async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'big', kind: 'code', run: 'big' }, { id: 'count', kind: 'code', run: 'count' }] };
  const list = Array.from({ length: 5000 }, (_, i) => ({ id: `K-${i}`, title: 'a made-up ticket' }));
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), code: { big: () => list, count: ({ outputs }) => outputs.big.map(k => k.id).length } });
  assert.equal(res.state, 'done');
  assert.ok(JSON.stringify(list).length > 64 * 1024);
  assert.deepEqual(db.step('r', 'b/big').output, list);
  assert.equal(res.outputs.count, 5000);
});

test('a read step whose saved output is cut runs again on a resume; any other cut output stays as it was saved', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'list', kind: 'code', run: 'list' }, { id: 'sent', kind: 'code', run: 'send' }, { id: 'count', kind: 'code', run: 'count' }] };
  const cut = { truncated: true, bytes: 70_000, head: '[{"id":"K-0"},' };
  db.upsertTicket(T('a', 'b'));
  db.startRun({ id: 'r', ticket: 'a', job: 'b' });
  db.setStep('r', 'b/list', 'done', cut);
  db.setStep('r', 'b/sent', 'done', cut);
  let sends = 0;
  const code = { list: Object.assign(() => [{ id: 'K-0' }, { id: 'K-1' }], { reads: true }), send: () => { sends++; return 'sent'; }, count: ({ outputs }) => outputs.list.length };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), code });
  assert.equal(res.state, 'done');
  assert.equal(res.outputs.count, 2, 'the list was read again');
  assert.equal(sends, 0, 'a step that sends is never run a second time');
  assert.deepEqual(db.step('r', 'b/sent').output, cut);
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

// Engine A in its own process: it starts the job, hands it over and exits. Its output goes to a file, because the
// job keeps the inherited output open after A exits (a pipe would never close).
function engineA(dir, file, config, ticket) {
  const out = join(dir, `a-${ticket}.out`), fd = openSync(out, 'w');
  try { execFileSync(process.execPath, ['--no-warnings', HANDOFF, file, ENGINE, config, ticket], { stdio: ['ignore', fd, 'inherit'] }); } finally { closeSync(fd); }
  return JSON.parse(readFileSync(out, 'utf8').trim().split('\n')[0]);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('an update restart hands a running job over: it keeps running, nothing runs twice and nothing waits', async t => {
  const { dir, db, controller, log, file, config } = install(t);
  // Engine A starts the job and exits mid-step, as an update restart does.
  const handed = engineA(dir, file, config, 'u');
  assert.equal(handed.length, 1);
  const [runId] = handed;
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  assert.ok(alive(pid), 'the job outlives the engine that started it');
  assert.equal(db.run(runId).state, 'running');
  // Engine B, on the new version: the job still holds its claim, so B leaves it alone.
  const second = controller();
  assert.equal(await second.tick(), 0);
  assert.deepEqual(second.live(), []);
  writeFileSync(join(dir, 'release'), '');
  await until(() => db.run(runId).state === 'done');
  assert.equal(db.ticket('u').stage, 'done');
  assert.deepEqual(log(), ['one', 'hang', 'three'], 'each step ran once');
  assert.equal(db.step(runId, 'hang/hang').attempts, 1);
});

test('a handed-over job that dies resumes in the new engine, and a cancel stops it', async t => {
  const { dir, db, controller, log, file, config } = install(t);
  const [runId] = engineA(dir, file, config, 'v');
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  // A cancel while no engine holds the job: the job stops itself. The cancel is a committed write, as the app's cancel is, so
  // it touches the wake file the job watches; a raw UPDATE did not, and left the job to its 30-second safety poll on a slow runner.
  assert.ok(db.moveRun(runId, ['running'], 'cancelling'));
  await until(() => !alive(pid), 20_000);
  db.raw.prepare(`UPDATE runs SET state='running', claim_until=0 WHERE id=?`).run(runId); // as if it had died
  writeFileSync(join(dir, 'release'), '');
  const second = controller();
  assert.equal(await second.tick(), 1);
  await second.settle();
  assert.equal(db.run(runId).state, 'done');
  assert.deepEqual(log(), ['one', 'hang', 'hang', 'three']);
});

test('a code step reads its settings from its with block', async () => {
  const db = open(':memory:');
  let seen;
  const runbook = { id: 'b', steps: [{ id: 'r', kind: 'code', run: 'rel', with: { tag: 'v2' } }] };
  await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, code: { rel: ({ step }) => { seen = step.tag; return 'ok'; } } });
  assert.equal(seen, 'v2');
});

test('a cancel also ends the agent a step started in its own process group', async t => {
  // Live 2026-12-08: five cancelled builds kept their agent CLIs running for 30 minutes after the cancel.
  const { dir, db, controller } = install(t);
  db.upsertTicket(T('ag', 'agent'));
  const c = controller();
  await c.tick();
  const [runId] = c.live();
  await until(() => existsSync(join(dir, 'agent-pid')));
  const pid = Number(readFileSync(join(dir, 'agent-pid'), 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive());
  db.raw.prepare(`UPDATE runs SET state='cancelling' WHERE id=?`).run(runId);
  await c.tick();
  await c.settle();
  await until(() => !alive(), 5000);
  assert.equal(db.run(runId).state, 'cancelled');
});

test('run-package-reads-merges-on-named-paths: an agent step gets the merges on the paths its ticket text names', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Fix src/parse.mjs', body: 'See lib/util/ and https://example.invalid/a/b.', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let asked, got;
  const github = { recentMerges: async paths => { asked = paths; return [{ number: 11, title: 'Change the parser' }]; } };
  const agent = { run: async a => { got = a.merges; return { status: 'done' }; } };
  const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };
  await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github } });
  assert.deepEqual(asked, ['src/parse.mjs', 'lib/util/']);
  assert.deepEqual(got, [{ number: 11, title: 'Change the parser' }]);
});

test('a job loads the config the engine validated, not the live file an edit left half written', async t => {
  const { loadConfig, pinConfig } = await import('../src/config.mjs');
  const { dir, config } = install(t);
  writeFileSync(config, JSON.stringify({ paused: true }));
  const good = loadConfig(config);
  const pinned = pinConfig(config, good.text);
  writeFileSync(config, '{ "paused": '); // an editor mid-save
  assert.throws(() => loadConfig(config));
  assert.equal(loadConfig(pinned.path).paused, true);
  assert.equal(pinned.path, pinConfig(config, good.text).path); // same content, same copy
  assert.equal(dirname(pinned.path), dir);
});

test('a CLI boot never deletes the config copy the serving engine still launches jobs with', async t => {
  const { pinConfig, prunePins } = await import('../src/config.mjs');
  const { config } = install(t);
  const old = pinConfig(config, '{"paused":true}');
  const gone = pinConfig(config, '{"paused":false}');
  const aged = new Date(Date.now() - 2 * 3600_000);
  utimesSync(old.path, aged, aged); utimesSync(gone.path, aged, aged);
  pinConfig(config, '{"slots":3}'); // a CLI boot an hour later pins the new text
  assert.ok(existsSync(old.path), 'pinning alone deletes nothing');
  prunePins(config, [old.path]); // the serving engine keeps its own copy
  assert.ok(existsSync(old.path));
  assert.ok(!existsSync(gone.path), 'an old copy no engine uses goes');
});

test('a job whose run was taken over stops, renews nothing and writes no end state', async () => {
  const { executeRun } = await import('../src/runner.mjs');
  const db = open(':memory:');
  let release;
  const gate = new Promise(ok => (release = ok));
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }, { id: 'b', kind: 'code', run: 'b' }] } };
  let ranB = false;
  db.upsertTicket(T('f', 'build'));
  assert.ok(db.startRun({ id: 'r1', ticket: 'f', job: 'build', owner: 'old', ttl: 60_000 }));
  const job = executeRun(db, 'r1', { runbooks, code: { a: () => gate, b: () => { ranB = true; return 'ok'; } } }, { ttl: 3000, beat: 50 });
  await sleep(100);
  // A second controller takes the run over (the first claim lapsed): the epoch moves on.
  db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='r1'`).run();
  assert.ok(db.claim('r1', { owner: 'new', ttl: 60_000 }));
  const until1 = db.run('r1').claim_until;
  await sleep(200); // the old job's heartbeat fires and finds it lost
  assert.equal(db.run('r1').claim_until, until1, 'the old job did not renew the new owner claim');
  release('ok');
  const res = await job;
  assert.equal(res.state, 'lost');
  assert.equal(ranB, false, 'the old job ran no further step');
  assert.equal(db.run('r1').state, 'running', 'the old job did not end the run');
  assert.equal(db.run('r1').owner, 'new');
});

test('a job that lost its run aborts its step in flight and cannot write over the new holder', async () => {
  const { executeRun } = await import('../src/runner.mjs');
  const db = open(':memory:');
  let release, lostCalls = 0;
  const gate = new Promise(ok => (release = ok));
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  db.upsertTicket(T('g', 'build'));
  assert.ok(db.startRun({ id: 'r2', ticket: 'g', job: 'build', owner: 'old', ttl: 60_000 }));
  const job = executeRun(db, 'r2', { runbooks, code: { a: () => gate } }, { ttl: 3000, beat: 50, onLost: () => { lostCalls++; } });
  await sleep(100);
  db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='r2'`).run();
  assert.ok(db.claim('r2', { owner: 'new', ttl: 60_000 }));
  db.setStep('r2', 'build/a', 'running'); // the new holder starts the step again
  await sleep(200);
  assert.equal(lostCalls, 1, 'the job was told to abort its step');
  release('late output of the old job');
  const res = await job;
  assert.equal(res.state, 'lost');
  assert.equal(db.step('r2', 'build/a').state, 'running', 'the old job did not mark the step done');
  assert.equal(db.step('r2', 'build/a').output, null);
});

test('an unclassified network, timeout or 5xx error is transient: the step waits and the run does not fail', async () => {
  const { kindOf } = await import('../src/runner.mjs');
  for (const e of [new Error('linear: HTTP 502'), new TypeError('fetch failed'), Object.assign(new Error('x'), { code: 'ECONNRESET' }),
    Object.assign(new Error('x'), { cause: { code: 'ETIMEDOUT' } }), Object.assign(new Error('timed out'), { name: 'TimeoutError' }), Object.assign(new Error('x'), { status: 503 })])
    assert.equal(kindOf(e), 'transient', String(e.message));
  assert.equal(kindOf(new Error('linear: Entity not found')), 'fatal');
  assert.equal(kindOf(Object.assign(new Error('HTTP 502'), { kind: 'fatal' })), 'fatal');
  const db = open(':memory:');
  const runbook = { id: 'x', steps: [{ id: 'report', kind: 'code', run: 'c' }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('N-1', 'x'), code: { c: () => { throw new Error('linear: HTTP 502'); } } });
  assert.equal(res.state, 'waiting'); assert.equal(res.kind, 'transient');
});

test('a cancel lets the running step finish and record itself before the job ends', async t => {
  const { db, controller, log } = install(t);
  db.upsertTicket(T('k', 'long'));
  const c = controller();
  await c.tick();
  const [runId] = c.live();
  await until(() => log().includes('long-start'));
  db.raw.prepare(`UPDATE runs SET state='cancelling' WHERE id=?`).run(runId);
  await c.tick();
  await c.settle();
  assert.equal(db.run(runId).state, 'cancelled');
  assert.ok(log().includes('long-end'), 'the step was not killed in the middle');
  assert.ok(!log().includes('three'), 'no step starts after the cancel');
  assert.equal(db.raw.prepare(`SELECT count(*) n FROM steps WHERE run=? AND state='running'`).get(runId).n, 0, 'no step is left running');
});

test('a run resumes under the runbook it started with, not the edited live one', async () => {
  const { executeRun } = await import('../src/runner.mjs');
  const db = open(':memory:');
  const old = { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }, { id: 'b', kind: 'code', run: 'b' }] };
  const edited = { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }, { id: 'x', kind: 'code', run: 'x' }, { id: 'b', kind: 'code', run: 'b' }] };
  const ran = [];
  const code = { a: () => (ran.push('a'), 'ok'), b: () => (ran.push('b'), 'ok'), x: () => (ran.push('x'), 'ok') };
  db.upsertTicket(T('f', 'build'));
  assert.ok(db.startRun({ id: 'r1', ticket: 'f', job: 'build', runbook: old }));
  assert.ok(db.run('r1').runbook_hash);
  const res = await executeRun(db, 'r1', { runbooks: { build: edited }, code });
  assert.equal(res.state, 'done');
  assert.deepEqual(ran, ['a', 'b'], 'the run kept its own step list');
  // A run that stored no runbook (made before this) reads the live one.
  db.upsertTicket(T('g', 'build'));
  assert.ok(db.startRun({ id: 'r2', ticket: 'g', job: 'build' }));
  ran.length = 0;
  await executeRun(db, 'r2', { runbooks: { build: edited }, code });
  assert.deepEqual(ran, ['a', 'x', 'b']);
});

test('a workflow run resumes under the child runbooks it started with, not the edited live ones', async () => {
  const { executeRun, bundleOf } = await import('../src/runner.mjs');
  const db = open(':memory:');
  const top = { id: 'ship', steps: [{ id: '1-build', kind: 'workflow', workflow: 'build' }] };
  const child = { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }, { id: 'b', kind: 'code', run: 'b' }] };
  const edited = { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }, { id: 'x', kind: 'code', run: 'x' }, { id: 'b', kind: 'code', run: 'b' }] };
  const ran = [];
  const code = { a: () => (ran.push('a'), 'ok'), b: () => (ran.push('b'), 'ok'), x: () => (ran.push('x'), 'ok') };
  db.upsertTicket(T('f', 'ship'));
  assert.ok(db.startRun({ id: 'r1', ticket: 'f', job: 'ship', runbook: bundleOf({ ship: top, build: child }, 'ship') }));
  // The owner edits the child runbook, then the run resumes.
  const res = await executeRun(db, 'r1', { runbooks: { ship: top, build: edited }, code });
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.deepEqual(ran, ['a', 'b'], 'the child kept its own step list');
  // A child that is deleted does not fail the run.
  db.upsertTicket(T('g', 'ship'));
  assert.ok(db.startRun({ id: 'r2', ticket: 'g', job: 'ship', runbook: bundleOf({ ship: top, build: child }, 'ship') }));
  ran.length = 0;
  const r2 = await executeRun(db, "r2", { runbooks: { ship: top }, code }); assert.equal(r2.state, "done", JSON.stringify(r2));
});

test('an end move from a job that lost its run after its last check moves nothing', async () => {
  const { executeRun } = await import('../src/runner.mjs');
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } };
  db.upsertTicket(T('h', 'build'));
  assert.ok(db.startRun({ id: 'r3', ticket: 'h', job: 'build', owner: 'old', ttl: 60_000 }));
  const epoch0 = db.run('r3').epoch;
  let masked = false; // the job is frozen after its own lost-check: it still sees the epoch it holds
  const seen = { ...db, run: id => { const r = db.run(id); return masked && r ? { ...r, epoch: epoch0 } : r; } };
  const code = { a: () => { db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='r3'`).run(); assert.ok(db.claim('r3', { owner: 'new', ttl: 60_000 })); masked = true; return 'ok'; } };
  await executeRun(seen, 'r3', { runbooks, code }, { ttl: 60_000, beat: 1e6 }).catch(() => {});
  assert.equal(db.run('r3').state, 'running', 'the old job did not end the new holder run');
  assert.equal(db.run('r3').owner, 'new');
});

test('a redo is all or nothing: a cut part-way leaves no instruction and no reset step', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket(T('R-1', 'build'));
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'push', onFail: 'make' }, { id: 'open', kind: 'code', run: 'open' }] };
  const cut = { ...db, setStep: (r, id, st, o, e) => { if (id === 'build/open' && st === 'redo') throw new Error('cut'); return db.setStep(r, id, st, o, e); } };
  const adapters = { agent: { run: async () => ({ status: 'done' }) } };
  const code = { push: async () => { throw new Error('refused'); }, open: async () => 'x' };
  await runJob(cut, { run: 'r4', runbook, ticket: db.ticket('R-1'), code, adapters }).catch(() => {});
  assert.equal(db.entries('R-1', 'instruction').length, 0, 'no redo instruction was kept');
  assert.notEqual(db.step('r4', 'build/make')?.state, 'redo', 'the agent step was not reset alone');
});

test('a redo instruction tells the agent to run only the test files of the files it changed, by path, as its runbook does', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket(T('R-2', 'build'));
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'push', onFail: 'make' }] };
  await runJob(db, { run: 'r5', runbook, ticket: db.ticket('R-2'), code: { push: async () => { throw new Error('refused'); } }, adapters: { agent: { run: async () => ({ status: 'done' }) } } });
  assert.match(db.entries('R-2', 'instruction')[0].body.text, /run only the test files of the files you changed, by path/);
});

test('every write a job makes through its handle is refused once its run was taken over', () => {
  const db = open(':memory:');
  db.upsertTicket(T('z', 'build'));
  assert.ok(db.startRun({ id: 'rz', ticket: 'z', job: 'build', owner: 'old', ttl: 60_000 }));
  const h = db.forRun('rz', db.run('rz').epoch);
  h.noteRun('rz', { cost: 1 }); // the holder writes
  assert.equal(db.run('rz').cost, 1);
  db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='rz'`).run();
  assert.ok(db.claim('rz', { owner: 'new', ttl: 60_000 })); // taken over
  for (const [name, f] of Object.entries({
    noteRun: () => h.noteRun('rz', { cost: 5 }),
    recordInputs: () => h.recordInputs('rz', 's', { command: 'x' }),
    alarm: () => h.alarm({ key: 'k', ticket: 'z', text: 'late' }),
    setIntent: () => h.setIntent('z', 'closed'),
    upsertTicket: () => h.upsertTicket({ id: 'z', source: db.ticket('z').source, title: 'late' }),
    addEntry: () => h.addEntry({ ticket: 'z', kind: 'finding', body: { late: 1 } }),
    tx: () => h.tx(() => db.noteRun('rz', { cost: 7 })),
  })) assert.throws(f, e => e.lost === true, name);
  assert.equal(db.run('rz').cost, 1, 'no late write landed');
  assert.equal(db.alarms('z').length, 0);
  assert.notEqual(db.ticket('z').title, 'late');
});

test('a code step that never answers ends at the step timeout and fails, with no wait to try again', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'c', kind: 'code', run: 'hang' }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), code: { hang: () => new Promise(() => {}) }, policy: { stepTimeout: 50 } });
  assert.equal(res.state, 'failed');
  assert.match(db.step('r', 'b/c').output.error, /step c did not finish within/);
  db.close();
});

test('a wait check that never answers ends at the step timeout and the step waits to try again', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'hang' }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a', 'b'), waits: { hang: () => new Promise(() => {}) }, policy: { stepTimeout: 50 } });
  assert.equal(res.state, 'waiting');
  assert.equal(res.kind, 'transient');
  assert.match(db.step('r', 'b/w').output.error, /did not finish within/);
  db.close();
});

test('an owner cancel on a run being withdrawn makes the stop stick', () => {
  const db = open(':memory:');
  db.upsertTicket(T('wd', 'hang'));
  db.startRun({ id: 'wd#1', ticket: 'wd', job: 'hang' });
  assert.ok(db.moveRun('wd#1', ['running'], 'cancelling', { reason: 'withdrawn' }));
  assert.equal(db.run('wd#1').end_reason, 'withdrawn');
  assert.deepEqual(cancelRun(db, 'wd#1'), { ok: true, state: 'cancelling' });
  assert.equal(db.run('wd#1').end_reason, null);
  assert.ok(db.moveRun('wd#1', ['cancelling'], 'cancelled'));
  assert.equal(db.ticket('wd').stage, 'stopped');
});

test('a cancel that lands after the last check ends the run as cancelled, never waiting, done or failed', () => {
  const db = open(':memory:');
  for (const state of ['waiting', 'done', 'failed']) {
    db.upsertTicket({ id: `c-${state}`, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `c-${state}#1`, ticket: `c-${state}`, job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
    assert.ok(db.moveRun(`c-${state}#1`, ['running'], 'cancelling')); // the cancel lands between the check and the end write
    finishRun(db, `c-${state}#1`, state);
    assert.equal(db.run(`c-${state}#1`).state, 'cancelled', state);
  }
});

test('a blocked agent that gives no recommendation or evidence is told what is missing once, then its step fails', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'B-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const seen = [];
  const bare = () => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which one?' } });
  const agent = { run: async ({ instructions }) => { seen.push(instructions ?? []); throw bare(); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const res = await runJob(db, { run: 'B-1#1', runbook, ticket: db.ticket('B-1'), adapters: { agent } });
  assert.equal(res.state, 'failed');
  assert.match(res.error, /without a recommendation and its evidence/);
  assert.equal(seen.length, 2, 'one retry');
  assert.match(seen[1].join('\n'), /left out a recommendation and its evidence/);
  assert.match(seen[1].join('\n'), /Which one\?/, 'the retry keeps the first question');
  assert.match(res.error, /: Which one\?$/, 'the failure carries the question');
  assert.equal(db.entries('B-1', 'question').length, 0, 'nothing was asked on a default');
});

test('a blocked agent that answers the retry with its recommendation and evidence asks its question', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'B-2', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'B-2#1', ticket: 'B-2', job: 'build' });
  let n = 0;
  const agent = { run: async () => { throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which one?', ...(++n > 1 ? { suggestion: 'A', evidence: 'it is smaller' } : {}) } }); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const res = await runJob(db, { run: 'B-2#1', runbook, ticket: db.ticket('B-2'), adapters: { agent } });
  assert.equal(res.state, 'waiting');
  assert.equal(db.entries('B-2', 'question')[0].body.suggestion, 'A');
});

test('a fault of the whole machine (a credential refused) holds the step with no try charged and never goes back to the agent', async () => {
  const faults = [
    Object.assign(new Error('agent stopped: success: Invalid API key · Please run /login'), { status: 401 }),
    new Error("git push exited 128: fatal: Authentication failed for 'https://github.com/o/r.git/'"),
    new Error("git push exited 128: fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
  ];
  for (const fault of faults) {
    const db = open(':memory:');
    db.upsertTicket(T('N-1', 'x')); db.startRun({ id: 'r', ticket: 'N-1', job: 'x' });
    let agent = 0, passing = false;
    const runbook = { id: 'x', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'push', kind: 'code', run: 'push', retries: 1, onFail: 'make', maxRedo: 2 }] };
    const code = { make: () => { agent++; return 'ok'; }, push: () => { if (!passing) throw fault; return 'pushed'; } };
    let res;
    for (let i = 0; i < 14; i++) {
      res = await runJob(db, { run: 'r', runbook, ticket: db.ticket('N-1'), code });
      assert.equal(res.state, 'waiting', String(fault.message));
      assert.equal(res.kind, 'transient');
    }
    assert.equal(agent, 1, 'the agent is never sent back for a fault of the machine');
    assert.equal(db.step('r', 'x/push').output.tries, 0);
    assert.equal(db.step('r', 'x/push').output.faults, 14);
    passing = true;
    assert.equal((await runJob(db, { run: 'r', runbook, ticket: db.ticket('N-1'), code })).state, 'done');
  }
});

test('a step sent back to its agent twice is still one start: the board watch reports no loop', async () => {
  const { createFaults } = await import('../src/faults.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'Fix it', job: 'build', intent: 'open' });
  db.startRun({ id: 's', ticket: 'S-1', job: 'build' });
  const fatal = o => Object.assign(new Error('agent'), { kind: 'fatal', ...o });
  const ends = [() => { throw fatal({ waiting: { on: [] } }); }, () => { throw fatal({ moved: { repo: 'nowhere' } }); }, () => ({ status: 'done' })];
  let n = 0, seen;
  const adapters = { agent: { run: async () => { if (n === 2) seen = db.step('s', 'build/make').attempts; return ends[n++](); } } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'hold', kind: 'code', run: 'hold' }] };
  let release; const held = new Promise(ok => (release = ok));
  const job = runJob(db, { run: 's', runbook, ticket: db.ticket('S-1'), code: { hold: () => held }, adapters, rules: { repos: ['here'] } });
  while (n < 3) await new Promise(ok => setTimeout(ok, 5));
  assert.equal(seen, 1, 'two send-backs are no new start');
  const sent = [];
  const faults = createFaults({ send: (e, p) => { sent.push(p.kind); return { sent: 1 }; }, home: tmpdir() });
  await faults.watch(db, { paused: true });
  assert.deepEqual(sent.filter(k => k === 'loop'), []);
  release(true);
  assert.equal((await job).state, 'done');
});

test('an agent step on the other machine outlives its own limit until the job service stops the job there; a local one ends at it', async () => {
  // Live, 2026-12-22: a canary step of 6 minutes on the other machine was cut here at 6 minutes and 10 seconds, so its job was
  // cancelled ("cancelled by the caller") before the job service could stop it at its limit; the run went back there instead of
  // going on here from the saved edits.
  const slow = { limitMs: () => 50, run: ({ signal }) => new Promise((ok, no) => { const t = setTimeout(() => ok({ status: 'done', result: 'ok' }), 300); signal.addEventListener('abort', () => { clearTimeout(t); no(new Error('stopped here at the limit')); }); }) };
  const runbook = { id: 'b', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const far = open(':memory:');
  far.kv('place:r', 'remote');
  const res = await runJob(far, { run: 'r', runbook, ticket: T('a', 'b'), adapters: { agent: slow }, policy: { killGrace: 1 } });
  assert.equal(res.state, 'done', far.step('r', 'b/make').output?.error);
  far.close();
  const here = open(':memory:');
  const local = await runJob(here, { run: 'r', runbook, ticket: T('a', 'b'), adapters: { agent: slow }, policy: { killGrace: 1 } });
  assert.notEqual(local.state, 'done');
  assert.match(here.step('r', 'b/make').output.error, /stopped here at the limit/);
  here.close();
});
