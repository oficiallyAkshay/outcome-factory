// A fault report names the cause code, the listed error words and the failing place in our own code, never the detector's place
// and never any part of an error's message; the allowlist refuses what it does not list (engine_fault and app_fault).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { ALLOWLIST, buildEvent } from '../src/telemetry.mjs';
import { createFaults, THRESHOLDS, ROOT } from '../src/faults.mjs';
import { bundleOf } from '../src/runner.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const PRIVATE = 'secret plan of Pat Example at the usual place';
const opts = { installId: ID, version: '0.3.0', os: '22.13.0' };
const codes = Object.keys(JSON.parse(await import('node:fs').then(f => f.readFileSync(new URL('../src/fault-codes.json', import.meta.url), 'utf8'))).codes);

function launch() {
  const home = mkdtempSync(join(tmpdir(), 'of-cause-'));
  const consentFile = join(home, 'consent.json');
  writeFileSync(consentFile, JSON.stringify({ usage: true, install_id: ID }));
  const bodies = [];
  const fetch = async (u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  const faults = createFaults({ home, sendOpts: { consentFile, key: 'phc_test', fetch, isTest: true }, appVersion: '1.4.0' });
  return { faults, home, events: () => bodies.map(b => b.batch[0].properties) };
}

function loopedBoard(record, why = 'retry') {
  const db = open(':memory:');
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'github.push' }] };
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  if (record) db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/make:1', body: record });
  db.setStep('S-1#1', 'build/make', 'running');
  for (let i = 0; i < THRESHOLDS.loop.repeats; i++) db.startedStep('S-1#1', 'build/make', why);
  return db;
}

test('a loop report names the cause code and the failing step\'s file and line, never the detector', async () => {
  const { faults, events } = launch();
  const db = loopedBoard({ code: 'branch-parted', thrown: true, place: { file: 'src/git.mjs', line: 42, function: 'pushBranch' }, error_name: 'error', error_code: 'enoent', error: PRIVATE });
  await faults.watch(db, {});
  const [p] = events();
  assert.deepEqual([p.kind, p.cause, p.origin, p.file, p.line, p.function, p.error_name, p.error_code], ['loop', 'branch-parted', 'ours', 'src/git.mjs', 42, 'pushBranch', 'error', 'enoent']);
  assert.notEqual(p.file, 'src/faults.mjs');
  assert.ok(!JSON.stringify(p).includes('Pat Example') && !JSON.stringify(p).includes('usual place'));
  assert.doesNotThrow(() => buildEvent('engine_fault', Object.fromEntries(Object.entries(p).filter(([k]) => k in ALLOWLIST.events.engine_fault.fields)), opts));
});

test('a loop of send-backs names the send-back word and origin none, with no place', async () => {
  const { faults, events } = launch();
  await faults.watch(loopedBoard(null, 'send-back'), {});
  const [p] = events();
  assert.deepEqual([p.kind, p.cause, p.origin, p.file], ['loop', 'send-back', 'none', undefined]);
});

test('idle and slow send origin none and no place', async () => {
  const { faults, events } = launch();
  await faults.slow(10 ** 9);
  const [p] = events();
  assert.deepEqual([p.kind, p.origin, p.file, p.line, p.function], ['slow', 'none', undefined, undefined, undefined]);
});

test('uncaught and connect reports carry listed words and an origin, never the message', async () => {
  const { faults, events } = launch();
  const frame = file => `    at fn (${join(ROOT, file)}:7:3)`;
  const mk = (stack, extra) => Object.assign(new Error(PRIVATE), { stack: `Error: ${PRIVATE}\n${stack}`, ...extra });
  await faults.uncaught(mk('    at x (node_modules/dep/index.js:1:1)', { name: 'TypeError', code: 'ENOENT' }));
  await faults.uncaught(mk(frame('src/api.mjs'), { name: 'URIError' }));
  await faults.uncaught(Object.assign(new Error(PRIVATE), { stack: PRIVATE }));
  await faults.connect('linear', 99, mk(frame('adapters/tracker/linear.mjs'), { name: 'Error', code: 'ECONNRESET' }));
  const got = events();
  assert.deepEqual(got.map(p => [p.kind, p.origin, p.error_name, p.error_code, p.file]), [
    ['uncaught', 'outside', 'typeerror', 'enoent', undefined],
    ['uncaught', 'ours', 'urierror', undefined, 'src/api.mjs'],
    ['uncaught', 'unplaced', 'error', undefined, undefined],
    ['connect', 'ours', 'error', 'econnreset', 'adapters/tracker/linear.mjs'],
  ]);
  assert.ok(!JSON.stringify(got).includes('Pat Example'));
});

