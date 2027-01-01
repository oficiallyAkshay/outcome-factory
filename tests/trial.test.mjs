import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { trialGuard, versionOf, CHANGES, OWN_FILES, READERS, DAY_MS } from '../src/trial.mjs';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-test-'));
  writeFileSync(join(dir, 'own.mjs'), 'one');
  const own = Object.fromEntries(CHANGES.map(c => [c, ['own.mjs']]));
  let t = 1_000_000, alarms = [];
  const g = trialGuard({ file: join(dir, 'trial.json'), root: dir, own, now: () => t, alarm: a => alarms.push(a) });
  return { dir, g, alarms, own, tick: ms => { t += ms; } };
}
const pass = { checks: 5, mismatches: 0 };

test('a switch with no record, a failed record or a stale record stays off', () => {
  const { dir, g } = setup();
  assert.throws(() => g.turnOn('jobs'), /stays off/);
  g.record('jobs', { checks: 5, mismatches: 1 });
  assert.throws(() => g.turnOn('jobs'), /stays off/);
  g.record('jobs', { checks: 0, mismatches: 0 });
  assert.throws(() => g.turnOn('jobs'), /stays off/);
  g.record('jobs', pass);
  writeFileSync(join(dir, 'own.mjs'), 'two'); // the change's own files moved: the record is stale
  assert.throws(() => g.turnOn('jobs'), /stays off/);
  assert.equal(g.active('jobs'), false);
});

test('an update that leaves the own files keeps the record; one that touches them runs the quick trial and falls back if it fails', async () => {
  const { dir, own, g } = setup();
  g.record('changes', pass); g.turnOn('changes');
  const again = trialGuard({ file: join(dir, 'trial.json'), root: dir, own }); // a new engine process, same files
  assert.equal(await again.decide('changes', async () => { throw new Error('must not run'); }), 'new');
  writeFileSync(join(dir, 'own.mjs'), 'changed');
  assert.equal(again.valid('changes'), false);
  assert.equal(await again.decide('changes', async () => ({ checks: 3, mismatches: 2 })), 'old');
  assert.equal(again.active('changes'), false);
  g.record('changes', pass); g.turnOn('changes');
  writeFileSync(join(dir, 'own.mjs'), 'changed again');
  assert.equal(await again.decide('changes', async () => ({ checks: 3, mismatches: 0 })), 'new');
});

test('a fault after the switch puts the old way back at once and raises one alarm', () => {
  const { g, alarms } = setup();
  g.record('changes', pass); g.turnOn('changes');
  assert.equal(g.active('changes'), true);
  g.fault('changes', new Error('boom')); g.fault('changes', new Error('boom again'));
  assert.equal(g.active('changes'), false);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].key, 'trial:changes');
});

test('an owner override turns a change off, never on without a passed record', () => {
  const { g } = setup();
  assert.throws(() => g.override('jobs', 'on'), /only turn a change off/);
  g.record('jobs', pass); g.turnOn('jobs');
  g.override('jobs', 'off');
  assert.equal(g.active('jobs'), false);
  assert.throws(() => g.turnOn('jobs'), /owner turned it off/);
  g.override('jobs', null);
  g.turnOn('jobs');
  assert.equal(g.active('jobs'), true);
});

test('check prints 1 only when on, valid and every reading of 24 hours is clean; a planted bad reading gives 0; none is an error', () => {
  const { g, tick } = setup();
  assert.equal(g.check('changes'), 0); // off
  g.record('changes', pass); g.turnOn('changes');
  assert.throws(() => g.check('changes'), /no live reading/);
  g.reading('changes', READERS.changes({ differences: 0 }));
  assert.equal(g.check('changes'), 1);
  g.reading('changes', READERS.changes({ differences: 2 }));
  assert.equal(g.check('changes'), 0);
  tick(DAY_MS + 1); // the bad reading is older than 24 hours; no reading is left
  assert.throws(() => g.check('changes'), /no live reading/);
  assert.throws(() => g.check('nope'), /unknown change "nope"/);
});

test('each change gives its own reading', () => {
  assert.equal(READERS.jobs({ leftOutServers: 0, missingToolFailures: 1 }).ok, false);
});

