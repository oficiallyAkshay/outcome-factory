// The image of a Railway cell (adapters/agent/railway.mjs): the engine uploads every path the Dockerfile copies, so a new COPY line
// needs no change of the setting; three failed starts in a row raise one alarm with the build's error line and slow the starts; a
// failed build leaves new cells on the last image that started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { railwayCells, copiedPaths } from '../adapters/agent/railway.mjs';
import { runTree } from '../adapters/exec.mjs';
import { burstCells, freeCell, cellView } from '../src/place.mjs';
import { WANT } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const git = (repo, ...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Made Up', '-c', `user.email=${['made-up', 'example.invalid'].join('@')}`, ...a], { encoding: 'utf8' });
// A made-up repository: each commit writes the files of one call (a path -> text).
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'of-image-test-'));
  git(dir, 'init', '-q', '-b', 'main');
  return { dir, commit(files) { for (const [f, t] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), t); } git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'made up'); } };
}
const tree = d => readdirSync(d, { recursive: true }).filter(f => statSync(join(d, f)).isFile()).sort();
// `railway up` is a stand-in that records the files of the folder it was run in; git and tar are real.
function harness(r, s, extra = {}) {
  const uploads = [], lines = [];
  const run = async (cmd, args, o) => cmd === 'railway' ? (uploads.push(tree(o.cwd)), '') : runTree(cmd, args, o);
  const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upload: { repo: r.dir, ref: 'main', paths: ['svc'] } }, vaults: ['Builds'], reader: async () => TOKEN, run, wait: 1, log: l => lines.push(l), ...extra });
  return { p, uploads, lines };
}

// The cell holds a running run (its place names it).
function busy(db, cell, run = 'run-1') {
  db.kv(`place:${run}`, `burst:${cell}`);
  const was = db.runsIn.bind(db);
  db.runsIn = state => state === 'running' ? [{ id: run }] : was(state);
  return () => { db.runsIn = was; db.kvDelete(`place:${run}`); };
}

test('copiedPaths reads COPY and ADD lines, and skips what is not in the build context', () => {
  const text = ['FROM node:22 AS build', 'COPY --chown=1:1 core/modules/github-pool ./core/modules/github-pool', 'COPY --from=build /out /app', 'ADD a.txt b.txt /x',
    'COPY ["c.json", "d/", "/y/"]', 'COPY https://example.invalid/f /z', 'COPY $SRC /w', 'RUN echo COPY not-a-line', 'copy e \\', '  /v'].join('\n');
  assert.deepEqual(copiedPaths(text), ['core/modules/github-pool', 'a.txt', 'b.txt', 'c.json', 'd/', 'e']);
});

test('a Dockerfile that names a new folder is uploaded with it, with no change to the setting', async () => {
  const s = await standIn(), r = repo();
  try {
    r.commit({ 'svc/a.txt': 'a', 'Dockerfile': 'FROM node\nCOPY svc /app/svc\n', 'core/modules/github-pool/index.js': 'x', 'core/other/b.js': 'y' });
    const { db, burst } = world();
    const { p, uploads } = harness(r, s);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(uploads[0], ['Dockerfile', 'svc/a.txt'], 'the setting paths and the Dockerfile only');
    r.commit({ 'Dockerfile': 'FROM node\nCOPY svc /app/svc\nCOPY core/modules/github-pool /app/core/modules/github-pool\n' });
    db.kv(WANT, 2);
    await p.tick(db, burst);
    assert.deepEqual(uploads[1], ['Dockerfile', 'core/modules/github-pool/index.js', 'svc/a.txt'], 'the new COPY line brings its folder, and no other');
  } finally { await s.close(); rmSync(r.dir, { recursive: true, force: true }); }
});

test('three failed starts raise one alarm with the build error line, and the next start waits', async () => {
  const s = await standIn(), r = repo();
  try {
    r.commit({ 'svc/a.txt': 'a', 'Dockerfile': 'FROM node\nCOPY svc /app\n' });
    const { db, burst, tick } = world();
    const { p } = harness(r, s);
    s.failed = true;
    s.logs = [{ message: 'Step 4/9 : COPY core/modules/github-pool /app', severity: 'info' }, { message: 'COPY failed: file not found: core/modules/github-pool', severity: 'error' }, { message: 'build ended', severity: 'info' }];
    db.kv(WANT, 1);
    const alarms = () => db.alarms().filter(a => a.key === 'burst:railway:failing');
    for (let i = 0; i < 4; i++) { await p.tick(db, burst); tick(30_000); }
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 3, 'three starts failed');
    assert.equal(alarms().length, 1, 'one alarm');
    assert.match(alarms()[0].text, /3 Railway cells in a row failed to start: it did not start \(FAILED: COPY failed: file not found: core\/modules\/github-pool\)/);
    assert.equal(db.alarms().length, 1, 'and no other alarm');
    assert.equal(s.ops('cellStart'), 3, 'the next start waits 1 minute: this tick is 30 seconds after the third failure');
    tick(31_000);
    s.failed = false;
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 4, 'after the wait it starts');
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => c.state), ['up']);
    assert.equal(alarms().length, 0, 'the alarm clears when a cell is up');
  } finally { await s.close(); rmSync(r.dir, { recursive: true, force: true }); }
});