test('the crash marker keeps the error words and the origin, never the message', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-crash-'));
  const f = createFaults({ home });
  f.crashed(Object.assign(new Error(PRIVATE), { name: 'RangeError', code: 'EPIPE', stack: `RangeError: ${PRIVATE}\n    at run (${join(ROOT, 'src/api.mjs')}:9:1)` }));
  const m = JSON.parse(await import('node:fs').then(x => x.readFileSync(join(home, 'crash-marker.json'), 'utf8')));
  assert.deepEqual([m.error_name, m.error_code, m.origin, m.file, m.line], ['rangeerror', 'epipe', 'ours', 'src/api.mjs', 9]);
  assert.ok(!JSON.stringify(m).includes('Pat Example'));
});

test('the allowlist refuses an engine_fault or app_fault with a field or a word that is not listed', () => {
  for (const [ev, base] of [['engine_fault', { kind: 'loop', cause: 'loop' }], ['app_fault', { kind: 'crash', cause: 'unknown' }]]) {
    if (ev === 'engine_fault') assert.throws(() => buildEvent(ev, { ...base, cause: 'unknown', origin: 'none' }, opts), /unknown/);
    else assert.doesNotThrow(() => buildEvent(ev, { ...base, cause: 'unknown', origin: 'none' }, opts), ev);
    for (const bad of [{ cause: 'made up reason' }, { cause: 'not-a-code' }, { origin: 'elsewhere' }, { error_name: 'jos-error' }, { error_code: 'e_private' }, { message: PRIVATE }, { stack: 'at x' }, { path: 'a/b' }]) {
      assert.throws(() => buildEvent(ev, { ...base, ...bad }, opts), /allowlist|refused/, `${ev} ${JSON.stringify(bad)}`);
    }
  }
  assert.throws(() => buildEvent('app_fault', { kind: 'crash', cause: 'unknown', file: 'src/engine.mjs' }, opts), /refused/, 'an engine file is no app file');
  assert.throws(() => buildEvent('app_fault', { kind: 'crash', cause: 'unknown', file: 'mac/../etc/x.swift' }, opts), /refused/);
  assert.throws(() => buildEvent('app_fault', { kind: 'crash', cause: 'unknown', file: 'x/mac/Main.swift' }, opts), /refused/);
  assert.doesNotThrow(() => buildEvent('app_fault', { kind: 'onboarding', file: 'mac/Setup.swift', line: 4, function: 'Onboarding.stepOpened', step: 'connect', error_name: 'error', cause: 'unknown', origin: 'ours' }, opts));
  assert.doesNotThrow(() => buildEvent('app_fault', { kind: 'uncaught', cause: 'unknown', file: 'web/views/status.js', line: 9, function: 'render' }, opts));
});

test('the cause words are the codes of the fault list plus the send-back words, and the app list adds one word for each app-only kind', () => {
  const f = ALLOWLIST.events.engine_fault.fields, a = ALLOWLIST.events.app_fault.fields;
  assert.deepEqual(f.cause.values, codes);
  const appOnly = ['shown', 'onboarding', 'engine_crash', 'engine_exit', 'node', 'start', 'port', 'missing', 'update'];
  assert.deepEqual(a.cause.values, [...f.cause.values, ...appOnly], 'cause');
  for (const k of ['origin', 'error_name', 'error_code']) assert.deepEqual(a[k].values, f[k].values, k);
});