test('unproved counts the changes that are on without a valid record', () => {
  const { dir, g } = setup();
  assert.equal(g.unproved(), 0);
  g.record('jobs', pass); g.turnOn('jobs'); g.record('changes', pass); g.turnOn('changes');
  assert.equal(g.unproved(), 0);
  writeFileSync(join(dir, 'own.mjs'), 'moved');
  assert.equal(g.unproved(), 2);
});

test('the trial runs on a copy and never writes the live board', async () => {
  const { dir, g } = setup();
  const board = join(dir, 'board'); mkdirSync(board); writeFileSync(join(board, 'a.txt'), 'live');
  let seen;
  await g.trial(board, async copy => { seen = copy; writeFileSync(join(copy, 'a.txt'), 'trial'); writeFileSync(join(copy, 'new.txt'), 'x'); });
  assert.notEqual(seen, board);
  assert.equal(readFileSync(join(board, 'a.txt'), 'utf8'), 'live');
  assert.equal(spawnSync('test', ['-e', join(board, 'new.txt')]).status, 1);
});

test('the command prints the number alone, and an error with no number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-cli-'));
  try {
    writeFileSync(join(dir, 'outcome-factory.json'), '{}');
    const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
    const run = (...a) => spawnSync(process.execPath, [bin, ...a, '--config', join(dir, 'outcome-factory.json')], { encoding: 'utf8' });
    const u = run('trial', 'check', '--unproved');
    assert.equal(u.stdout, '0\n', u.stderr);
    const off = run('trial', 'check', 'jobs');
    assert.equal(off.stdout, '0\n', off.stderr);
    const bad = run('trial', 'check', 'nope');
    assert.equal(bad.stdout, ''); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /unknown change/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the jobs record stays valid when the rest of the agent adapter changes', async () => {
  const { OWN_FILES, versionOf } = await import('../src/trial.mjs');
  const { denyArgs } = await import('../adapters/agent/deny.mjs');
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.ok(OWN_FILES.jobs.every(f => !/cli\.mjs|stream\.mjs|presets\.mjs/.test(f)), 'the jobs version hashes only the lighter-start code');
  const dir = mkdtempSync(join(tmpdir(), 'trial-own-'));
  try {
    mkdirSync(join(dir, 'adapters/agent'), { recursive: true }); mkdirSync(join(dir, 'src'), { recursive: true });
    for (const f of [...OWN_FILES.jobs, 'adapters/agent/cli.mjs']) writeFileSync(join(dir, f), readFileSync(join(root, f)));
    const before = versionOf('jobs', dir);
    writeFileSync(join(dir, 'adapters/agent/cli.mjs'), '// an unrelated change to the adapter');
    assert.equal(versionOf('jobs', dir), before);
    writeFileSync(join(dir, 'adapters/agent/deny.mjs'), '// the lighter start itself changed');
    assert.notEqual(versionOf('jobs', dir), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(denyArgs({ settings: '--settings' }, ['drive', ' ']), ['--settings', '{"deniedMcpServers":[{"serverName":"drive"}]}']);
  assert.deepEqual(denyArgs({}, ['drive']), []);
});

test('a version is the same from any root path that holds the same files', () => {
  const a = mkdtempSync(join(tmpdir(), 'of-ver-a-')), b = mkdtempSync(join(tmpdir(), 'of-ver-b-'));
  for (const d of [a, b]) { mkdirSync(join(d, 'src'), { recursive: true }); mkdirSync(join(d, 'adapters/agent'), { recursive: true }); writeFileSync(join(d, 'src/trial-jobs.mjs'), 'x'); writeFileSync(join(d, 'adapters/agent/deny.mjs'), 'y'); }
  assert.equal(versionOf('jobs', a), versionOf('jobs', b));
  assert.equal(versionOf('jobs', a), versionOf('jobs', relative(process.cwd(), a)));
  writeFileSync(join(b, 'src/trial-jobs.mjs'), 'z');
  assert.notEqual(versionOf('jobs', a), versionOf('jobs', b));
});

test('only the changes the engine uses have a switch', () => {
  assert.deepEqual(CHANGES, ['jobs', 'changes', 'reader', 'light-window', 'sleep']);
  assert.deepEqual(Object.keys(READERS), CHANGES);
  assert.deepEqual(Object.keys(OWN_FILES), CHANGES);
});

test('clean each readings join into a counted row; the rest of a burst share a place; old rows go after a day', () => {
  const { dir, g, tick } = setup(), read = c => JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))[c].readings;
  for (let i = 0; i < 5; i++) { g.reading('changes', { ok: true, each: true }); tick(1); }
  assert.deepEqual(read('changes'), [{ ok: true, detail: '', at: 1_000_004, from: 1_000_000, n: 5 }]);
  g.reading('changes', { ok: true }); // a burst never takes the place of a counted row
  assert.equal(read('changes').length, 2);
  for (let i = 0; i < 3; i++) g.reading('jobs', { ok: true });
  assert.equal(read('jobs').length, 1);
  for (let i = 0; i < 3; i++) g.reading('reader', { ok: true, each: true });
  assert.equal(read('reader').length, 3, 'the proof counts the reader one by one');
  tick(DAY_MS - 1); g.reading('changes', { ok: true, each: true });
  tick(2); g.reading('changes', { ok: true, each: true });
  assert.deepEqual(read('changes').map(r => r.n), [2], 'the rows older than a day went, the newer joined');
});