test('a path the image names that is not in the ref fails the start with that path before a copy is made', async () => {
  const s = await standIn(), r = repo();
  try {
    r.commit({ 'svc/a.txt': 'a', 'Dockerfile': 'FROM node\nCOPY core/modules/missing /app\n' });
    const { db, burst } = world();
    const { p, lines } = harness(r, s);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 0, 'no copy of the service is made');
    assert.ok(lines.some(l => /core\/modules\/missing/.test(l) && /not at [0-9a-f]{40}/.test(l)), lines.join('\n'));
    assert.match(db.kv('burst:railway:fail'), /core\/modules\/missing/);
  } finally { await s.close(); rmSync(r.dir, { recursive: true, force: true }); }
});

test('a failed build on a new ref leaves new cells on the last image that started', async () => {
  const s = await standIn(), r = repo();
  try {
    r.commit({ 'svc/a.txt': 'a', 'Dockerfile': 'FROM node\nCOPY svc /app\n' });
    const { db, burst, tick } = world();
    const { p, uploads, lines } = harness(r, s);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => c.state), ['up'], 'the image of the first ref started');
    // A new ref whose build fails on Railway: the cell that used it is dropped, and the next cell is on the first ref.
    // The first cell holds a run, so it stays (an idle cell on an older commit is replaced, see below).
    const end = busy(db, burstCells(db)[0].id);
    r.commit({ 'svc/b.txt': 'b' });
    s.failed = true;
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(uploads[1], ['Dockerfile', 'svc/a.txt', 'svc/b.txt'], 'the new ref goes first');
    tick(30_000);
    s.failed = false;
    await p.tick(db, burst);
    assert.deepEqual(uploads[2], ['Dockerfile', 'svc/a.txt'], 'the cell after the failed build uses the last good ref');
    // A new ref the image cannot be made from at all: the start goes on the last good ref at once.
    r.commit({ 'Dockerfile': 'FROM node\nCOPY svc /app\nCOPY gone /app/gone\n' });
    tick(60_000);
    db.kv(WANT, 2);
    await p.tick(db, burst);
    assert.deepEqual(uploads[3], ['Dockerfile', 'svc/a.txt'], 'the missing folder leaves the cell on the last good ref');
    assert.ok(lines.some(l => /uses the last image that started/.test(l)), lines.join('\n'));
    assert.equal(db.alarms().filter(a => a.key === 'burst:railway:failing').length, 0, 'two failures are not an alarm');
  } finally { await s.close(); rmSync(r.dir, { recursive: true, force: true }); }
});

// A remote with its own commits and a clone of it: the clone's origin/main is behind until a fetch.
function remoteRepo() {
  const origin = repo(), clone = mkdtempSync(join(tmpdir(), 'of-clone-test-'));
  origin.commit({ 'svc/a.txt': 'a', 'Dockerfile': 'FROM node\nCOPY svc /app\n' });
  git(clone, 'clone', '-q', origin.dir, '.');
  return { origin, clone, cleanup() { rmSync(origin.dir, { recursive: true, force: true }); rmSync(clone, { recursive: true, force: true }); } };
}
function remoteHarness(clone, s, extra = {}) { // extra.now: the test's clock, for the once a minute fetch
  const uploads = [], lines = [];
  const run = async (cmd, args, o) => cmd === 'railway' ? (uploads.push(tree(o.cwd)), '') : runTree(cmd, args, o);
  const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upload: { repo: clone, ref: 'origin/main', paths: ['svc'] } }, vaults: ['Builds'], reader: async () => TOKEN, run, wait: 1, log: l => lines.push(l), ...extra });
  return { p, uploads, lines };
}

test('a commit that is only on the remote is in the next cell\'s upload', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    r.origin.commit({ 'svc/new.txt': 'n' });
    const { db, burst } = world();
    const { p, uploads } = remoteHarness(r.clone, s);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(uploads[0], ['Dockerfile', 'svc/a.txt', 'svc/new.txt']);
  } finally { await s.close(); r.cleanup(); }
});

test('a failed fetch is said in the log and the cell starts on the commit that is there', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    git(r.clone, 'remote', 'set-url', 'origin', '/made/up/missing');
    const { db, burst } = world();
    const { p, uploads, lines } = remoteHarness(r.clone, s);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(uploads[0], ['Dockerfile', 'svc/a.txt']);
    assert.ok(lines.some(l => /git fetch of origin failed/.test(l)), lines.join('\n'));
  } finally { await s.close(); r.cleanup(); }
});

