// The start check (src/start-check.mjs, docs/reference/start-check.md): off with no setting, a pass kept for 10 minutes, a failure never
// kept, one record for each ask, the streak command, and the engine's answer to a machine that refused a job for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startCheck, recordRemote, readRecords, passingStreak, forgetKept, TTL_MS } from '../src/start-check.mjs';
import { open } from '../src/db.mjs';
import { farLost } from '../adapters/agent/cells.mjs';

const folder = () => mkdtempSync(join(tmpdir(), 'of-start-check-'));
const rows = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

test('with no setting a job starts as before and nothing is recorded', async () => {
  forgetKept();
  const file = join(folder(), 'r.jsonl');
  const got = await startCheck({ command: '', machine: 'mac-a', file, run: () => assert.fail('no command runs') });
  assert.equal(got.ok, true);
  assert.throws(() => readFileSync(file));
});

test('a failing check refuses the start and is asked again at the next job', async () => {
  forgetKept();
  const file = join(folder(), 'r.jsonl');
  let runs = 0;
  const run = async () => { runs++; return { code: 1, text: 'guard is off' }; };
  const a = await startCheck({ command: 'guard-ready', machine: 'mac-a', version: '1.2.3', file, run });
  const b = await startCheck({ command: 'guard-ready', machine: 'mac-a', version: '1.2.3', file, run });
  assert.equal(a.ok, false);
  assert.match(a.reason, /^the start check failed on mac-a: exit 1, guard is off/);
  assert.equal(b.ok, false);
  assert.equal(runs, 2);
  assert.deepEqual(rows(file).map(r => [r.machine, r.version, r.passed]), [['mac-a', '1.2.3', false], ['mac-a', '1.2.3', false]]);
});

test('a pass is kept for 10 minutes on the same machine only, and every ask leaves a record', async () => {
  forgetKept();
  const file = join(folder(), 'r.jsonl');
  let runs = 0, t = 1_000_000;
  const run = async () => { runs++; return { code: 0, text: '' }; };
  const ask = machine => startCheck({ command: 'guard-ready', machine, file, run, now: () => t });
  await ask('mac-a'); await ask('mac-a'); await ask('mac-b');
  assert.equal(runs, 2);
  t += TTL_MS + 1;
  await ask('mac-a');
  assert.equal(runs, 3);
  assert.deepEqual(rows(file).map(r => r.cached), [false, true, false, false]);
  assert.equal(passingStreak(readRecords(file)), 4);
});

test('the streak counts the newest starts in a row and the command fails on a file it cannot read', () => {
  const dir = folder(), file = join(dir, 'r.jsonl');
  const line = (at, passed) => JSON.stringify({ at, machine: 'm', version: null, passed });
  writeFileSync(file, [line(1, false), line(2, true), line(3, true)].join('\n') + '\n');
  assert.equal(passingStreak(readRecords(file)), 2);
  const cli = spawnSync(process.execPath, ['bin/of.mjs', 'start-checks', file], { encoding: 'utf8' });
  assert.equal(cli.stdout.trim(), '2');
  assert.equal(cli.status, 0);
  writeFileSync(file, 'not a record\n');
  assert.equal(spawnSync(process.execPath, ['bin/of.mjs', 'start-checks', file], { encoding: 'utf8' }).status, 1);
  assert.equal(spawnSync(process.execPath, ['bin/of.mjs', 'start-checks', join(dir, 'missing')], { encoding: 'utf8' }).status, 1);
});

test('a job refused for a failed check places the ticket again and raises one alarm for the machine', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'priv' });
  const e = Object.assign(new Error('the other machine took no job'), { remoteDown: true, reason: 'this cell cannot take a job: the start check failed on mac-b: exit 1, guard is off' });
  const file = join(folder(), 'r.jsonl');
  const out = farLost(db, 'T-1#1', e, 60, { startChecks: file });
  assert.deepEqual(rows(file).map(r => [r.machine, r.passed]), [['mac-b', false]]);
  assert.equal(out.kind, 'transient');
  assert.equal(out.lacked, undefined);
  const alarms = db.alarms().filter(a => a.key.startsWith('engine:start-check:'));
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].key, 'engine:start-check:mac-b');
  assert.match(alarms[0].text, /mac-b/);
  assert.match(alarms[0].text, /guard is off/);
  assert.equal(db.alarmed('engine:remote-down').count, 0);
  farLost(db, 'T-1#1', e, 60);
  assert.equal(db.alarms().filter(a => a.key.startsWith('engine:start-check:')).length, 1);
});

test('the command prints 0 and exits 0 when no job has started with the check set, and reads the engine file once there is one', () => {
  const dir = folder(), config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], port: 1 }));
  const cli = () => spawnSync(process.execPath, ['--no-warnings', 'bin/of.mjs', 'start-checks', '--config', config], { encoding: 'utf8', env: { ...process.env, OF_HOME: dir, OF_PORT: '' } });
  const none = cli();
  assert.equal(none.status, 0);
  assert.equal(none.stdout.trim(), '0');
  writeFileSync(join(dir, 'start-checks.jsonl'), `${JSON.stringify({ at: 1, machine: 'm', version: null, passed: true })}\n`);
  assert.equal(cli().stdout.trim(), '1');
});

test('a start on another machine adds a record with that machine name and its result', () => {
  const file = join(folder(), 'r.jsonl');
  assert.equal(recordRemote({ machine: 'cell-1', passed: true, file }), true);
  assert.equal(recordRemote({ machine: 'mac-b', passed: false, reason: 'guard is off', file }), true);
  assert.deepEqual(rows(file).map(r => [r.machine, r.passed]), [['cell-1', true], ['mac-b', false]]);
  assert.equal(passingStreak(readRecords(file)), 0);
  assert.equal(recordRemote({ machine: 'cell-1', passed: true, file: null }), false);
});