test('1,000 clean each readings in 10 minutes make few rows that count them all, and a bad one between stays', () => {
  const { dir, g, tick } = setup();
  for (let i = 0; i < 1000; i++) { if (i === 500) g.reading('changes', { ok: false, detail: 'x', each: true }); g.reading('changes', { ok: true, detail: 'x', each: true }); tick(600); }
  const rows = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8')).changes.readings;
  assert.ok(rows.length <= 3, `${rows.length} rows`);
  assert.equal(rows.filter(r => r.ok).reduce((n, r) => n + (r.n ?? 1), 0), 1000);
  assert.deepEqual(rows.map(r => r.ok), [true, false, true]);
});

test('an old file of 50,000 rows folds at the next each reading of that change', () => {
  const { dir, g } = setup(), file = join(dir, 'trial.json');
  const old = Array.from({ length: 50_000 }, (_, i) => ({ ok: i !== 25_000, detail: 'x', at: 1_000_000 - 50_000 + i }));
  writeFileSync(file, JSON.stringify({ changes: { on: false, record: null, override: null, readings: old }, reader: { on: false, record: null, override: null, readings: old.slice(0, 3) } }, null, 2));
  g.reading('changes', { ok: true, detail: 'x', each: true });
  const s = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(s.changes.readings.map(r => [r.ok, r.n ?? 1]), [[true, 25_000], [false, 1], [true, 25_000]]);
  assert.equal(s.reader.readings.length, 3);
  assert.ok(readFileSync(file).length < 1000);
});