test('an idle cell on an older commit is replaced and a busy one is left until its job ends', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const { p } = remoteHarness(r.clone, s, { now: w.now });
    db.kv(WANT, 2);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const [a, b] = burstCells(db).map(c => c.id);
    assert.equal(burstCells(db).length, 2);
    assert.ok(burstCells(db).every(c => c.ref));
    r.origin.commit({ 'svc/new.txt': 'n' });
    // cell a holds a running run
    db.kv(`place:run-1`, `burst:${a}`);
    db.kvDelete('place:run-1');
    const end = busy(db, a);
    tick(120_000);
    await p.tick(db, burst); // fetch within the minute: head reads the new commit
    const states = () => Object.fromEntries(burstCells(db).map(c => [c.id, c.state]));
    assert.equal(states()[a], 'up', 'the busy cell is left');
    assert.notEqual(states()[b], 'up', 'the idle cell is stopped');
    tick(30_000);
    await p.tick(db, burst);
    assert.equal(states()[a], 'up', 'the busy cell is still left');
    end();
    tick(30_000);
    await p.tick(db, burst);
    assert.equal(states()[a], undefined, 'its job ended: it is replaced');
  } finally { await s.close(); r.cleanup(); }
});

test('a cell on an older commit takes no new run while a newer build is good, and /api/cells shows its commit', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const { p } = remoteHarness(r.clone, s, { now: w.now });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const old = burstCells(db)[0];
    assert.equal(freeCell(db)?.id, old.id);
    // the busy old cell: a newer image is good
    const end = busy(db, old.id);
    r.origin.commit({ 'svc/new.txt': 'n' });
    db.kv(WANT, 1);
    tick(120_000);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const cells = burstCells(db);
    const fresh = cells.find(c => c.id !== old.id);
    assert.ok(fresh && fresh.ref !== old.ref);
    end();
    assert.equal(freeCell(db)?.id, fresh.id, 'only the newer cell takes the run');
    const view = cellView(db, { remote: null, total: 4, burst }).burstCells;
    assert.deepEqual(view.map(v => [v.commit === cells.find(c => c.id === v.cell).ref, v.latest]).sort(), [[true, false], [true, true]]);
  } finally { await s.close(); r.cleanup(); }
});

test('with every cell busy and work waiting, one old cell takes no new run, so the first cell on a newer version can start', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    const w = world({ idleMinutes: 600, cells: 2, maxCells: 2 }), { db, burst, tick } = w;
    const { p } = remoteHarness(r.clone, s, { now: w.now });
    db.kv(WANT, 2);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const old = burstCells(db);
    assert.equal(old.length, 2);
    for (const [i, c] of old.entries()) db.kv(`place:run-${i}`, `burst:${c.id}`);
    const was = db.runsIn.bind(db);
    db.runsIn = state => state === 'running' ? old.map((_, i) => ({ id: `run-${i}` })) : was(state);
    const closed = () => burstCells(db).filter(c => c.older).map(c => c.id);
    assert.deepEqual(closed(), [], 'no newer version: both take runs');
    r.origin.commit({ 'svc/new.txt': 'n' });
    tick(120_000);
    await p.tick(db, burst);
    const first = closed();
    assert.equal(first.length, 1, 'one cell only');
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(closed(), first, 'the same one on the next tick');
    assert.equal(burstCells(db).filter(c => c.state === 'up').length, 2, 'no running job is stopped');
    // its job ends while work waits: nothing takes it, and the new cell comes
    db.kvDelete(`place:run-${old.findIndex(c => c.id === first[0])}`);
    db.kv(WANT, 1);
    assert.equal(freeCell(db), null, 'the free old cell is not given out');
    for (let i = 0; i < 4; i++) { tick(30_000); await p.tick(db, burst); }
    const fresh = burstCells(db).find(c => !old.some(o => o.id === c.id));
    assert.ok(fresh && fresh.ref !== old[0].ref, 'a cell on the newer version started');
    assert.equal(burstCells(db).find(c => c.id === first[0]), undefined);
  } finally { await s.close(); r.cleanup(); }
});

test('a failed build on the newer commit stops no cell of the last good one', async () => {
  const s = await standIn(), r = remoteRepo();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const { p } = remoteHarness(r.clone, s, { now: w.now });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const good = burstCells(db)[0];
    const end = busy(db, good.id);
    r.origin.commit({ 'svc/new.txt': 'n' });
    s.failed = true;
    db.kv(WANT, 2);
    tick(120_000);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    end();
    tick(30_000);
    await p.tick(db, burst);
    const img = JSON.parse(db.kv('burst:image'));
    assert.ok(img.bad && img.good === good.ref, 'the new commit is bad');
    assert.equal(burstCells(db).find(c => c.id === good.id)?.state, 'up', 'the good cell is not stopped');
    assert.equal(freeCell(db)?.id, good.id, 'and it still takes runs');
  } finally { await s.close(); r.cleanup(); }
});
