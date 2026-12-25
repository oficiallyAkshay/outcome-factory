// The steps of many jobs ask GitHub about main once, not once each (src/main-reads.mjs, src/spread.mjs): the files of a commit, the
// repository's record, and the time runs go on after a limit. What decides a merge is never answered from what was kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { holdTransient } from '../src/runner.mjs';
import { spreadAt, SPREAD_MS } from '../src/spread.mjs';

const CHILD = new URL('./fixtures/main-reads-child.mjs', import.meta.url).pathname;
const child = (db, log, what, n) => new Promise((resolve, reject) => execFile(process.execPath, [CHILD, db, log, what, String(n)], (e, out, err) => e ? reject(new Error(`${e.message}\n${err}`)) : resolve(out.trim())));
const calls = log => readFileSync(log, 'utf8').split('\n').filter(Boolean);
function dir() { const d = mkdtempSync(join(tmpdir(), 'main-reads-')); const log = join(d, 'calls.log'); writeFileSync(log, ''); return { d, db: join(d, 'of.db'), log }; }

test('20 pull requests that share a file with main read each commit of main once, in separate processes', async () => {
  const { d, db, log } = dir();
  try {
    open(db).close();
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => child(db, log, 'clash', i + 1)));
    for (const o of out) assert.deepEqual(JSON.parse(o), { file: 'shared.txt', pr: 5 });
    const reads = calls(log).filter(c => /^api repos\/o\/r\/commits\/c\d\d$/.test(c));
    assert.ok(reads.length >= 20, `the commits were read ${reads.length} times`);
    assert.equal(new Set(reads).size, reads.length, `a commit was read twice: ${reads.length} reads for ${new Set(reads).size} commits`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a commit is read from the stored files when a later process asks, and rows older than 30 days go', async () => {
  const { d, db, log } = dir();
  try {
    await child(db, log, 'clash', 1);
    const before = calls(log).length;
    assert.deepEqual(JSON.parse(await child(db, log, 'clash', 2)), { file: 'shared.txt', pr: 5 });
    assert.equal(calls(log).filter(c => /\/commits\/c\d\d$/.test(c)).length, calls(log).slice(0, before).filter(c => /\/commits\/c\d\d$/.test(c)).length);
    let t = Date.now();
    const h = open(db, { now: () => t });
    assert.ok(h.commitFiles('o/r', 'c05'));
    t += 31 * 86_400_000;
    h.commitFilesPut('o/r', 'zz', ['a'], 'm');
    assert.equal(h.commitFiles('o/r', 'c05'), null);
    h.close();
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('two processes that ask for the same main fact in the same minute make one call', async () => {
  const { d, db, log } = dir();
  try {
    open(db).close();
    const out = await Promise.all([child(db, log, 'record', 1), child(db, log, 'record', 2)]);
    assert.deepEqual(out, ['"public"', '"public"']);
    assert.equal(calls(log).filter(c => c === 'api repos/o/r').length, 1);
    await child(db, log, 'record', 3);
    assert.equal(calls(log).filter(c => c === 'api repos/o/r').length, 1, 'a third ask inside the minute read GitHub again');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a shared fact older than a minute is read again, and a fault stores nothing', async () => {
  const { mainReads } = await import('../src/main-reads.mjs');
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t }), m = mainReads(db);
  let n = 0;
  assert.equal(await m.shared('k', async () => ++n), 1);
  t += 59_000;
  assert.equal(await m.shared('k', async () => ++n), 1);
  t += 2_000;
  assert.equal(await m.shared('k', async () => ++n), 2);
  await assert.rejects(m.shared('j', async () => { throw new Error('refused'); }), /refused/);
  assert.equal(await m.shared('j', async () => 'ok'), 'ok');
});

test('the head and the checks of a pull request are read from GitHub each time, never from what was kept', async () => {
  const { d, db, log } = dir();
  try {
    open(db).close();
    await child(db, log, 'pr', 1);
    await child(db, log, 'pr', 1);
    assert.equal(calls(log).filter(c => /^pr view 1 /.test(c)).length, 2);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('40 runs that wait for the same limit reset do not all start in the same minute', () => {
  const db = open(':memory:', { now: () => 1_000_000_000_000 });
  const reset = 1_000_000_000_000 + 600_000;
  const at = [];
  for (let i = 0; i < 40; i++) {
    const run = `OSS-${i}#1`;
    db.startRun({ id: run, ticket: `OSS-${i}`, job: 'build' });
    const e = Object.assign(new Error('GitHub API rate limit low'), { rateLimited: true, github: true, retryAt: reset });
    at.push(holdTransient(db, { run, sid: 'build/push', prior: null, e }).retryAt);
  }
  assert.ok(at.every(t => t >= reset && t < reset + SPREAD_MS));
  const minutes = new Set(at.map(t => Math.floor(t / 60_000)));
  assert.ok(minutes.size >= 6, `the 40 runs start in ${minutes.size} minutes`);
  assert.equal(spreadAt(reset, 'a'), spreadAt(reset, 'a'), 'a run keeps its own time at each look');
});

test('a retry time that is no GitHub limit is not moved', () => {
  const db = open(':memory:', { now: () => 1_000_000_000_000 });
  db.startRun({ id: 'x#1', ticket: 'x', job: 'build' });
  const e = Object.assign(new Error('the main is red'), { retryAt: 1_000_000_300_000 });
  assert.equal(holdTransient(db, { run: 'x#1', sid: 'build/merge', prior: null, e }).retryAt, 1_000_000_300_000);
});
