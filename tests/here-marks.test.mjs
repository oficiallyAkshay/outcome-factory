// The old holds (rows an earlier version wrote): each stays until the next step of its ticket starts, and none is let go in bulk.
// `slots holds` lists them, and the needs steps gave, and changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { HERE, NOCELL, remoteOf } from '../adapters/agent/remote.mjs';
import { HEREMETA } from '../adapters/agent/here.mjs';
import { recordNeed } from '../src/needs.mjs';
import { placeRun, cellView, burstOk } from '../src/place.mjs';
import { slotHolds, slotHoldsText } from '../src/slot-holds.mjs';

const T = id => ({ id, source: 'test', job: 'build', repo: 'r', title: id, intent: 'open' });
const remote = remoteOf({ cmd: ['x'], slots: 9, repos: ['r'] });
const place = (db, id) => placeRun(db, db.ticket(id), { remote, total: 12 });
const rig = (path = ':memory:') => { let t = 1000; return open(path, { now: () => ++t }); };
const REFUSED = 'its job runner refused the step (web: the job service rejected the job: repo must be one of alpha)';

test('an old hold stays until the next step of its ticket starts; the other holds stay', () => {
  const db = rig();
  for (const id of ['A', 'B', 'C']) { db.upsertTicket(T(id)); db.kv(`${HERE}${id}`, REFUSED); }
  db.kv(`${HEREMETA}B`, JSON.stringify({ kind: 'runner', thing: 'r', step: 'build', at: 5, engine: '1' }));
  for (const id of ['A', 'B']) { db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); db.setStep(`${id}#1`, 'build', 'running'); }
  for (let i = 0; i < 3; i++) for (const id of ['A', 'B', 'C']) assert.equal(place(db, id), 'local', `${id}: no update and no time lets it go`);
  db.setStep('A#1', 'check', 'running');
  assert.equal(place(db, 'A'), 'remote', 'its next step');
  assert.deepEqual([db.kv(`${HERE}A`), db.kv(`${HEREMETA}A`)], [null, null]);
  assert.deepEqual([place(db, 'B'), place(db, 'C')], ['local', 'local']);
  db.setStep('B#1', 'check', 'running');
  assert.equal(place(db, 'B'), 'remote');
});

test('an old hold off the Railway cells goes the same way', () => {
  const db = rig();
  db.upsertTicket(T('A')); db.kv(`${NOCELL}A`, 'no browser there');
  assert.equal(place(db, 'A'), 'remote');
  assert.equal(burstOk(db, db.ticket('A'), remote), false);
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' }); db.setStep('A#1', 'build', 'running');
  place(db, 'A');
  assert.equal(burstOk(db, db.ticket('A'), remote), true);
});

test('GET /api/cells counts the held tickets by the need, and an old hold gives its whole reason, not a repository', () => {
  const db = rig();
  for (const id of ['A', 'B']) db.upsertTicket(T(id));
  db.kv(`${HERE}A`, REFUSED); db.kv(`${HEREMETA}A`, JSON.stringify({ kind: 'runner', thing: 'r', step: 'build', at: 5 }));
  recordNeed(db, 'B', ['gpu'], { why: 'it draws', step: 'make' });
  const v = cellView(db, { remote, total: 12 });
  assert.deepEqual(v.keptHere, { gpu: 1, 'old:runner': 1 });
  assert.deepEqual(v.pinned['old:runner'], [{ ticket: 'A', lacks: REFUSED, step: 'build', since: 5 }]);
  assert.deepEqual(v.pinned.gpu.map(x => [x.ticket, x.lacks, x.step]), [['B', 'gpu', 'make']]);
});

test('slots holds prints each held ticket with its need and full reason, and writes nothing', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-holds-')), 'b.db'), db = rig(path), long = `${REFUSED} ${'word '.repeat(60)}end`;
  for (const id of ['A', 'B', 'C']) db.upsertTicket(T(id));
  db.kv(`${HERE}A`, long); db.kv(`${NOCELL}B`, 'no browser there');
  recordNeed(db, 'C', ['gpu', 'lab'], { why: 'it draws', step: 'make' });
  db.close();
  const before = readFileSync(path), rows = slotHolds(path);
  assert.deepEqual(rows.map(r => [r.ticket, r.need, r.reason]), [['C', 'gpu, lab', 'it draws'], ['A', 'old hold: only this machine', long], ['B', 'old hold: no Railway cell', 'no browser there']]);
  const text = slotHoldsText(rows);
  assert.match(text, /word end\n/);
  assert.match(text, /3 held tickets$/);
  assert.deepEqual(readFileSync(path), before);
});