test('a write by another process and a replaced file are seen at once', () => {
  const { dir, g } = setup(), file = join(dir, 'trial.json');
  g.record('jobs', pass); g.turnOn('jobs');
  assert.equal(g.active('jobs'), true);
  const src = new URL('../src/trial.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { trialGuard } from ${JSON.stringify(src)}; trialGuard({ file: ${JSON.stringify(file)} }).turnOff('jobs');`]);
  assert.equal(g.active('jobs'), false);
  const s = JSON.parse(readFileSync(file, 'utf8')); s.jobs.on = true;
  writeFileSync(`${file}.new`, JSON.stringify(s)); renameSync(`${file}.new`, file);
  assert.equal(g.active('jobs'), true);
  rmSync(file);
  assert.equal(g.active('jobs'), false);
});

test('what entry() and record() return is a copy: changing it changes nothing', () => {
  const { dir, g } = setup(), steps = ['a'];
  const record = g.record('jobs', { ...pass, steps }); g.turnOn('jobs'); g.reading('jobs', { ok: true });
  const e = g.entry('jobs');
  e.on = false; e.override = 'off'; e.record.result = 'failed'; e.readings.length = 0; record.result = 'failed'; steps.push('b');
  assert.equal(g.check('jobs'), 1);
  assert.deepEqual(g.entry('jobs').record.steps, ['a']);
  g.entry('changes').on = true;
  assert.equal(g.entry('changes').on, false);
  rmSync(dir, { recursive: true, force: true });
});

test('touching an own file makes valid() false at once', () => {
  const { dir, g } = setup();
  g.record('jobs', pass);
  assert.equal(g.valid('jobs'), true);
  writeFileSync(join(dir, 'own.mjs'), 'changed');
  assert.equal(g.valid('jobs'), false);
});

test('a change a fault switched off is tried again at the next start, and is on again after a pass', async () => {
  const { dir, g, own, tick } = setup();
  g.record('changes', pass); g.turnOn('changes');
  g.fault('changes', new Error('boom'));
  assert.equal(g.active('changes'), false);
  const again = trialGuard({ file: join(dir, 'trial.json'), root: dir, own, now: () => 1_000_000 }); // a new engine process, same files
  assert.equal(await again.decide('changes', async () => { throw new Error('decide never tries a switched-off change'); }), 'old');
  assert.equal(await again.revive('changes', async () => ({ checks: 4, mismatches: 1 })), 'old');
  assert.equal(again.active('changes'), false);
  assert.equal(await again.revive('changes', async () => { throw new Error('a failed record rests a day'); }), 'old');
  tick(DAY_MS + 1);
  const later = trialGuard({ file: join(dir, 'trial.json'), root: dir, own, now: () => 1_000_000 + DAY_MS + 1 });
  assert.equal(await later.revive('changes', async () => ({ checks: 4, mismatches: 0 })), 'new');
  assert.equal(later.active('changes'), true);
  assert.equal(await later.revive('changes', async () => { throw new Error('already on'); }), 'new');
});

test('an owner off is never revived', async () => {
  const { g } = setup();
  g.record('changes', pass); g.override('changes', 'off');
  assert.equal(await g.revive('changes', async () => { throw new Error('must not run'); }), 'old');
});

test('a trial a database lock failed rests two minutes, not a day, and then switches the change on', async () => {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { retryLocked } = await import('../src/front-watch.mjs');
  let t = 1_000_000;
  const file = join(mkdtempSync(join(tmpdir(), 'lockrest-')), 'trial.json');
  const g = trialGuard({ file, now: () => t });
  g.register();
  assert.equal(await g.revive('changes', async () => { throw new Error('SQLITE_BUSY: database is locked'); }), 'old');
  assert.equal(g.entry('changes').override, null);
  assert.equal(g.rests('changes'), true);
  t += 60_000;
  assert.equal(await retryLocked({ guard: g, trials: { changes: async () => ({ checks: 4, mismatches: 0 }) } }), null, 'still resting');
  t += 120_000;
  const cleared = [];
  assert.equal(await retryLocked({ guard: g, trials: { changes: async () => ({ checks: 4, mismatches: 0 }) }, clear: k => cleared.push(k) }), 'changes');
  assert.equal(g.active('changes'), true);
  assert.deepEqual(cleared, ['trial:changes']);
  // a real failure still rests a day
  const h = trialGuard({ file: join(mkdtempSync(join(tmpdir(), 'lockrest-')), 'trial.json'), now: () => t });
  await h.revive('changes', async () => ({ checks: 4, mismatches: 1 }));
  t += 600_000;
  assert.equal(h.rests('changes'), true);
});

test('a trial a database lock failed leaves a reader that is on and passed on, and a lock at once after a fault comes back within seconds', async () => {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { reviveOff } = await import('../src/front-watch.mjs');
  let t = 1_000_000;
  const g = trialGuard({ file: join(mkdtempSync(join(tmpdir(), 'lockon-')), 'trial.json'), now: () => t });
  g.register();
  g.record('reader', pass); g.turnOn('reader');
  // a later trial (an update, a start) fails on a lock: the reader keeps answering, its passed record stands
  g.record('reader', { checks: 0, mismatches: 0, lock: true, error: 'database is locked' });
  assert.equal(g.active('reader'), true);
  assert.equal(g.entry('reader').record.result, 'passed');
  // a reader a lock switched off in an older engine (failed record with lock, off) is switched on again after the rest, and its alarm ends
  const h = trialGuard({ file: join(mkdtempSync(join(tmpdir(), 'lockon-')), 'trial.json'), now: () => t });
  h.register(); h.record('reader', pass); h.turnOn('reader'); h.turnOff('reader');
  h.record('reader', { checks: 0, mismatches: 0, lock: true });
  assert.equal(h.entry('reader').record.result, 'passed');
  const cleared = [];
  assert.deepEqual(reviveOff({ guard: h, clear: k => cleared.push(k) }), ['reader']);
  assert.equal(h.active('reader'), true);
  // an alarm left behind by a change that is on ends at the next look
  const again = [];
  reviveOff({ guard: h, clear: k => again.push(k) });
  assert.ok(again.includes('trial:reader'));
});
