// A run that waits for its own background work keeps its Railway cell until its look (at most 2 hours); a run that waits for
// anything else lets the cell stop; a cell lost anyway resumes the run at once with a prompt that says the work ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells, freeCell, cellView } from '../src/place.mjs';
import { backgroundOn } from '../adapters/agent/cells.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { WANT } from '../src/burst.mjs';
import { lookCame, BACKGROUND_MAX_MS } from '../src/look-again.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const provider = s => railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10 }, vaults: ['Builds'], reader: async () => TOKEN, log: () => {} });
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent' }] };

// A cell that is up and idle, and a run that waits at its step for a look in `minutes`, placed on that cell.
async function rig(background, minutes = 90) {
  const s = await standIn(), w = world(), p = provider(s);
  w.db.kv(WANT, 1);
  await p.tick(w.db, w.burst);
  w.tick(30_000);
  await p.tick(w.db, w.burst);
  const cell = burstCells(w.db)[0].id;
  w.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'priv' });
  assert.ok(w.db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
  const look = { n: 1, reason: 'a collector runs', ...(background && { background: true }) };
  w.db.setStep('T-1#1', 'build/make', 'waiting', { look, until: { kind: 'time', at: w.db.now() + minutes * 60_000 } });
  assert.ok(w.db.moveRun('T-1#1', ['running'], 'waiting'));
  w.db.kv(`${PLACE}T-1#1`, `burst:${cell}`);
  return { s, ...w, p, cell };
}

test('a cell whose run waits for its own background work is not stopped by the idle rule before the look', async () => {
  const { s, db, burst, tick, p, cell } = await rig(true);
  try {
    tick(burst.idleMinutes * 60_000 * 2);
    db.kv(WANT, 0);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => c.id), [cell], 'the cell stays up');
    assert.equal(freeCell(db), null, 'it is in use: no other run takes it');
    const v = cellView(db, { remote: null, total: 4, burst: { maxCells: 4, cells: 4 } });
    assert.match(v.burstCells[0].why, /background work of T-1#1/, 'the card says why it is up');
    // Past the look the hold ends, and the idle rule stops the cell.
    tick(2 * 3600_000);
    assert.deepEqual(backgroundOn(db, cell), []);
    await p.tick(db, burst);
    tick(burst.idleMinutes * 60_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db), [], 'after the look is due the cell is idle and stops');
  } finally { await s.close(); }
});

test('a run that waits for a merge or a time with no background work still lets its cell stop', async () => {
  const { s, db, burst, tick, p } = await rig(false);
  try {
    db.kv(WANT, 0);
    tick(burst.idleMinutes * 60_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db), [], 'the idle cell stops');
  } finally { await s.close(); }
});

test('a lost cell resumes a run that waits for background work at once, and the prompt says the work ended', async () => {
  const { s, db, burst, tick, p, now } = await rig(true, 100);
  try {
    s.services.get('svc-1').status = 'FAILED'; // the machine goes down
    tick(61_000);
    const at = now();
    await p.tick(db, burst);
    const out = db.runSteps('T-1#1').find(x => x.id === 'build/make').output;
    assert.equal(out.look.lost, true);
    assert.ok(out.until.at <= at + 1000 && out.until.at < at + 100 * 60_000, 'the look is due now, not in 100 minutes');
    assert.match(lookCame(out.look), /background work was lost[^]*ended/i);
    assert.equal(BACKGROUND_MAX_MS, 2 * 3600_000);
  } finally { await s.close(); }
});
