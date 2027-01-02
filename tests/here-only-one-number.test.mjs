// `slots check --here-only` prints one number: the proof of "This Mac runs only what must" reads its output as that number.
// The run lines come only with --list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { failPlace } from '../adapters/agent/cells.mjs';
import { recordRoute, noteFall } from '../src/route-order.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

test('the here-only check prints one number alone, and its run lines only with --list', t => {
  const home = mkdtempSync(join(tmpdir(), 'of-here-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  const run = args => execFileSync(process.execPath, [bin, ...args], { cwd: home, env, encoding: 'utf8' });
  run(['init']);
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.setStep('p1#1', 'design/draw', 'running');
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: 'local', could: ['burst', 'remote', 'local'] });
  db.close();
  assert.match(run(['slots', 'check', '--here-only', '--hours', '24']), /^\d+\n$/);
  const listed = run(['slots', 'check', '--here-only', '--list']).trim().split('\n');
  assert.equal(listed.length, 2);
  assert.match(listed[0], /^p1 design\/draw start at /);
  assert.match(listed[1], /^\d+$/);
});

test('a run that fell here after the Production Mac refused it is in the number, with its reason in the list', t => {
  const home = mkdtempSync(join(tmpdir(), 'of-fall-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  const run = args => execFileSync(process.execPath, [bin, ...args], { cwd: home, env, encoding: 'utf8' });
  run(['init']);
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  const remote = { slots: 1, has: { here: [], other: [], cells: [] } };
  failPlace(db, 'p1#1', 'the job service refused the branch', remote, { at: 'other' });
  assert.equal(noteFall(db, { run: 'p1#1', ticket: 'p1', step: 'design/draw', remote }), true);
  db.close();
  assert.equal(run(['slots', 'check', '--here-only', '--hours', '24']), '1\n');
  const listed = run(['slots', 'check', '--here-only', '--list']).trim().split('\n');
  assert.equal(listed.length, 2);
  assert.match(listed[0], /^p1 design\/draw fall at .*\(the job service refused the branch\)$/);
});

import { needsHere } from '../src/place.mjs';

const fell = (t, why) => {
  const home = mkdtempSync(join(tmpdir(), 'of-must-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  const run = args => execFileSync(process.execPath, [bin, ...args], { cwd: home, env, encoding: 'utf8' });
  run(['init']);
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  const remote = { slots: 1, has: { here: [], other: [], cells: [] } };
  failPlace(db, 'p1#1', why, remote, { at: 'other' });
  noteFall(db, { run: 'p1#1', ticket: 'p1', step: 'design/draw', remote });
  db.close();
  return run;
};

test('a run that fell here because the step needs this machine is not counted and is listed with its reason', t => {
  const why = 'the step is needs-this-machine';
  const run = fell(t, why);
  assert.equal(needsHere(why), 'needs-this-machine');
  assert.equal(run(['slots', 'check', '--here-only', '--hours', '24']), '0\n');
  assert.match(run(['slots', 'check', '--here-only', '--list']), /must run here, not counted \(needs-this-machine\)/);
});

for (const [name, why] of [
  ['pictures the outbound screen stops', '2 edited file(s) hold text the outbound screen stops, so they stay on this machine'],
  ['a rewritten branch', 'the push was refused: the job rewrote the branch'],
  ['a signed-out browser', 'the job failed with browser-signed-out'],
  ['a browser that is down', 'browser-down: owner-chrome-pid-changed'],
]) test(`a run that fell here for ${name} is still counted: a remote place could host it`, t => {
  const run = fell(t, why);
  assert.equal(needsHere(why), null);
  assert.equal(run(['slots', 'check', '--here-only', '--hours', '24']), '1\n');
});

test('a run whose step another place could host is still counted', t => {
  const run = fell(t, 'the job service is busy');
  assert.equal(needsHere('the job service is busy'), null);
  assert.equal(run(['slots', 'check', '--here-only', '--hours', '24']), '1\n');
});

import { spawnSync } from 'node:child_process';
import { cellsKey, farKey, homeKey } from '../adapters/hosts.mjs';

test('each counted run prints on stderr with the slot state of the other places, and stdout stays one number', t => {
  const home = mkdtempSync(join(tmpdir(), 'of-seen-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  execFileSync(process.execPath, [bin, 'init'], { cwd: home, env });
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.setStep('p1#1', 'design/draw', 'running');
  const seen = { [cellsKey()]: { up: true, free: 2, host: true }, [farKey()]: { up: false, free: 0, host: false } };
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: homeKey(), could: [cellsKey(), homeKey()], seen });
  db.close();
  const r = spawnSync(process.execPath, [bin, 'slots', 'check', '--here-only', '--hours', '24'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(r.stdout, '1\n');
  assert.match(r.stderr, /^p1 design\/draw start at .*\[Railway up, free 2, able to host; Production Mac down, full, not able to host\]\n$/);
});

test('a run recorded before the slot state was kept says so', t => {
  const home = mkdtempSync(join(tmpdir(), 'of-unseen-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  execFileSync(process.execPath, [bin, 'init'], { cwd: home, env });
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: homeKey(), could: [cellsKey(), homeKey()] });
  db.close();
  const r = spawnSync(process.execPath, [bin, 'slots', 'check', '--here-only', '--hours', '24'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(r.stdout, '1\n');
  assert.match(r.stderr, /\[no slot state recorded\]/);
});
