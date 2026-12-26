// A Railway cell with no recorded commit (adapters/agent/railway.mjs) counts as older and behind when an image is known good: it takes
// no new run and stops when its run ends. A cell that refuses a repository the engine's list holds is the same, and the ticket runs on
// another cell, with no mark that keeps it here (adapters/agent/cells.mjs farLost). With no upload, cells stay as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTree } from '../adapters/exec.mjs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells, freeCell, takeCell, placeRun, farLost } from '../src/place.mjs';
import { WANT, CELL } from '../src/burst.mjs';
import { cellGone } from '../adapters/agent/cells.mjs';
import { PLACE, HERE } from '../adapters/agent/remote.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const git = (repo, ...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Made Up', '-c', `user.email=${['made-up', 'example.invalid'].join('@')}`, ...a], { encoding: 'utf8' });
function madeUp() {
  const dir = mkdtempSync(join(tmpdir(), 'of-nocommit-test-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'svc'));
  writeFileSync(join(dir, 'svc/a.txt'), 'a');
  writeFileSync(join(dir, 'Dockerfile'), 'FROM node\nCOPY svc /app\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'made up');
  return dir;
}
const noRef = (db, id) => { const { ref, ...c } = JSON.parse(db.kv(`${CELL}${id}`)); db.kv(`${CELL}${id}`, JSON.stringify(c)); };
const busy = (db, run, ticket) => { db.upsertTicket({ id: ticket, source: 'test', job: 'build', repo: 'priv' }); assert.ok(db.startRun({ id: run, ticket, job: 'build', lane: 'x', owner: 'me' })); assert.ok(takeCell(db, run)); };

test('a busy cell with no recorded commit takes no new run and stops when its run ends', async () => {
  const s = await standIn(), dir = madeUp();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upload: { repo: dir, ref: 'main', paths: ['svc'] } }, vaults: ['Builds'], reader: async () => TOKEN, run: async (cmd, args, o) => cmd === 'railway' ? '' : runTree(cmd, args, o), wait: 1, now: w.now });
    db.kv(WANT, 1); await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    db.kv(WANT, 0);
    const [old] = burstCells(db);
    assert.ok(old.ref, 'the cell came up on a commit, which is now the good image');
    noRef(db, old.id);
    busy(db, 'B1#1', 'B1');
    tick(30_000); await p.tick(db, burst);
    const c = burstCells(db).find(x => x.id === old.id);
    assert.equal(c.older, true); assert.equal(c.behind, true);
    assert.equal(c.state, 'up', 'its run goes on');
    assert.equal(freeCell(db), null, 'and no new run takes it');
    db.runsIn = () => []; // its run ended
    db.kvDelete(`${PLACE}B1#1`);
    tick(30_000); await p.tick(db, burst);
    assert.ok(!burstCells(db).some(x => x.id === old.id && x.state === 'up'), 'stopped as soon as its run ended');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an older cell whose run only waits stops, so a new cell can start; one that holds background work stays', async () => {
  const s = await standIn(), dir = madeUp();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upload: { repo: dir, ref: 'main', paths: ['svc'] } }, vaults: ['Builds'], reader: async () => TOKEN, run: async (cmd, args, o) => cmd === 'railway' ? '' : runTree(cmd, args, o), wait: 1, now: w.now });
    db.kv(WANT, 2); await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    db.kv(WANT, 0);
    const cells = burstCells(db).filter(c => c.state === 'up');
    assert.equal(cells.length, 2);
    for (const id of ['B1', 'B2']) busy(db, `${id}#1`, id);
    for (const [i, id] of ['B1', 'B2'].entries()) {
      db.setStep(`${id}#1`, 's', 'waiting', i ? { look: { background: true }, until: { kind: 'time', at: db.now() + 3_600_000 } } : { until: { kind: 'time', at: db.now() + 3_600_000 } });
      assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    }
    const at = id => db.kv(`${PLACE}${id}#1`).slice('burst:'.length);
    const up = id => burstCells(db).some(c => c.id === id && c.state === 'up');
    const plain = at('B1'), background = at('B2');
    assert.notEqual(plain, background);
    tick(30_000); await p.tick(db, burst);
    assert.ok(up(plain) && up(background), 'a cell on the newest commit is kept for its waiting run');
    noRef(db, plain); noRef(db, background);
    tick(30_000); await p.tick(db, burst);
    assert.ok(!up(plain), 'the older cell stops while its run waits');
    assert.ok(cellGone(db, 'B1#1'), 'and the run is placed again when it goes on');
    assert.ok(up(background), 'a cell that holds background work stays until its look');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a cell with no commit stays as before when there is no upload', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, now: w.now });
    db.kv(WANT, 1); await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    db.kv(WANT, 0);
    const [c0] = burstCells(db);
    assert.equal(c0.ref, undefined);
    tick(30_000); await p.tick(db, burst);
    const c = burstCells(db)[0];
    assert.ok(!c.older && !c.behind);
    assert.equal(freeCell(db)?.id, c0.id);
  } finally { await s.close(); }
});

test('a ticket one cell refuses for its repository runs on another cell, with no mark that keeps it here', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 600 }), { db, burst, tick } = w;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, now: w.now });
    db.kv(WANT, 2); await p.tick(db, burst); tick(30_000); await p.tick(db, burst);
    db.kv(WANT, 0);
    busy(db, 'B1#1', 'B1');
    const first = db.kv(`${PLACE}B1#1`).slice('burst:'.length);
    const back = farLost(db, 'B1#1', Object.assign(new Error('refused'), { remoteDown: true, refused: 'priv: repo must be one of: a, b' }), 300);
    assert.equal(back.remote, true);
    assert.equal(db.kvKeys(HERE).length, 0, 'no mark keeps the ticket here');
    const c = burstCells(db).find(x => x.id === first);
    assert.ok(c.older && c.behind && c.run === null);
    assert.ok(takeCell(db, 'B1#1'));
    assert.notEqual(db.kv(`${PLACE}B1#1`), `burst:${first}`, 'the ticket runs on the other cell');
    // The same refusal from the other machine keeps this run here with the refusal's words, and never the ticket.
    db.kv(`${PLACE}B1#1`, 'remote');
    farLost(db, 'B1#1', Object.assign(new Error('refused'), { remoteDown: true, refused: 'repo must be one of: a, b' }), 300);
    assert.deepEqual([db.kv(`${PLACE}B1#1`), db.kv('stayswhy:B1#1'), db.kvKeys(HERE).length], ['here', 'its job was refused: repo must be one of: a, b', 0]);
  } finally { await s.close(); }
});
